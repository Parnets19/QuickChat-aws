const mongoose = require('mongoose');

// Full copy of a user taken just before their account is deleted/anonymised,
// so admins can still see what the account contained. Never shown to the user.
const DeletedUserArchiveSchema = new mongoose.Schema(
  {
    originalUserId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    userCode: { type: String, default: null, index: true },
    // Denormalised copies of the snapshot for searching/listing
    fullName: { type: String, default: '' },
    email: { type: String, default: '' },
    mobile: { type: String, default: '' },
    profilePhoto: { type: String, default: null },
    isServiceProvider: { type: Boolean, default: false },
    // 'guest' for Guest accounts (originalUserId is then the Guest _id)
    accountType: { type: String, enum: ['user', 'guest'], default: 'user', index: true },
    // Full user document minus password / security answer / push tokens
    snapshot: { type: mongoose.Schema.Types.Mixed, default: {} },
    deletedAt: { type: Date, default: Date.now, index: true },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    deletedByType: { type: String, enum: ['admin', 'self', 'system'], default: 'admin' },
    reason: { type: String, default: '' },
    // True when the user was already anonymised before this archive existed
    snapshotWasAnonymised: { type: Boolean, default: false },
    counts: {
      consultations: { type: Number, default: 0 },
      transactions: { type: Number, default: 0 },
      walletBalance: { type: Number, default: 0 },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('DeletedUserArchive', DeletedUserArchiveSchema);
