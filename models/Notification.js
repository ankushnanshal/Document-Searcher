const mongoose = require("mongoose");

const notificationSchema = new mongoose.Schema({
  recipientId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  recipient: { type: String, required: true, lowercase: true, trim: true },
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  sender: { type: String, default: "" },
  senderName: { type: String, default: "" },
  actorRole: { type: String, default: "" },
  type: {
    type: String,
    enum: [
      "DOCUMENT_UPLOADED",
      "DOCUMENT_SUBMITTED",
      "DOCUMENT_APPROVED",
      "DOCUMENT_REJECTED",
      "DOCUMENT_UPDATED",
      "DOCUMENT_DELETED",
      "DELETION_REQUEST",
      "DELETION_APPROVED",
      "DELETION_REJECTED",
      "DELETION_CANCELLED",
      "INFO"
    ],
    default: "INFO"
  },
  title: { type: String, required: true },
  message: { type: String, required: true },
  documentName: { type: String, default: "" },
  reason: { type: String, default: "" },
  remarks: { type: String, default: "" },
  status: { type: String, default: "" },
  resourceId: { type: mongoose.Schema.Types.ObjectId, ref: "Document" },
  requestId: { type: mongoose.Schema.Types.ObjectId, ref: "DeletionRequest" },
  eventKey: { type: String },
  isRead: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
});

notificationSchema.index(
  { recipientId: 1, eventKey: 1 },
  { unique: true, partialFilterExpression: { eventKey: { $type: "string" } } }
);
notificationSchema.index({ recipientId: 1, createdAt: -1 });

const Notification = mongoose.models.Notification || mongoose.model("Notification", notificationSchema);
module.exports = { Notification, notificationSchema };