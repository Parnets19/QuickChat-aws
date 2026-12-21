// Saves a full copy of a user before the account is anonymised/deleted.
// Callers must `await` this BEFORE wiping fields, and abort the deletion if it throws.
const mongoose = require('mongoose');
const User = require('../models/User.model');
const DeletedUserArchive = require('../models/DeletedUserArchive.model');
const Consultation = require('../models/Consultation.model');
const Transaction = require('../models/Transaction.model');

const SECRET_FIELDS = ['password', 'securityAnswer', 'fcmTokens', '__v'];

/**
 * @param {string|ObjectId} userId
 * @param {{deletedBy?: any, deletedByType?: 'admin'|'self'|'system', reason?: string}} opts
 * @returns the archive document (existing one if the user was archived already)
 */
const archiveUserBeforeDelete = async (userId, opts = {}) => {
  const existing = await DeletedUserArchive.findOne({ originalUserId: userId });
  if (existing) return existing;

  const user = await User.findById(userId).select('+password +securityAnswer').lean();
  if (!user) throw new Error('User not found for archiving');

  const snapshot = { ...user };
  SECRET_FIELDS.forEach((f) => delete snapshot[f]);

  const oid = new mongoose.Types.ObjectId(String(userId));
  const idStr = String(userId);
  const [consultations, transactions] = await Promise.all([
    Consultation.countDocuments({ $or: [{ user: oid }, { user: idStr }, { provider: oid }] }),
    Transaction.countDocuments({ $or: [{ user: oid }, { userId: oid }] }),
  ]);

  return DeletedUserArchive.create({
    originalUserId: user._id,
    userCode: user.userCode || null,
    fullName: user.fullName || '',
    email: user.email || '',
    mobile: user.mobile || '',
    profilePhoto: user.profilePhoto || null,
    isServiceProvider: !!user.isServiceProvider,
    snapshot,
    deletedAt: new Date(),
    deletedBy: opts.deletedBy || null,
    deletedByType: opts.deletedByType || 'admin',
    reason: opts.reason || user.deletionReason || '',
    snapshotWasAnonymised: !!user.isDeleted,
    counts: { consultations, transactions, walletBalance: user.wallet || 0 },
  });
};

module.exports = { archiveUserBeforeDelete };
