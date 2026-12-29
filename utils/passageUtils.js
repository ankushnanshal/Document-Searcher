const { tokenize, getSynonymMatches } = require("./textUtils");

function foldText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stemToken(word) {
  const w = String(word || "").toLowerCase();
  if (w.length <= 4 || !/^[a-z0-9]+$/.test(w)) return w;
  if (w.endsWith("ies") && w.length > 5) return w.slice(0, -3) + "y";
  return w.replace(/(ations|ation|ingly|ings|ing|edly|ed|(?<=(?:s|x|z|ch|sh))es|(?<!s)s|ly)$/, "");
}

function analyzeChunk(text, queryTokens, queryStems) {
  const chunkTokens = tokenize(text);
  const stemList = Array.from(new Set(chunkTokens.map(stemToken)));
  const stemSet = new Set(stemList);
  let matched = 0;
  let exactHits = 0;
  queryTokens.forEach((token, i) => {
    const qs = queryStems[i];
    let hit = stemSet.has(qs);
    if (!hit && qs.length >= 5) {
      hit = stemList.some(s => s.length >= 5 && (s.startsWith(qs) || qs.startsWith(s)));
    }
    if (hit) {
      matched += 1;
      exactHits += 1;
    } else if (getSynonymMatches(chunkTokens, [token]).length > 0) {
      matched += 0.6;
    }
  });
  return {
    coverage: queryTokens.length > 0 ? matched / queryTokens.length : 0,
    exactHits
  };
}

function buildHighlightTerms(queryTokens, queryStems) {
  const terms = new Set();
  queryTokens.forEach((token, i) => {
    if (token.length >= 2) terms.add(token);
    const stem = queryStems[i];
    if (stem && stem.length >= 4) terms.add(stem);
  });
  return Array.from(terms);
}

function joinOverlapping(first, second) {
  const a = normalizeWhitespace(first).split(" ");
  const b = normalizeWhitespace(second).split(" ");
  const max = Math.min(40, a.length, b.length);
  for (let k = max; k >= 4; k--) {
    if (a.slice(-k).join(" ") === b.slice(0, k).join(" ")) {
      return a.join(" ") + " " + b.slice(k).join(" ");
    }
  }
  return a.join(" ") + " " + b.join(" ");
}

function mergeAdjacentMatches(matches, maxLength = 1500) {
  const sorted = matches.slice().sort((a, b) => a.chunkIndex - b.chunkIndex);
  const out = [];
  for (const m of sorted) {
    const last = out[out.length - 1];
    if (
      last &&
      m.chunkIndex - last.lastIndex === 1 &&
      m.pageNumber === last.pageNumber &&
      last.text.length + m.text.length < maxLength
    ) {
      last.text = joinOverlapping(last.text, m.text);
      last.lastIndex = m.chunkIndex;
      last.score = Math.max(last.score, m.score);
    } else {
      out.push({ ...m, lastIndex: m.chunkIndex });
    }
  }
  return out;
}

function wordSet(text) {
  return new Set(foldText(text).split(" ").filter(Boolean));
}

function isNearDuplicate(first, second) {
  const a = wordSet(first);
  const b = wordSet(second);
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared) >= 0.8;
}

function dedupeMatches(matches) {
  const kept = [];
  for (const m of matches) {
    if (!kept.some(k => isNearDuplicate(k.text, m.text))) kept.push(m);
  }
  return kept;
}

function locatePage(text, foldedPages, terms) {
  const words = foldText(text).split(" ").filter(Boolean);
  if (words.length < 4) return 0;
  const foldedTerms = (terms || []).map(t => foldText(t)).filter(t => t.length >= 3);
  const probes = [];
  const addProbe = (start) => {
    const from = Math.max(0, start);
    const probe = words.slice(from, from + 10).join(" ");
    if (probe.length >= 15 && !probes.includes(probe)) probes.push(probe);
  };
  if (foldedTerms.length > 0) {
    let bestStart = -1;
    let bestCount = 0;
    for (let i = 0; i < words.length; i++) {
      const windowWords = words.slice(i, i + 12);
      const count = foldedTerms.filter(t => windowWords.some(w => w.startsWith(t))).length;
      if (count > bestCount) {
        bestCount = count;
        bestStart = i;
      }
    }
    if (bestStart !== -1) addProbe(bestStart - 2);
  }
  addProbe(Math.min(24, Math.max(0, words.length - 10)));
  addProbe(Math.floor(words.length / 2));
  addProbe(0);
  for (const probe of probes) {
    const idx = foldedPages.findIndex(p => p.includes(probe));
    if (idx !== -1) return idx + 1;
  }
  return 0;
}

function focusSentences(clean, terms) {
  const sentences = clean.split(/(?<=[.!?])\s+/);
  if (sentences.length <= 3) return clean;
  const lowered = (terms || []).map(t => String(t).toLowerCase()).filter(t => t.length >= 3);
  if (lowered.length === 0) return clean;
  const hits = [];
  sentences.forEach((sentence, i) => {
    const l = sentence.toLowerCase();
    if (lowered.some(t => l.includes(t))) hits.push(i);
  });
  if (hits.length === 0) return clean;
  const from = Math.max(0, hits[0] - 1);
  const to = Math.min(sentences.length - 1, hits[hits.length - 1] + 1);
  return (from > 0 ? "… " : "") + sentences.slice(from, to + 1).join(" ") + (to < sentences.length - 1 ? " …" : "");
}

function buildExcerpt(text, terms, maxLength = 1200) {
  const clean = focusSentences(normalizeWhitespace(text), terms);
  if (clean.length <= maxLength) return clean;
  const lower = clean.toLowerCase();
  let pos = -1;
  for (const term of terms || []) {
    const i = lower.indexOf(String(term).toLowerCase());
    if (i !== -1 && (pos === -1 || i < pos)) pos = i;
  }
  if (pos === -1) pos = 0;
  let start = Math.max(0, pos - Math.floor(maxLength / 4));
  let end = Math.min(clean.length, start + maxLength);
  start = Math.max(0, end - maxLength);
  if (start > 0) {
    const sp = clean.indexOf(" ", start);
    if (sp !== -1 && sp < pos) start = sp + 1;
  }
  if (end < clean.length) {
    const sp = clean.lastIndexOf(" ", end);
    if (sp > start && sp > pos) end = sp;
  }
  return (start > 0 ? "… " : "") + clean.slice(start, end).trim() + (end < clean.length ? " …" : "");
}

module.exports = {
  foldText,
  normalizeWhitespace,
  escapeRegExp,
  stemToken,
  analyzeChunk,
  buildHighlightTerms,
  joinOverlapping,
  mergeAdjacentMatches,
  dedupeMatches,
  locatePage,
  buildExcerpt
};