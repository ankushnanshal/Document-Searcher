const { Notification } = require("../models/Notification");
const { User } = require("../models/User");
const { ROLES, COLLEGE_WIDE_ROLES, CSE_BRANCHES } = require("../config/constants");
const {
  resolveAccess,
  getRoleDisplay,
  userCanAccessResource,
  userCanAccessBranch
} = require("../utils/roleUtils");

const lower = value => String(value || "").toLowerCase().trim();

async function loadDirectory() {
  const users = await User.find({}).select("name email department branch semester").lean();
  return users.map(user => {
    const access = resolveAccess(user.email);
    const isStudent = access.role === ROLES.STUDENT;
    return {
      id: String(user._id),
      name: user.name,
      email: lower(user.email),
      semester: user.semester,
      role: access.role,
      department: isStudent ? user.department : access.department,
      branch: isStudent ? user.branch : access.branch
    };
  });
}

function targetSemesters(doc) {
  const semester = Number(doc.semester);
  if (semester) return [semester];
  const year = String(doc.year || "").match(/^([1-4])(st|nd|rd|th) Year$/i);
  return year ? [Number(year[1]) * 2 - 1, Number(year[1]) * 2] : [];
}

function isAudience(person, doc) {
  if (!userCanAccessResource(person, doc)) return false;
  if (!userCanAccessBranch(person, doc.branch, doc.department)) return false;
  const semesters = targetSemesters(doc);
  const targetsBranch = Boolean(doc.branch) && doc.branch !== "All Branches";
  if (COLLEGE_WIDE_ROLES.includes(person.role)) {
    return !doc.department && !targetsBranch && semesters.length === 0;
  }
  if (CSE_BRANCHES.includes(doc.branch) && CSE_BRANCHES.includes(person.branch) && doc.branch !== person.branch) return false;
  if (person.role === ROLES.STUDENT && semesters.length > 0 && Number(person.semester)) {
    return semesters.includes(Number(person.semester));
  }
  return true;
}

const isPublished = doc => !doc.status || doc.status === "published";
const audienceOf = (directory, doc) => isPublished(doc) ? directory.filter(p => isAudience(p, doc)) : [];
const byEmail = (directory, ...emails) => {
  const wanted = emails.map(lower).filter(Boolean);
  return directory.filter(p => wanted.includes(p.email));
};

function stageApprovers(directory, doc) {
  return directory.filter(p =>
    p.role === doc.approvalStage &&
    (COLLEGE_WIDE_ROLES.includes(p.role) || !doc.department || p.department === doc.department)
  );
}

function requestApprovers(directory, request) {
  const target = lower(request.targetAuthority);
  if (COLLEGE_WIDE_ROLES.includes(target)) return directory.filter(p => p.role === target);
  return byEmail(directory, target);
}

function isAssignedApprover(user, request) {
  const target = lower(request.targetAuthority);
  if (COLLEGE_WIDE_ROLES.includes(target)) return user.role === target;
  return lower(user.email) === target;
}

async function emit(user, event) {
  try {
    const directory = await loadDirectory();
    const actor = directory.find(p => p.id === String(user.id));
    const actorName = actor ? actor.name : user.email;
    const actorRole = getRoleDisplay(user.role);
    const skip = new Set((event.skip || []).map(lower));
    const recipients = new Map();

    (event.pick ? event.pick(directory) : [])
      .filter(p => p.id !== String(user.id) && !skip.has(p.email))
      .forEach(p => recipients.set(p.id, { person: p, isRead: false }));

    directory
      .filter(p => p.role === ROLES.ADMIN)
      .forEach(p => recipients.set(p.id, { person: p, isRead: p.id === String(user.id) }));

    if (event.keepActor && actor) recipients.set(actor.id, { person: actor, isRead: true });

    if (recipients.size === 0) return;

    const createdAt = new Date();
    const operations = [...recipients.values()].map(({ person, isRead }) => ({
      updateOne: {
        filter: { recipientId: person.id, eventKey: event.key },
        update: {
          $setOnInsert: {
            recipient: person.email,
            actorId: user.id,
            sender: user.email,
            senderName: actorName,
            actorRole,
            type: event.type,
            title: event.title,
            message: event.message(`${actorName} (${actorRole})`),
            documentName: event.documentName,
            reason: event.reason || "",
            remarks: event.remarks || "",
            status: event.status,
            resourceId: event.resourceId,
            requestId: event.requestId || null,
            isRead,
            createdAt
          }
        },
        upsert: true
      }
    }));

    await Notification.bulkWrite(operations, { ordered: false });
  } catch (error) {
    console.error("Notification error:", error.message);
  }
}

const about = doc => ({ documentName: doc.title, resourceId: doc._id });

