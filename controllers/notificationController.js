const { Notification } = require("../models/Notification");
const { DeletionRequest } = require("../models/DeletionRequest");
const { DeletionAudit } = require("../models/DeletionAudit");
const { COLLEGE_WIDE_ROLES } = require("../config/constants");

function toId(value) {
  return value ? String(value) : "";
}

function fromNotification(notif, request, audit) {
  let status = "info";
  if (notif.type === "DELETION_REQUEST") status = request ? request.status : "pending";
  if (notif.type === "DELETION_APPROVED") status = "approved";
  if (notif.type === "DELETION_REJECTED") status = "rejected";
  if (notif.type === "DOCUMENT_DELETED") status = "deleted";

  const quoted = notif.message.match(/"(.+?)"/);

  return {
    _id: toId(notif._id),
    title: notif.title,
    message: notif.message,
    documentName: request?.resourceName || audit?.resourceName || (quoted ? quoted[1] : ""),
    actorName: notif.senderName || notif.sender,
    reason: request?.comment || audit?.deletionReason || "",
    remark: status === "approved" || status === "rejected" ? request?.responseComment || "" : "",
    status,
    isDeletionRequest: notif.type === "DELETION_REQUEST",
    isDeleted: Boolean(audit) || notif.type === "DOCUMENT_DELETED",
    isRead: notif.isRead,
    createdAt: notif.createdAt
  };
}

function fromOwnRequest(request) {
  return {
    _id: `request-${toId(request._id)}`,
    title: "Your Deletion Request",
    message: "",
    documentName: request.resourceName,
    actorName: request.requesterName || request.requestedBy,
    reason: request.comment,
    remark: request.responseComment,
    status: request.status,
    isDeletionRequest: true,
    isDeleted: false,
    isRead: true,
    createdAt: request.createdAt
  };
}

function fromAudit(audit) {
  return {
    _id: `audit-${toId(audit._id)}`,
    title: "Document Deleted",
    message: "",
    documentName: audit.resourceName,
    actorName: audit.deletedByName || audit.deletedBy,
    reason: audit.deletionReason,
    remark: "",
    status: "deleted",
    isDeletionRequest: false,
    isDeleted: true,
    isRead: true,
    createdAt: audit.deletedAt
  };
}

async function getNotifications(req, res) {
  try {
    const email = req.user.email.toLowerCase();
    const emails = [...new Set([req.user.email, email])];
    const auditFilter = COLLEGE_WIDE_ROLES.includes(req.user.role)
      ? {}
      : { $or: [{ originalUploader: { $in: emails } }, { deletedBy: { $in: emails } }] };

    const [notifications, ownRequests, recentAudits] = await Promise.all([
      Notification.find({ recipient: email }).sort({ createdAt: -1 }).limit(100).lean(),
      DeletionRequest.find({ requestedBy: { $in: emails } }).sort({ createdAt: -1 }).limit(100).lean(),
      DeletionAudit.find(auditFilter).sort({ deletedAt: -1 }).limit(100).lean()
    ]);

    const requestIds = notifications.map(n => n.requestId).filter(Boolean);
    const resourceIds = notifications.map(n => n.resourceId).filter(Boolean);

    const [linkedRequests, linkedAudits] = await Promise.all([
      DeletionRequest.find({ _id: { $in: requestIds } }).lean(),
      DeletionAudit.find({ resourceId: { $in: resourceIds } }).lean()
    ]);

    const requestsById = new Map(linkedRequests.map(r => [toId(r._id), r]));
    const auditsByResource = new Map(linkedAudits.map(a => [toId(a.resourceId), a]));

    const coveredRequests = new Set();
    const coveredDeletions = new Set();

    const items = notifications.map(notif => {
      const request = requestsById.get(toId(notif.requestId));
      const item = fromNotification(notif, request, auditsByResource.get(toId(notif.resourceId)));
      if (request) coveredRequests.add(toId(request._id));
      if (["approved", "deleted"].includes(item.status)) coveredDeletions.add(toId(notif.resourceId));
      return item;
    });

    ownRequests
      .filter(r => !coveredRequests.has(toId(r._id)))
      .forEach(r => items.push(fromOwnRequest(r)));

    recentAudits
      .filter(a => !coveredDeletions.has(toId(a.resourceId)))
      .forEach(a => items.push(fromAudit(a)));

    items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.status(200).json(items);
  } catch (error) {
    res.status(500).json({ message: "Server error while fetching notifications." });
  }
}

async function getUnreadCount(req, res) {
  try {
    const count = await Notification.countDocuments({ recipient: req.user.email.toLowerCase(), isRead: false });
    res.status(200).json({ count });
  } catch (error) {
    res.status(500).json({ message: "Server error while fetching notification count." });
  }
}

async function markAsRead(req, res) {
  try {
    const notif = await Notification.findOneAndUpdate(
      { _id: req.params.id, recipient: req.user.email.toLowerCase() },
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
    await Notification.updateMany(
      { recipient: req.user.email.toLowerCase(), isRead: false },
      { isRead: true }
    );
    res.status(200).json({ message: "All notifications marked as read." });
  } catch (error) {
    res.status(500).json({ message: "Server error while updating notifications." });
  }
}

module.exports = { getNotifications, getUnreadCount, markAsRead, markAllAsRead };