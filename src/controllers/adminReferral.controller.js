// Admin view of the referral program: who referred whom.
// Read-only. One row per referred user (a user with `referredBy` set).
const User = require('../models/User.model');

const Transaction = require('../models/Transaction.model');
const DeletedUserArchive = require('../models/DeletedUserArchive.model');
const { escapeRegex } = require('../utils/userSearch');
const { DEFAULT_EXPORT_LIMIT, csvCell, formatDateTime, money, buildDateRange, sendCsv, csvError } = require('../utils/csvExport');
const defaultReward = () => Number(process.env.REFERRAL_BONUS_AMOUNT) || 50;

const REFERRED_FIELDS = 'fullName userCode mobile email profilePhoto isDeleted isServiceProvider providerVerificationStatus createdAt referredBy referralRewardPending referralRewardCreditedAt';
const REFERRER_FIELDS = 'fullName userCode mobile email referralCode profilePhoto isDeleted';

// One row per referred user (a user with `referredBy` set). Shared by list + CSV export.
const buildFilter = async (query) => {
  const status = String(query.status || 'all'); // all | rewarded | pending | none
  const search = String(query.search || '').trim().slice(0, 100);
  const filter = { referredBy: { $ne: null } };
  if (status === 'rewarded') filter.referralRewardCreditedAt = { $ne: null };
  else if (status === 'pending') filter.referralRewardPending = true;
  else if (status === 'none') { filter.referralRewardPending = { $ne: true }; filter.referralRewardCreditedAt = null; }
  const range = buildDateRange(query.startDate, query.endDate);
  if (range) filter[query.dateField === 'credited' ? 'referralRewardCreditedAt' : 'createdAt'] = range;
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    const matches = await User.find({
      $or: [{ fullName: rx }, { mobile: rx }, { email: rx }, { userCode: rx }, { referralCode: rx }],
    }).select('_id').limit(500).lean();
    // Deleted accounts were renamed; also match what they were called before deletion
    const archived = await DeletedUserArchive.find({
      $or: [{ fullName: rx }, { mobile: rx }, { email: rx }, { userCode: rx }],
    }).select('originalUserId').limit(200).lean();
    const ids = [...matches.map(r => r._id), ...archived.map(a => a.originalUserId)];
    filter.$and = [{ $or: [{ _id: { $in: ids } }, { referredBy: { $in: ids } }] }];
  }
  return filter;
};

// Real names for deleted accounts (their User doc is anonymised)
const archiveMap = async (users) => {
  const ids = users.filter(u => u && u.isDeleted).map(u => u._id);
  if (!ids.length) return {};
  const rows = await DeletedUserArchive.find({ originalUserId: { $in: ids } })
    .select('originalUserId fullName userCode mobile email').lean();
  return Object.fromEntries(rows.map(r => [String(r.originalUserId), r]));
};

const shapeUser = (u, archives, extra = {}) => {
  if (!u) return null;
  const a = u.isDeleted ? archives[String(u._id)] : null;
  return {
    _id: u._id,
    fullName: a?.fullName || u.fullName,
    userCode: u.userCode || a?.userCode || null,
    mobile: a?.mobile || u.mobile,
    email: a?.email || u.email,
    profilePhoto: u.profilePhoto || null,
    isDeleted: !!u.isDeleted,
    ...extra,
  };
};

// Referral reward wallet credits. Matched by description too because older rows
// were saved without metadata.referralCredit.
const REFERRAL_TX = { type: 'bonus', description: /^Referral credit/, status: 'completed' };

// Amount actually credited for each referred user (from the wallet transaction)
const rewardAmounts = async (referredIds) => {
  if (!referredIds.length) return {};
  const txs = await Transaction.find({ ...REFERRAL_TX, 'metadata.referredUserId': { $in: referredIds } })
    .select('amount metadata.referredUserId').lean();
  return Object.fromEntries(txs.map(t => [String(t.metadata.referredUserId), t.amount]));
};

