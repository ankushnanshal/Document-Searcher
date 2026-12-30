const { Notification } = require("../models/Notification");
const { DeletionRequest } = require("../models/DeletionRequest");
const { DeletionAudit } = require("../models/DeletionAudit");
const { User } = require("../models/User");
const { ROLES } = require("../config/constants");
const { getRoleDisplay } = require("../utils/roleUtils");

const toId = value => value ? String(value) : "";

const LEGACY_STATUS = {
  DELETION_REQUEST: "pending",
  DELETION_APPROVED: "approved",
  DELETION_REJECTED: "rejected",
  DOCUMENT_DELETED: "deleted"
};

function ownFilter(user) {
  return {
    $or: [
      { recipientId: user.id },
      { recipientId: null, recipient: user.email.toLowerCase() }
    ]
  };
}

function toItem(notif, request, audit) {
  const isRequest = notif.type === "DELETION_REQUEST";
  const quoted = notif.message.match(/"(.+?)"/);
  return {
    _id: toId(notif._id),
    type: notif.type,
    title: notif.title,
    message: notif.message,
    documentName: notif.documentName || request?.resourceName || audit?.resourceName || (quoted ? quoted[1] : ""),
    actorName: notif.senderName || notif.sender,
    actorRole: notif.actorRole || "",
    requesterName: request ? request.requesterName || request.requestedBy : "",
    reason: notif.reason || request?.comment || audit?.deletionReason || "",
    remark: notif.remarks || request?.responseComment || "",
    status: isRequest && request ? request.status : notif.status || LEGACY_STATUS[notif.type] || "info",
    isDeletionRequest: Boolean(notif.requestId),
    isDeleted: notif.type === "DOCUMENT_DELETED" || notif.type === "DELETION_APPROVED",
    isRead: notif.isRead,
    createdAt: notif.createdAt
  };
}

function historyItem(fields) {
  return { actorRole: "", requesterName: "", message: "", remark: "", isDeletionRequest: false, isDeleted: false, isRead: true, ...fields };
}

async function addAdminDetails(notifications, items) {
  const keys = notifications.map(n => n.eventKey).filter(Boolean);
  const related = await Notification.find({ eventKey: { $in: keys } }).select("eventKey recipientId recipient").lean();
  const users = await User.find({ _id: { $in: related.map(r => r.recipientId) } }).select("name").lean();
  const names = new Map(users.map(u => [toId(u._id), u.name]));
  const byEvent = new Map();
  related.forEach(r => {
    if (!byEvent.has(r.eventKey)) byEvent.set(r.eventKey, []);
    byEvent.get(r.eventKey).push(names.get(toId(r.recipientId)) || r.recipient);
  });
  notifications.forEach((n, index) => {
    if (n.eventKey) items[index].recipients = byEvent.get(n.eventKey) || [];
  });

  const [requests, audits] = await Promise.all([
    DeletionRequest.find().sort({ createdAt: -1 }).limit(100).lean(),
    DeletionAudit.find().sort({ deletedAt: -1 }).limit(100).lean()
  ]);
  const coveredRequests = new Set(notifications.map(n => toId(n.requestId)).filter(Boolean));
  const coveredDeletions = new Set(
    notifications.filter(n => ["DOCUMENT_DELETED", "DELETION_APPROVED"].includes(n.type)).map(n => toId(n.resourceId))
  );

  requests
    .filter(r => !coveredRequests.has(toId(r._id)))
    .forEach(r => items.push(historyItem({
      _id: `request-${toId(r._id)}`,
      type: "DELETION_REQUEST",
      title: "Deletion Request",
      documentName: r.resourceName,
      actorName: r.requesterName || r.requestedBy,
      actorRole: getRoleDisplay(r.requesterRole),
      requesterName: r.requesterName || r.requestedBy,
      reason: r.comment,
      remark: r.responseComment,
      status: r.status,
      isDeletionRequest: true,
      createdAt: r.createdAt
    })));

  audits
    .filter(a => !coveredDeletions.has(toId(a.resourceId)))
    .forEach(a => items.push(historyItem({
      _id: `audit-${toId(a._id)}`,
      type: "DOCUMENT_DELETED",
      title: "Document Deleted",
      documentName: a.resourceName,
      actorName: a.deletedByName || a.deletedBy,
      actorRole: getRoleDisplay(a.deletedByRole),
      reason: a.deletionReason,
      status: "deleted",
      isDeleted: true,
      createdAt: a.deletedAt
    })));
}

async function getNotifications(req, res) {
  try {
    const notifications = await Notification.find(ownFilter(req.user)).sort({ createdAt: -1 }).limit(200).lean();
    const [requests, audits] = await Promise.all([
      DeletionRequest.find({ _id: { $in: notifications.map(n => n.requestId).filter(Boolean) } }).lean(),
      DeletionAudit.find({ resourceId: { $in: notifications.map(n => n.resourceId).filter(Boolean) } }).lean()
    ]);
    const requestsById = new Map(requests.map(r => [toId(r._id), r]));
    const auditsByResource = new Map(audits.map(a => [toId(a.resourceId), a]));
    const items = notifications.map(n => toItem(n, requestsById.get(toId(n.requestId)), auditsByResource.get(toId(n.resourceId))));

    if (req.user.role === ROLES.ADMIN) await addAdminDetails(notifications, items);

    items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.status(200).json(items);
  } catch (error) {
    res.status(500).json({ message: "Server error while fetching notifications." });
  }
}

async function getUnreadCount(req, res) {
  try {
    const count = await Notification.countDocuments({ ...ownFilter(req.user), isRead: false });
    res.status(200).json({ count });
  } catch (error) {
    res.status(500).json({ message: "Server error while fetching notification count." });
  }
}

async function markAsRead(req, res) {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(404).json({ message: "Notification not found." });
    const notif = await Notification.findOneAndUpdate(
      { _id: req.params.id, ...ownFilter(req.user) },
      { isRead: true },
      { new: true }
    );
    if (!notif) return res.status(404).json({ message: "Notification not found." });
    res.status(200).json({ message: "Notification marked as read.", notif });
  } catch (error) {
    res.status(500).json({ message: "Server error while updating notification." });
  }
}

async function markAllAsRead(req, res) {
  try {
    await Notification.updateMany({ ...ownFilter(req.user), isRead: false }, { isRead: true });
    res.status(200).json({ message: "All notifications marked as read." });
  } catch (error) {
    res.status(500).json({ message: "Server error while updating notifications." });
  }
}

module.exports = { getNotifications, getUnreadCount, markAsRead, markAllAsRead };