function notifyDocumentAdded(user, doc) {
  const key = `added:${doc._id}:${doc.status}:${Date.now()}`;
  if (doc.status === "pending_approval") {
    return emit(user, {
      ...about(doc), key, type: "DOCUMENT_SUBMITTED", status: "awaiting",
      title: "Document Awaiting Approval",
      message: who => `${who} submitted "${doc.title}" for approval.`,
      pick: directory => stageApprovers(directory, doc)
    });
  }
  const draft = doc.status === "draft";
  return emit(user, {
    ...about(doc), key, type: "DOCUMENT_UPLOADED", status: draft ? "draft" : "published",
    title: draft ? "Draft Saved" : "New Document Uploaded",
    message: who => draft ? `${who} saved "${doc.title}" as a draft.` : `A new document "${doc.title}" has been uploaded by ${who}.`,
    pick: directory => audienceOf(directory, doc)
  });
}

async function notifyDocumentApproved(user, doc, comment) {
  const published = doc.status === "published";
  await emit(user, {
    ...about(doc), key: `approval:${doc._id}:${doc.approvalComments.length}`,
    type: "DOCUMENT_APPROVED", status: "approved", remarks: comment,
    title: "Document Approved",
    message: who => published ? `${who} approved and published "${doc.title}".` : `${who} approved "${doc.title}". It now awaits the next approval.`,
    pick: directory => [...byEmail(directory, doc.uploadedBy), ...(published ? [] : stageApprovers(directory, doc))]
  });
  if (!published) return;
  await emit(user, {
    ...about(doc), key: `published:${doc._id}:${doc.approvalComments.length}`,
    type: "DOCUMENT_UPLOADED", status: "published",
    title: "New Document Published",
    message: who => `"${doc.title}" is now available. Approved by ${who}.`,
    pick: directory => audienceOf(directory, doc),
    skip: [doc.uploadedBy]
  });
}

function notifyDocumentRejected(user, doc) {
  return emit(user, {
    ...about(doc), key: `rejection:${doc._id}:${doc.approvalComments.length}`,
    type: "DOCUMENT_REJECTED", status: "rejected", remarks: doc.rejectionReason,
    title: "Document Rejected",
    message: who => `${who} rejected "${doc.title}". It was moved to drafts.`,
    pick: directory => byEmail(directory, doc.uploadedBy)
  });
}

function notifyDocumentUpdated(user, doc) {
  return emit(user, {
    ...about(doc), key: `updated:${doc._id}:${Date.now()}`,
    type: "DOCUMENT_UPDATED", status: "updated",
    title: "Document Updated",
    message: who => `${who} updated "${doc.title}".`,
    pick: directory => [...byEmail(directory, doc.uploadedBy), ...audienceOf(directory, doc)]
  });
}

function notifyDocumentDeleted(user, doc, reason, options = {}) {
  return emit(user, {
    ...about(doc), key: `deleted:${doc._id}`,
    type: "DOCUMENT_DELETED", status: "deleted", reason,
    title: "Document Deleted",
    message: who => `"${doc.title}" has been deleted by ${who}.`,
    pick: directory => [...byEmail(directory, doc.uploadedBy, ...(options.requesters || [])), ...audienceOf(directory, doc)],
    skip: options.skip
  });
}

function notifyDeletionRequested(user, request) {
  return emit(user, {
    documentName: request.resourceName, resourceId: request.resourceId, requestId: request._id,
    key: `request:${request._id}:pending`, type: "DELETION_REQUEST", status: "pending", reason: request.comment,
    title: "Deletion Request",
    message: who => `${who} requested deletion of "${request.resourceName}".`,
    pick: directory => [...byEmail(directory, request.originalUploader), ...requestApprovers(directory, request)],
    keepActor: true
  });
}

function notifyDeletionClosed(user, request, outcome) {
  const cancelled = outcome === "cancelled";
  const label = outcome.charAt(0).toUpperCase() + outcome.slice(1);
  return emit(user, {
    documentName: request.resourceName, resourceId: request.resourceId, requestId: request._id,
    key: `request:${request._id}:${outcome}`, type: `DELETION_${outcome.toUpperCase()}`, status: outcome,
    reason: request.comment, remarks: request.responseComment,
    title: `Deletion Request ${label}`,
    message: who => `The deletion request for "${request.resourceName}" was ${outcome} by ${who}.`,
    pick: directory => [
      ...byEmail(directory, request.requestedBy, request.originalUploader),
      ...(cancelled ? requestApprovers(directory, request) : [])
    ]
  });
}

module.exports = {
  isAudience,
  isAssignedApprover,
  notifyDocumentAdded,
  notifyDocumentApproved,
  notifyDocumentRejected,
  notifyDocumentUpdated,
  notifyDocumentDeleted,
  notifyDeletionRequested,
  notifyDeletionClosed
};