const loadRows = async (filter, skip, limit) => {
  const rows = await User.find(filter).select(REFERRED_FIELDS)
    .populate('referredBy', REFERRER_FIELDS)
    .sort({ createdAt: -1 }).skip(skip).limit(limit).lean();
  const [archives, amounts] = await Promise.all([
    archiveMap([...rows, ...rows.map(r => r.referredBy)].filter(Boolean)),
    rewardAmounts(rows.filter(r => r.referralRewardCreditedAt).map(r => r._id)),
  ]);
  return rows.map(u => {
    const credited = !!u.referralRewardCreditedAt;
    return {
      _id: u._id,
      referred: shapeUser(u, archives, {
        isServiceProvider: !!u.isServiceProvider,
        verificationStatus: u.providerVerificationStatus || null,
        joinedAt: u.createdAt,
      }),
      referrer: shapeUser(u.referredBy, archives, { referralCode: u.referredBy?.referralCode || null }),
      referralCodeUsed: u.referredBy?.referralCode || null,
      rewardStatus: credited ? 'rewarded' : u.referralRewardPending ? 'pending' : 'none',
      rewardAmount: credited ? (amounts[String(u._id)] ?? defaultReward()) : null,
      expectedReward: defaultReward(),
      rewardedAt: u.referralRewardCreditedAt || null,
    };
  });
};

const getReferrals = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const filter = await buildFilter(req.query);
    const all = { referredBy: { $ne: null } };
    const [data, total, totalReferrals, rewarded, pending, paid, top] = await Promise.all([
      loadRows(filter, (page - 1) * limit, limit),
      User.countDocuments(filter),
      User.countDocuments(all),
      User.countDocuments({ ...all, referralRewardCreditedAt: { $ne: null } }),
      User.countDocuments({ ...all, referralRewardPending: true }),
      Transaction.aggregate([
        { $match: REFERRAL_TX },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      User.aggregate([
        { $match: all },
        { $group: {
            _id: '$referredBy',
            referrals: { $sum: 1 },
            rewarded: { $sum: { $cond: [{ $ne: ['$referralRewardCreditedAt', null] }, 1, 0] } },
        } },
        { $sort: { referrals: -1, rewarded: -1 } },
        { $limit: 5 },
      ]),
    ]);
    const topUsers = await User.find({ _id: { $in: top.map(t => t._id) } }).select(REFERRER_FIELDS).lean();
    const archives = await archiveMap(topUsers);
    const byId = Object.fromEntries(topUsers.map(u => [String(u._id), u]));
    const rewardUnit = defaultReward();
    res.status(200).json({
      success: true,
      data,
      summary: {
        totalReferrals,
        rewarded,
        pending,
        totalPaid: paid[0]?.total || 0,
        rewardPerReferral: rewardUnit,
        topReferrers: top.map(t => ({
          ...shapeUser(byId[String(t._id)] || { _id: t._id, fullName: 'Unknown' }, archives),
          referralCode: byId[String(t._id)]?.referralCode || null,
          referrals: t.referrals,
          rewarded: t.rewarded,
        })),
      },
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        totalItems: total,
        itemsPerPage: limit,
      },
    });
  } catch (error) {
    console.error('Admin referrals error:', error);
    res.status(500).json({ success: false, message: 'Failed to load referrals' });
  }
};

// @route GET /api/admin/referrals/export  (same filters as the list, all pages)
const exportReferrals = async (req, res) => {
  try {
    const filter = await buildFilter(req.query);
    const rows = await loadRows(filter, 0, DEFAULT_EXPORT_LIMIT);
    const headers = [
      'Joined (UTC)', 'Referrer', 'Referrer ID', 'Referrer Mobile', 'Referral Code Used',
      'Referred User', 'Referred ID', 'Referred Mobile', 'Referred Is Provider', 'KYC Status',
      'Reward Status', 'Reward Amount', 'Credited (UTC)',
    ];
    const csv = rows.map(r => [
      csvCell(formatDateTime(r.referred?.joinedAt)),
      csvCell(r.referrer?.fullName),
      csvCell(r.referrer?.userCode),
      csvCell(r.referrer?.mobile),
      csvCell(r.referralCodeUsed),
      csvCell(r.referred?.fullName),
      csvCell(r.referred?.userCode),
      csvCell(r.referred?.mobile),
      csvCell(r.referred?.isServiceProvider ? 'Yes' : 'No'),
      csvCell(r.referred?.verificationStatus),
      csvCell(r.rewardStatus === 'rewarded' ? 'Credited' : r.rewardStatus === 'pending' ? 'Pending' : 'N/A'),
      csvCell(money(r.rewardAmount)),
      csvCell(formatDateTime(r.rewardedAt)),
    ].join(','));
    return sendCsv(res, {
      filename: 'referrals',
      suffix: req.query.status && req.query.status !== 'all' ? req.query.status : '',
      headers, rows: csv, req,
      audit: { filter: req.query, truncated: rows.length === DEFAULT_EXPORT_LIMIT },
    });
  } catch (error) {
    return csvError(res, 'referrals', error);
  }
};

module.exports = { getReferrals, exportReferrals };
