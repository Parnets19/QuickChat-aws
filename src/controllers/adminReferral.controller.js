// Admin view of the referral program: who referred whom.
// Read-only. One row per referred user (a user with `referredBy` set).
const User = require('../models/User.model');

const escapeRegex = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getReferrals = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const status = String(req.query.status || 'all'); // all | rewarded | pending
    const search = String(req.query.search || '').trim().slice(0, 100);

    const filter = { referredBy: { $ne: null } };
    if (status === 'rewarded') filter.referralRewardCreditedAt = { $ne: null };
    if (status === 'pending') filter.referralRewardPending = true;

    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      // Match the referred person directly, or the person who referred them
      const referrers = await User.find({
        $or: [{ fullName: rx }, { mobile: rx }, { email: rx }, { referralCode: rx }],
      })
        .select('_id')
        .limit(500)
        .lean();
      filter.$and = [
        {
          $or: [
            { fullName: rx },
            { mobile: rx },
            { email: rx },
            { referredBy: { $in: referrers.map(r => r._id) } },
          ],
        },
      ];
    }

    const [rows, total, rewarded, pending, earnings] = await Promise.all([
      User.find(filter)
        .select('fullName mobile email profilePhoto isServiceProvider providerVerificationStatus createdAt referredBy referralRewardPending referralRewardCreditedAt')
        .populate('referredBy', 'fullName mobile email referralCode profilePhoto')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      User.countDocuments(filter),
      User.countDocuments({ referredBy: { $ne: null }, referralRewardCreditedAt: { $ne: null } }),
      User.countDocuments({ referredBy: { $ne: null }, referralRewardPending: true }),
      User.aggregate([
        { $match: { referralEarnings: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: '$referralEarnings' } } },
      ]),
    ]);

    res.status(200).json({
      success: true,
      data: rows.map(u => ({
        _id: u._id,
        referred: {
          _id: u._id,
          fullName: u.fullName,
          mobile: u.mobile,
          email: u.email,
          profilePhoto: u.profilePhoto,
          isServiceProvider: !!u.isServiceProvider,
          verificationStatus: u.providerVerificationStatus || null,
          joinedAt: u.createdAt,
        },
        referrer: u.referredBy
          ? {
              _id: u.referredBy._id,
              fullName: u.referredBy.fullName,
              mobile: u.referredBy.mobile,
              email: u.referredBy.email,
              referralCode: u.referredBy.referralCode,
              profilePhoto: u.referredBy.profilePhoto,
            }
          : null,
        rewardStatus: u.referralRewardCreditedAt ? 'rewarded' : u.referralRewardPending ? 'pending' : 'none',
        rewardedAt: u.referralRewardCreditedAt || null,
      })),
      summary: {
        totalReferrals: await User.countDocuments({ referredBy: { $ne: null } }),
        rewarded,
        pending,
        totalPaid: earnings[0]?.total || 0,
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

module.exports = { getReferrals };
