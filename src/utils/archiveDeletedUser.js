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

// Same as above for a Guest account (guest name / mobile / wallet).
const archiveGuestBeforeDelete = async (guestId, opts = {}) => {
  const existing = await DeletedUserArchive.findOne({ originalUserId: guestId, accountType: 'guest' });
  if (existing) return existing;
  const Guest = require('../models/Guest.model');
  const guest = await Guest.findById(guestId).lean();
  if (!guest) throw new Error('Guest not found for archiving');
  const snapshot = { ...guest };
  ['fcmTokens', '__v'].forEach((f) => delete snapshot[f]);
  const oid = new mongoose.Types.ObjectId(String(guestId));
  const idStr = String(guestId);
  const [consultations, transactions] = await Promise.all([
    Consultation.countDocuments({ $or: [{ user: oid }, { user: idStr }] }),
    Transaction.countDocuments({ user: oid, userType: 'Guest' }),
  ]);
  return DeletedUserArchive.create({
    originalUserId: guest._id,
    accountType: 'guest',
    userCode: null,
    fullName: guest.name || '',
    email: '',
    mobile: guest.mobile || '',
    profilePhoto: null,
    isServiceProvider: false,
    snapshot,
    deletedAt: new Date(),
    deletedBy: opts.deletedBy || null,
    deletedByType: opts.deletedByType || 'admin',
    reason: opts.reason || '',
    snapshotWasAnonymised: !!guest.isDeleted,
    counts: { consultations, transactions, walletBalance: guest.wallet || 0 },
  });
};
// Admin views: deleted accounts are anonymised, so add the saved original
// name / email / mobile from the archive as `deletedOriginal`.
const isDeletedAccount = (u) => !!u && (u.isDeleted === true || u.status === 'deleted');
const attachDeletedOriginals = async (users) => {
  const list = Array.isArray(users) ? users : [users];
  const ids = list.filter(isDeletedAccount).map((u) => u._id);
  if (!ids.length) return users;
  const archives = await DeletedUserArchive.find({ originalUserId: { $in: ids } })
    .select('originalUserId fullName email mobile deletedAt deletedByType reason')
    .lean();
  const byId = new Map(archives.map((a) => [String(a.originalUserId), a]));
  list.forEach((u) => {
    if (!isDeletedAccount(u)) return;
    const a = byId.get(String(u._id));
    u.deletedOriginal = a
      ? { fullName: a.fullName || '', email: a.email || '', mobile: a.mobile || '', deletedAt: a.deletedAt, deletedByType: a.deletedByType, reason: a.reason || '' }
      : null; // deleted before copies were kept
  });
  return users;
};
// User ids of deleted accounts whose ORIGINAL name / email / mobile matches `term`
const findDeletedUserIdsBySearch = async (term) => {
  const t = String(term || '').trim().slice(0, 100);
  if (!t) return [];
  const rx = { $regex: t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const rows = await DeletedUserArchive.find({ accountType: { $ne: 'guest' }, $or: [{ fullName: rx }, { email: rx }, { mobile: rx }] })
    .select('originalUserId')
    .limit(200)
    .lean();
  return rows.map((r) => r.originalUserId);
};
module.exports = { archiveUserBeforeDelete, archiveGuestBeforeDelete, attachDeletedOriginals, findDeletedUserIdsBySearch };
