const { creditReferralRewardOnKyc } = require('../utils/referralReward');
const User = require('../models/User.model');
const { escapeRegex, buildUserSearchClauses } = require('../utils/userSearch');
const Consultation = require('../models/Consultation.model');
const { sendStatusChangeNotification, sendVerificationNotification, sendProfileVisibilityNotification } = require('../utils/notifications');

// Get all providers with filtering and pagination
const getAllProviders = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      search = '',
      status = 'all',
      role = 'all',
      professionCategory = '',
      userCode = '',
      kyc = 'all',
      visibility = 'all',
      recommended = '',
      sortBy = 'createdAt',
      sortOrder = 'desc'
    } = req.query;
    // Build filter query
    const filter = {};
    // Role filter
    if (role === 'provider') {
      filter.isServiceProvider = true;
    } else if (role === 'user') {
      filter.isServiceProvider = false;
    }
    // Status filter
    if (status !== 'all') {
      filter.status = status;
    }
    // Professional category (exact value from PROFESSION_CATEGORIES)
    if (professionCategory && professionCategory !== 'all') {
      const cat = String(professionCategory);
      if (cat === 'none') {
        filter.$and = (filter.$and || []).concat([{ $or: [{ professionCategory: null }, { professionCategory: '' }, { professionCategory: { $exists: false } }] }]);
      } else {
        filter.professionCategory = cat;
      }
    }
    // User ID (case-insensitive, partial allowed)
    if (userCode) {
      filter.userCode = { $regex: escapeRegex(String(userCode).trim().slice(0, 40)), $options: 'i' };
    }
    // KYC / verification status
    if (kyc && kyc !== 'all') {
      if (kyc === 'none') {
        filter.$and = (filter.$and || []).concat([{ $or: [{ providerVerificationStatus: null }, { providerVerificationStatus: '' }, { providerVerificationStatus: { $exists: false } }] }]);
      } else {
        filter.providerVerificationStatus = String(kyc);
      }
    }
    if (visibility === 'hidden') filter.isProfileHidden = true;
    else if (visibility === 'visible') filter.isProfileHidden = { $ne: true };
    if (recommended === 'true' || recommended === true) filter.isRecommended = true;
    // Search filter: name, email, mobile, profession, User ID
    if (search) {
      const clauses = buildUserSearchClauses(search);
      // Deleted accounts: also match their original name / email / mobile
      const deletedIds = await require('../utils/archiveDeletedUser').findDeletedUserIdsBySearch(search).catch(() => []);
      if (deletedIds.length) clauses.push({ _id: { $in: deletedIds } });
      if (clauses.length) {
        filter.$and = (filter.$and || []).concat([{ $or: clauses }]);
      }
    }
    // Build sort object (whitelisted: never pass user input as a field name)
    const SORT_FIELDS = {
      fullName: 'fullName',
      userCode: 'userCode',
      email: 'email',
      mobile: 'mobile',
      professionCategory: 'professionCategory',
      profession: 'profession',
      createdAt: 'createdAt',
      lastActive: 'lastActive',
      wallet: 'wallet',
      walletBalance: 'wallet',
      earnings: 'earnings',
      totalEarnings: 'earnings',
      rating: 'rating.average',
      fees: 'rates.perMinute.audioVideo',
      status: 'status',
      providerVerificationStatus: 'providerVerificationStatus',
      kyc: 'providerVerificationStatus',
      isRecommended: 'isRecommended',
      isProfileHidden: 'isProfileHidden',
      isServiceProvider: 'isServiceProvider',
    };
    const sortByConsultations = sortBy === 'consultationCount';
    const sortField = Object.prototype.hasOwnProperty.call(SORT_FIELDS, sortBy) ? SORT_FIELDS[sortBy] : 'createdAt';
    const sort = { [sortField]: String(sortOrder).toLowerCase() === 'asc' ? 1 : -1 };
    if (sortField !== 'createdAt') sort.createdAt = -1; // stable tiebreaker
    sort._id = -1;
    // Execute query with pagination
    const pageLimit = Math.min(Math.max(parseInt(limit) || 20, 1), 200);
    const skip = (Math.max(parseInt(page) || 1, 1) - 1) * pageLimit;
    let providers;
    if (sortByConsultations) {
      // Consultation count is not stored on the user, so count via $lookup, then sort.
      const dir = String(sortOrder).toLowerCase() === 'asc' ? 1 : -1;
      providers = await User.aggregate([
        { $match: filter },
        { $lookup: { from: Consultation.collection.name, localField: '_id', foreignField: 'provider', pipeline: [{ $count: 'n' }], as: '_cc' } },
        { $addFields: { _consultationSort: { $ifNull: [{ $arrayElemAt: ['$_cc.n', 0] }, 0] } } },
        { $sort: { _consultationSort: dir, createdAt: -1, _id: -1 } },
        { $skip: skip },
        { $limit: pageLimit },
        { $project: { password: 0, fcmTokens: 0, socialLogins: 0, _cc: 0, _consultationSort: 0 } },
      ]);
    } else {
      providers = await User.find(filter)
        .select('-password -fcmTokens -socialLogins')
        .collation({ locale: 'en' })
        .sort(sort)
        .skip(skip)
        .limit(pageLimit)
        .lean();
    }

    // Get total count for pagination
    const total = await User.countDocuments(filter);

    // Enhance provider data with consultation counts
    const enhancedProviders = await Promise.all(
      providers.map(async (provider) => {
        const consultationCount = await Consultation.countDocuments({
          provider: provider._id
        });

        return {
          ...provider,
          consultationCount,
          totalEarnings: provider.earnings || 0,
          walletBalance: provider.wallet || 0,
          lastActiveFormatted: provider.lastActive ? new Date(provider.lastActive).toLocaleDateString() : 'Never',
          joinedDate: provider.createdAt ? new Date(provider.createdAt).toLocaleDateString() : 'Unknown'
        };
      })
    );

    await require('../utils/archiveDeletedUser').attachDeletedOriginals(enhancedProviders).catch(() => {});
    res.status(200).json({
      success: true,
      data: enhancedProviders,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / pageLimit),
        totalItems: total,
        itemsPerPage: pageLimit
      }
    });
  } catch (error) {
    console.error('Error fetching providers:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch providers',
      error: error.message
    });
  }
};

// Get specific provider by ID
const getProviderById = async (req, res) => {
  try {
    const { id } = req.params;

    const provider = await User.findById(id)
      .select('-password -fcmTokens')
      .lean();

    if (!provider) {
      return res.status(404).json({
        success: false,
        message: 'Provider not found'
      });
    }

    await require('../utils/archiveDeletedUser').attachDeletedOriginals(provider).catch(() => {});
    // Get consultation statistics
    const consultationStats = await Consultation.aggregate([
      { $match: { provider: provider._id } },
      {
        $group: {
          _id: null,
          totalConsultations: { $sum: 1 },
          completedConsultations: {
            $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] }
          },
          totalEarnings: { $sum: '$providerEarnings' }
        }
      }
    ]);

    const stats = consultationStats[0] || {
      totalConsultations: 0,
      completedConsultations: 0,
      totalEarnings: 0
    };

    res.status(200).json({
      success: true,
      data: {
        ...provider,
        // Map to field names the frontend modal expects
        walletBalance: provider.wallet || 0,
        totalEarnings: provider.earnings || stats.totalEarnings || 0,
        consultationCount: stats.totalConsultations || 0,
        rating: provider.rating || { average: 0, count: 0 },
        consultationStats: stats
      }
    });
  } catch (error) {
    console.error('Error fetching provider:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch provider details',
      error: error.message
    });
  }
};

// Update provider information
const updateProvider = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = req.body;

    // Remove sensitive fields that shouldn't be updated via admin
    delete updateData.password;
    delete updateData.fcmTokens;
    delete updateData.socialLogins;

    const provider = await User.findByIdAndUpdate(
      id,
      { $set: updateData },
      { new: true, runValidators: true }
    ).select('-password -fcmTokens');

    if (!provider) {
      return res.status(404).json({
        success: false,
        message: 'Provider not found'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Provider updated successfully',
      data: provider
    });
  } catch (error) {
    console.error('Error updating provider:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update provider',
      error: error.message
    });
  }
};

// Update provider status (active/suspended/inactive)
const updateProviderStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!['active', 'suspended', 'inactive'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status. Must be active, suspended, or inactive'
      });
    }

    const provider = await User.findByIdAndUpdate(
      id,
      { 
        $set: { 
          status,
          // If suspended, also hide profile and set offline
          ...(status === 'suspended' && {
            isProfileHidden: true,
            consultationStatus: 'offline',
            isOnline: false
          })
        }
      },
      { new: true }
    ).select('-password -fcmTokens');

    if (!provider) {
      return res.status(404).json({
        success: false,
        message: 'Provider not found'
      });
    }

    // Send notification to provider about status change
    try {
      await sendStatusChangeNotification(provider._id, status, req.io);
      
      // Create admin panel notification
      const { createAdminNotification } = require('../utils/notifications');
      if (status === 'suspended') {
        await createAdminNotification({
          title: 'Account Suspended',
          message: `${provider.fullName}'s account has been suspended by admin.`,
          type: 'account_suspended',
          triggeredBy: req.user._id,
          affectedUser: provider._id,
          io: req.io,
        });
      } else if (status === 'inactive') {
        await createAdminNotification({
          title: 'Account Deactivated',
          message: `${provider.fullName}'s account has been deactivated by admin.`,
          type: 'account_deactivated',
          triggeredBy: req.user._id,
          affectedUser: provider._id,
          io: req.io,
        });
      }
    } catch (notificationError) {
      console.error('Error sending status change notification:', notificationError);
      // Don't fail the request if notification fails
    }

    res.status(200).json({
      success: true,
      message: `Provider status updated to ${status}`,
      data: provider
    });
  } catch (error) {
    console.error('Error updating provider status:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update provider status',
      error: error.message
    });
  }
};

// Toggle provider profile visibility
const toggleProviderVisibility = async (req, res) => {
  try {
    const { id } = req.params;

    const provider = await User.findById(id);

    if (!provider) {
      return res.status(404).json({
        success: false,
        message: 'Provider not found'
      });
    }

    // Toggle visibility
    provider.isProfileHidden = !provider.isProfileHidden;
    await provider.save();

    // Send notification to provider about visibility change
    try {
      await sendProfileVisibilityNotification(provider._id, provider.isProfileHidden, req.io);
    } catch (notificationError) {
      console.error('Error sending profile visibility notification:', notificationError);
      // Don't fail the request if notification fails
    }

    res.status(200).json({
      success: true,
      message: `Provider profile ${provider.isProfileHidden ? 'hidden' : 'visible'}`,
      data: {
        id: provider._id,
        isProfileHidden: provider.isProfileHidden
      }
    });
  } catch (error) {
    console.error('Error toggling provider visibility:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to toggle provider visibility',
      error: error.message
    });
  }
};

// Toggle provider recommended status
const toggleProviderRecommended = async (req, res) => {
  try {
    const { id } = req.params;
    const provider = await User.findById(id);
    if (!provider) {
      return res.status(404).json({ success: false, message: 'Provider not found' });
    }
    provider.isRecommended = !provider.isRecommended;
    provider.recommendedAt = provider.isRecommended ? new Date() : null;
    await provider.save();
    // Notify the user (in-app + push) when the badge is granted. Non-fatal, not awaited.
    // No notification on removal.
    if (provider.isRecommended) {
      try {
        const { createNotification } = require('../utils/notifications');
        createNotification({
          userId: provider._id,
          userType: 'user',
          title: "You're now Recommended ⭐",
          message: 'Congratulations! QuickChat has given you the Recommended badge. It now shows on your profile and helps more people find you.',
          type: 'admin',
          data: { action: 'recommended', userId: String(provider._id) },
          sendPush: true,
          io: req.io,
        }).catch(err => console.error('Recommended notification error:', err));
      } catch (notifyErr) {
        console.error('Recommended notification error:', notifyErr);
      }
    }
    res.status(200).json({
      success: true,
      message: `Provider ${provider.isRecommended ? 'marked as recommended' : 'removed from recommended'}`,
      data: { id: provider._id, isRecommended: provider.isRecommended }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to toggle recommended status', error: error.message });
  }
};

// Get admin dashboard statistics
const getAdminStats = async (req, res) => {
  try {
    const Report = require('../models/Report.model');
    
    const [
      totalUsers,
      totalProviders,
      totalGuests,
      activeProviders,
      suspendedProviders,
      totalConsultations,
      todayConsultations,
      completedConsultations,
      pendingConsultations,
      totalTransactions,
      totalRevenue,
      todayRevenue,
      pendingWithdrawals,
      totalWithdrawals,
      onlineUsers,
      verifiedProviders,
      pendingKyc,
      totalReports,
      pendingReports,
      todayReports,
      totalCategories,
      totalPhonepe,
      totalReviews,
      openSupportChats,
      totalProfileEdits,
      totalReels,
      activeLiveStreams
    ] = await Promise.all([
      User.countDocuments({ isServiceProvider: false }),
      User.countDocuments({ isServiceProvider: true }),
      require('../models/Guest.model').countDocuments(),
      User.countDocuments({ isServiceProvider: true, status: 'active' }),
      User.countDocuments({ isServiceProvider: true, status: 'suspended' }),
      Consultation.countDocuments(),
      Consultation.countDocuments({
        createdAt: {
          $gte: new Date(new Date().setHours(0, 0, 0, 0))
        }
      }),
      Consultation.countDocuments({ status: 'completed' }),
      Consultation.countDocuments({ status: 'pending' }),
      require('../models/Transaction.model').countDocuments(),
      // Fix: Use Consultation model for revenue calculation instead of Transaction
      Consultation.aggregate([
        { $match: { status: 'completed', totalAmount: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } }
      ]),
      Consultation.aggregate([
        { 
          $match: { 
            status: 'completed',
            totalAmount: { $gt: 0 },
            createdAt: {
              $gte: new Date(new Date().setHours(0, 0, 0, 0))
            }
          } 
        },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } }
      ]),
      require('../models/Withdrawal.model').countDocuments({ status: 'pending' }),
      require('../models/Withdrawal.model').countDocuments(),
      User.countDocuments({ isOnline: true }),
      User.countDocuments({ isServiceProvider: true, providerVerificationStatus: 'verified' }),
      User.countDocuments({ isServiceProvider: true, providerVerificationStatus: 'pending' }),
      Report.countDocuments(),
      Report.countDocuments({ status: 'pending' }),
      Report.countDocuments({
        createdAt: {
          $gte: new Date(new Date().setHours(0, 0, 0, 0))
        }
      }),
      require('../models/Category.model').countDocuments(),
      require('../models/phonepe.model').countDocuments(),
      require('../models/Review.model').countDocuments(),
      require('../models/SupportChat.model').countDocuments({ status: { $in: ['open', 'in_progress'] } }),
      require('../models/ProfileEditLog.model').countDocuments(),
      require('../models/Reel.model').countDocuments(),
      require('../models/LiveStream.model').countDocuments({ isActive: true })
    ]);

    // Blocks users have made (same list as the admin "User Blocks" tab) — sidebar badge
    const blocksAgg = await User.aggregate([
      { $match: { 'blockedUsers.0': { $exists: true } } },
      { $project: { n: { $size: '$blockedUsers' } } },
      { $group: { _id: null, total: { $sum: '$n' } } },
    ]).catch(() => []);
    const totalBlocks = blocksAgg[0]?.total || 0;
    // Get recent activity (last 7 days)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const recentUsers = await User.find({
      createdAt: { $gte: sevenDaysAgo }
    }).sort({ createdAt: -1 }).limit(10).select('fullName email createdAt isServiceProvider');

    const recentConsultations = await Consultation.find({
      createdAt: { $gte: sevenDaysAgo }
    }).sort({ createdAt: -1 }).limit(10)
      .populate('user', 'fullName')
      .populate('provider', 'fullName')
      .select('status totalAmount createdAt');

    // Get daily stats for the last 7 days
    const dailyStats = await Promise.all([
      // Daily user registrations
      User.aggregate([
        {
          $match: {
            createdAt: { $gte: sevenDaysAgo }
          }
        },
        {
          $group: {
            _id: {
              $dateToString: { format: "%Y-%m-%d", date: "$createdAt" }
            },
            users: { $sum: 1 },
            providers: {
              $sum: { $cond: [{ $eq: ['$isServiceProvider', true] }, 1, 0] }
            }
          }
        },
        { $sort: { _id: 1 } }
      ]),
      // Daily consultations
      Consultation.aggregate([
        {
          $match: {
            createdAt: { $gte: sevenDaysAgo }
          }
        },
        {
          $group: {
            _id: {
              $dateToString: { format: "%Y-%m-%d", date: "$createdAt" }
            },
            consultations: { $sum: 1 },
            revenue: { $sum: '$totalAmount' }
          }
        },
        { $sort: { _id: 1 } }
      ])
    ]);

    // Combine daily stats
    const chartData = [];
    const last7Days = [];
    for (let i = 6; i >= 0; i--) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      const dateStr = date.toISOString().split('T')[0];
      last7Days.push(dateStr);
    }

    last7Days.forEach(date => {
      const userStat = dailyStats[0].find(stat => stat._id === date) || { users: 0, providers: 0 };
      const consultationStat = dailyStats[1].find(stat => stat._id === date) || { consultations: 0, revenue: 0 };
      
      chartData.push({
        date,
        name: new Date(date).toLocaleDateString('en-US', { weekday: 'short' }),
        users: userStat.users,
        providers: userStat.providers,
        consultations: consultationStat.consultations,
        revenue: consultationStat.revenue || 0
      });
    });

    // Get monthly revenue for the last 6 months
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

    const monthlyRevenue = await Consultation.aggregate([
      {
        $match: {
          status: 'completed',
          totalAmount: { $gt: 0 },
          createdAt: { $gte: sixMonthsAgo }
        }
      },
      {
        $group: {
          _id: {
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' }
          },
          revenue: { $sum: '$totalAmount' }
        }
      },
      { $sort: { '_id.year': 1, '_id.month': 1 } }
    ]);

    // Format monthly revenue data
    const revenueData = [];
    for (let i = 5; i >= 0; i--) {
      const date = new Date();
      date.setMonth(date.getMonth() - i);
      const year = date.getFullYear();
      const month = date.getMonth() + 1;
      
      const monthData = monthlyRevenue.find(item => 
        item._id.year === year && item._id.month === month
      );
      
      revenueData.push({
        month: date.toLocaleDateString('en-US', { month: 'short' }),
        revenue: monthData ? monthData.revenue : 0
      });
    }

    // Get top performing providers
    const topProviders = await Consultation.aggregate([
      { $match: { status: 'completed', totalAmount: { $gt: 0 } } },
      {
        $group: {
          _id: '$provider',
          totalEarnings: { $sum: '$totalAmount' },
          consultationCount: { $sum: 1 }
        }
      },
      { $sort: { totalEarnings: -1 } },
      { $limit: 5 },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'provider'
        }
      },
      { $unwind: '$provider' },
      {
        $project: {
          name: '$provider.fullName',
          earnings: '$totalEarnings',
          consultations: '$consultationCount'
        }
      }
    ]);

    res.status(200).json({
      success: true,
      data: {
        overview: {
          totalUsers: totalUsers + totalProviders + totalGuests, // All users: regular + providers + guests
          totalProviders,
          totalGuests,
          activeProviders,
          suspendedProviders,
          verifiedProviders,
          pendingKyc,
          onlineUsers
        },
        consultations: {
          total: totalConsultations,
          today: todayConsultations,
          completed: completedConsultations,
          pending: pendingConsultations
        },
        financial: {
          totalRevenue: totalRevenue[0]?.total || 0,
          todayRevenue: todayRevenue[0]?.total || 0,
          totalTransactions,
          totalPhonepe,
          pendingWithdrawals,
          totalWithdrawals
        },
        content: {
          totalCategories
        },
        platform: {
          totalReviews,
          openSupportChats
        },
        monitoring: {
          totalProfileEdits,
          totalReels,
          activeLiveStreams
        },
        reports: {
          total: totalReports,
          pending: pendingReports,
          today: todayReports,
          blocks: totalBlocks
        },
        charts: {
          dailyActivity: chartData,
          monthlyRevenue: revenueData
        },
        recentActivity: {
          users: recentUsers,
          consultations: recentConsultations
        },
        topProviders
      }
    });
  } catch (error) {
    console.error('Error fetching admin stats:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch admin statistics',
      error: error.message
    });
  }
};

// Temporary endpoint to make current user admin (for testing)
const makeCurrentUserAdmin = async (req, res, next) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.user._id,
      { isAdmin: true },
      { new: true }
    );

    res.status(200).json({
      success: true,
      message: 'User is now an admin',
      data: {
        id: user._id,
        email: user.email,
        isAdmin: user.isAdmin
      }
    });
  } catch (error) {
    console.error('Error making user admin:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to make user admin',
      error: error.message
    });
  }
};

// Create admin user if it doesn't exist
const createAdminUser = async (req, res, next) => {
  try {
    const adminEmail = process.env.ADMIN_EMAIL;
    const adminPassword = process.env.ADMIN_PASSWORD;

    if (!adminEmail || !adminPassword) {
      return res.status(400).json({
        success: false,
        message: 'Admin credentials not configured in environment variables'
      });
    }

    // Check if admin user already exists
    let adminUser = await User.findOne({ email: adminEmail });

    if (adminUser) {
      // Update existing user to be admin
      adminUser.isAdmin = true;
      adminUser.isServiceProvider = true; // Make admin also a service provider for testing
      await adminUser.save();

      return res.status(200).json({
        success: true,
        message: 'Admin user already exists and has been updated',
        data: {
          id: adminUser._id,
          email: adminUser.email,
          isAdmin: adminUser.isAdmin
        }
      });
    }

    // Create new admin user
    adminUser = new User({
      fullName: 'System Administrator',
      email: adminEmail,
      mobile: '+91 9999999999', // Default admin mobile
      password: adminPassword,
      isAdmin: true,
      isServiceProvider: true,
      isEmailVerified: true,
      isMobileVerified: true,
      status: 'active'
    });

    await adminUser.save();

    res.status(201).json({
      success: true,
      message: 'Admin user created successfully',
      data: {
        id: adminUser._id,
        email: adminUser.email,
        isAdmin: adminUser.isAdmin
      }
    });
  } catch (error) {
    console.error('Error creating admin user:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create admin user',
      error: error.message
    });
  }
};

// Get all KYC requests with filtering
const getKycRequests = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      status = 'all',
      search = ''
    } = req.query;

    // Build filter query.
    // Include anyone who is a service provider OR who has an actual KYC status
    // (a user can be pending KYC even if isServiceProvider is still false).
    const filter = {};

    if (status === 'pending') {
      // Pending KYC, plus verified providers whose newly added certificates
      // are waiting for review
      filter.$or = [
        { providerVerificationStatus: 'pending' },
        { certificateReviewPending: true },
      ];
    } else if (status !== 'all') {
      // A specific status was requested (verified/rejected)
      filter.providerVerificationStatus = status;
    } else {
      // "All" tab: providers + anyone with a real verification status set
      filter.$or = [
        { isServiceProvider: true },
        { providerVerificationStatus: { $in: ['pending', 'verified', 'rejected'] } }
      ];
    }

    // Search filter (combine with the base filter using $and so it doesn't overwrite $or)
    if (search) {
      const searchOr = [
        { fullName: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { mobile: { $regex: search, $options: 'i' } },
        { userCode: { $regex: escapeRegex(String(search).trim()), $options: 'i' } },
        { aadharNumber: { $regex: search, $options: 'i' } }
      ];

      if (filter.$or) {
        // Preserve the base $or and require the search $or as well
        const baseOr = filter.$or;
        delete filter.$or;
        filter.$and = [{ $or: baseOr }, { $or: searchOr }];
      } else {
        filter.$or = searchOr;
      }
    }

    // Execute query with pagination
    const skip = (page - 1) * limit;
    const kycRequests = await User.find(filter)
      .select('-password -fcmTokens -socialLogins') // Exclude sensitive fields only
      .populate('verifiedBy', 'fullName email')
      .populate('serviceCategories')
      .sort(status === 'pending' ? { updatedAt: -1, createdAt: -1 } : { createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    // Get total count for pagination
    const total = await User.countDocuments(filter);

    res.status(200).json({
      success: true,
      data: kycRequests,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: parseInt(limit)
      }
    });
  } catch (error) {
    console.error('Error fetching KYC requests:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch KYC requests',
      error: error.message
    });
  }
};

// Get specific KYC request by ID
const getKycRequestById = async (req, res) => {
  try {
    const { id } = req.params;

    const kycRequest = await User.findById(id)
      .select('fullName email mobile dateOfBirth gender place profession education hobbies skills languagesKnown bio aadharNumber aadharDocuments professionalCertificate professionalCertificates certificateReviewPending profilePhoto professionVideo portfolioMedia portfolioLinks serviceCategories consultationModes rates availability bankDetails providerVerificationStatus verificationNotes verifiedAt verifiedBy createdAt updatedAt')
      .populate('verifiedBy', 'fullName email')
      .populate('serviceCategories')
      .lean();

    if (!kycRequest) {
      return res.status(404).json({
        success: false,
        message: 'KYC request not found'
      });
    }

    // Attach the intro reel (stored separately in the Reel collection)
    try {
      const Reel = require('../models/Reel.model');
      const introReel = await Reel.findOne({ user: id })
        .sort({ createdAt: 1 })
        .select('videoUrl caption tags thumbnailUrl createdAt')
        .lean();
      if (introReel) {
        kycRequest.introReel = introReel;
      }
    } catch (reelErr) {
      console.error('Could not load intro reel for KYC detail (non-critical):', reelErr.message);
    }

    res.status(200).json({
      success: true,
      data: kycRequest
    });
  } catch (error) {
    console.error('Error fetching KYC request:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch KYC request details',
      error: error.message
    });
  }
};

// Set the review status of every certificate still 'pending' and clear the
// queue flag. Matching on 'pending' first keeps this a no-op (and error-free)
// when there is nothing to review.
const setPendingCertificatesStatus = async (userId, status, notes) => {
  const now = new Date();
  const result = await User.updateOne(
    { _id: userId, 'professionalCertificates.status': 'pending' },
    {
      $set: {
        'professionalCertificates.$[c].status': status,
        'professionalCertificates.$[c].reviewedAt': now,
        'professionalCertificates.$[c].reviewNote': notes || '',
        certificateReviewPending: false,
      },
    },
    { arrayFilters: [{ 'c.status': 'pending' }] }
  );
  // Flag left on with nothing pending (e.g. data edited by hand): clear it
  await User.updateOne(
    { _id: userId, certificateReviewPending: true, 'professionalCertificates.status': { $ne: 'pending' } },
    { $set: { certificateReviewPending: false } }
  );
  return result.modifiedCount > 0;
};

// Approve or reject the certificates a provider added after registration.
// Only those certificates change; the provider's own KYC status stays as it is.
// PUT /api/admin/kyc/:id/certificates  { status: 'verified' | 'rejected', notes }
const reviewKycCertificates = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, notes } = req.body;
    if (!['verified', 'rejected'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status. Must be verified or rejected' });
    }

    const provider = await User.findById(id).select('_id professionalCertificates');
    if (!provider) {
      return res.status(404).json({ success: false, message: 'Provider not found' });
    }
    const pendingCount = (provider.professionalCertificates || []).filter(c => c.status === 'pending').length;
    if (pendingCount === 0) {
      return res.status(400).json({ success: false, message: 'No certificates are waiting for review' });
    }

    await setPendingCertificatesStatus(id, status, notes);

    const { createNotification } = require('../utils/notifications');
    createNotification({
      userId: id,
      title: status === 'verified' ? 'Certificate Verified' : 'Certificate Rejected',
      message: status === 'verified'
        ? `Your ${pendingCount > 1 ? `${pendingCount} new certificates are` : 'new certificate is'} now verified.`
        : `Your new certificate${pendingCount > 1 ? 's were' : ' was'} rejected.${notes ? ` Reason: ${notes}` : ''}`,
      type: 'system',
      data: { action: 'certificate_review', status },
      sendPush: true,
      io: req.io,
    }).catch(err => console.error('Certificate review notification error:', err));

    const updated = await User.findById(id).select('professionalCertificates certificateReviewPending').lean();
    res.status(200).json({
      success: true,
      message: status === 'verified' ? 'Certificates verified' : 'Certificates rejected',
      data: updated,
    });
  } catch (error) {
    console.error('Error reviewing certificates:', error);
    res.status(500).json({ success: false, message: 'Failed to review certificates', error: error.message });
  }
};

// Verify/Approve KYC request
const verifyKycRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, notes } = req.body;

    if (!['verified', 'rejected', 'correction_requested'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status. Must be verified, rejected, or correction_requested'
      });
    }

    const updateData = {
      providerVerificationStatus: status === 'correction_requested' ? 'pending' : status,
      verificationNotes: notes || '',
      verifiedAt: new Date(),
      verifiedBy: req.user._id,
      // Track that correction was requested
      ...(status === 'correction_requested' && { correctionRequested: true, correctionNote: notes || '' }),
    };

    // If verified, also mark Aadhar as verified and ensure the user is a
    // searchable service provider (search requires isServiceProvider + active + visible).
    if (status === 'verified') {
      updateData.isAadharVerified = true;
      updateData.isServiceProvider = true;
      updateData.role = 'provider';
      updateData.status = 'active';
      updateData.isProfileHidden = false;
      // A verified account is a live provider, not a deleted one
      updateData.isDeleted = false;
      updateData.deletedAt = null;
      // NOTE: We intentionally do NOT change the provider's rate here.
      // Whatever rate the provider set during registration is kept as-is.
    }

    const provider = await User.findByIdAndUpdate(
      id,
      { $set: updateData },
      { new: true }
    ).select('-password -fcmTokens');

    if (!provider) {
      return res.status(404).json({
        success: false,
        message: 'Provider not found'
      });
    }

    // Approving the whole KYC also approves certificates added while it was open
    if (status === 'verified') {
      await setPendingCertificatesStatus(id, 'verified', notes);
      // Referral reward for whoever referred this user (paid once, on approval)
      await creditReferralRewardOnKyc(id, req.io).catch(err =>
        console.error('Referral reward on KYC approval failed:', err.message)
      );
    }

    // Send notification to provider about verification status
    try {
      if (status === 'correction_requested') {
        await sendVerificationNotification(provider._id, 'correction_requested', notes, req.io);
      } else {
        await sendVerificationNotification(provider._id, status, notes, req.io);
      }
    } catch (notificationError) {
      console.error('Error sending verification notification:', notificationError);
      // Don't fail the request if notification fails
    }

    res.status(200).json({
      success: true,
      message: status === 'verified' ? 'Provider verified successfully' 
             : status === 'rejected' ? 'Provider rejected'
             : 'Correction requested from provider',
      data: provider
    });
  } catch (error) {
    console.error('Error verifying KYC request:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to verify KYC request',
      error: error.message
    });
  }
};

// Bulk verify existing providers (for migration)
const bulkVerifyExistingProviders = async (req, res) => {
  try {
    // Find all existing service providers who don't have verification status set
    const existingProviders = await User.find({
      isServiceProvider: true,
      $or: [
        { providerVerificationStatus: { $exists: false } },
        { providerVerificationStatus: 'pending' }
      ]
    });

    console.log(`Found ${existingProviders.length} existing providers to verify`);

    // Update all existing providers to verified status
    const updateResult = await User.updateMany(
      {
        isServiceProvider: true,
        $or: [
          { providerVerificationStatus: { $exists: false } },
          { providerVerificationStatus: 'pending' }
        ]
      },
      {
        $set: {
          providerVerificationStatus: 'verified',
          verificationNotes: 'Bulk verified - existing provider',
          verifiedAt: new Date(),
          verifiedBy: req.user._id,
          isAadharVerified: true
        }
      }
    );

    // Bulk-verified users who were referred: pay their referrers too
    const pendingReferred = await User.find({
      referralRewardPending: true,
      providerVerificationStatus: 'verified',
    }).select('_id').lean();
    for (const u of pendingReferred) {
      await creditReferralRewardOnKyc(u._id, req.io).catch(() => {});
    }
    res.status(200).json({
      success: true,
      message: `Successfully verified ${updateResult.modifiedCount} existing providers`,
      data: {
        foundProviders: existingProviders.length,
        modifiedCount: updateResult.modifiedCount
      }
    });
  } catch (error) {
    console.error('Error bulk verifying providers:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to bulk verify providers',
      error: error.message
    });
  }
};

// Fix user roles - assign proper roles based on user data
const fixUserRoles = async (req, res) => {
  try {
    console.log('🔧 Starting user role fix...');

    // Get all users with null roles
    const usersWithNullRoles = await User.find({ 
      $or: [
        { role: null },
        { role: { $exists: false } },
        { role: '' }
      ]
    });

    console.log(`Found ${usersWithNullRoles.length} users with null/missing roles`);
    
    let providersFixed = 0;
    let usersFixed = 0;

    for (const user of usersWithNullRoles) {
      let newRole = 'user'; // default role
      
      // Check if user has provider-like fields
      if (user.profession || user.experience || user.callRate || user.isServiceProvider) {
        newRole = 'provider';
        providersFixed++;
      } else {
        usersFixed++;
      }
      
      // Update the user's role
      await User.findByIdAndUpdate(user._id, { role: newRole });
      console.log(`Updated ${user.fullName || user.email} to role: ${newRole}`);
    }

    // Get updated counts
    const totalProviders = await User.countDocuments({ role: 'provider' });
    const totalUsers = await User.countDocuments({ role: 'user' });

    console.log('✅ User roles fixed successfully');

    res.status(200).json({
      success: true,
      message: 'User roles have been fixed successfully',
      data: {
        usersProcessed: usersWithNullRoles.length,
        providersFixed,
        usersFixed,
        finalCounts: {
          totalProviders,
          totalUsers
        }
      }
    });

  } catch (error) {
    console.error('❌ Error fixing user roles:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fix user roles',
      error: error.message
    });
  }
};

// Get all reports and blocks
const getReportsAndBlocks = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      type = 'all', // 'reports', 'blocks', or 'all'
      status = 'all', // 'pending', 'reviewed', 'resolved', or 'all'
      sortBy = 'createdAt',
      sortOrder = 'desc'
    } = req.query;

    // Get all users with reports or blocks
    const users = await User.find({
      $or: [
        { 'reportedUsers.0': { $exists: true } },
        { 'blockedUsers.0': { $exists: true } }
      ]
    })
    .select('fullName email mobile userCode reportedUsers blockedUsers')
    .populate('reportedUsers.userId', 'fullName email mobile profilePhoto userCode')
    .populate('blockedUsers.userId', 'fullName email mobile profilePhoto userCode')
    .lean();

    // Flatten and format the data
    let allItems = [];

    users.forEach(user => {
      // Add reports
      if (type === 'all' || type === 'reports') {
        user.reportedUsers?.forEach(report => {
          if (status === 'all' || report.status === status) {
            allItems.push({
              type: 'report',
              id: report._id,
              reporter: {
                id: user._id,
                name: user.fullName,
                email: user.email,
                mobile: user.mobile
              },
              reported: report.userId,
              reason: report.reason,
              description: report.description,
              status: report.status,
              date: report.reportedAt,
              createdAt: report.reportedAt
            });
          }
        });
      }

      // Add blocks
      if (type === 'all' || type === 'blocks') {
        user.blockedUsers?.forEach(block => {
          allItems.push({
            type: 'block',
            id: block._id,
            blocker: {
              id: user._id,
              userCode: user.userCode,
              name: user.fullName,
              email: user.email,
              mobile: user.mobile
            },
            blocked: block.userId,
            reason: block.reason,
            date: block.blockedAt,
            createdAt: block.blockedAt
          });
        });
      }
    });

    // Sort
    allItems.sort((a, b) => {
      const aVal = a[sortBy] || a.date;
      const bVal = b[sortBy] || b.date;
      return sortOrder === 'desc' 
        ? new Date(bVal) - new Date(aVal)
        : new Date(aVal) - new Date(bVal);
    });

    // Paginate
    const skip = (page - 1) * limit;
    const paginatedItems = allItems.slice(skip, skip + parseInt(limit));

    res.status(200).json({
      success: true,
      data: {
        items: paginatedItems,
        pagination: {
          currentPage: parseInt(page),
          totalPages: Math.ceil(allItems.length / limit),
          totalItems: allItems.length,
          itemsPerPage: parseInt(limit)
        }
      }
    });
  } catch (error) {
    console.error('Error fetching reports and blocks:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch reports and blocks',
      error: error.message
    });
  }
};

// Update report status
const updateReportStatus = async (req, res) => {
  try {
    const { userId, reportId } = req.params;
    const { status } = req.body;

    if (!['pending', 'reviewed', 'resolved'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status. Must be pending, reviewed, or resolved'
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const report = user.reportedUsers.id(reportId);
    if (!report) {
      return res.status(404).json({
        success: false,
        message: 'Report not found'
      });
    }

    report.status = status;
    await user.save();

    res.status(200).json({
      success: true,
      message: 'Report status updated successfully',
      data: report
    });
  } catch (error) {
    console.error('Error updating report status:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update report status',
      error: error.message
    });
  }
};

const { Transaction } = require('../models');
const Settings = require('../models/Settings.model');
const PhonePe = require('../models/phonepe.model');

const DEFAULT_MONETIZATION_SETTINGS = {
  platformCommission: 10,
  walletRechargeFee: 2,
  minWithdrawal: 100,
  maxWithdrawal: 50000,
};

const DEFAULT_COMMISSION_RULES = [
  {
    id: 'default-1',
    category: 'General',
    type: 'percentage',
    rate: 10,
    minAmount: 0,
    maxAmount: 0,
    isActive: true,
    effectiveFrom: new Date().toISOString().split('T')[0],
    description: 'Default commission rate for all services',
  },
];

const DEFAULT_PLATFORM_FEES = {
  bookingFee: 2.99,
  paymentProcessingFee: 2.9,
  cancellationFee: 10,
  refundFee: 5,
  disputeFee: 25,
};

const DEFAULT_TIERED_COMMISSIONS = [
  { id: 'tier-1', minEarnings: 0, maxEarnings: 1000, rate: 10, level: 'Bronze' },
  { id: 'tier-2', minEarnings: 1001, maxEarnings: 5000, rate: 12, level: 'Silver' },
  { id: 'tier-3', minEarnings: 5001, maxEarnings: 15000, rate: 15, level: 'Gold' },
  { id: 'tier-4', minEarnings: 15001, maxEarnings: -1, rate: 18, level: 'Platinum' },
];

const getOrCreateSettings = async (key, defaultValue) => {
  let setting = await Settings.findOne({ key });
  if (!setting) {
    setting = await Settings.create({
      key,
      value: defaultValue,
      type: typeof defaultValue === 'object' ? 'object' : typeof defaultValue,
      description: `Default value for ${key}`,
    });
  }
  return setting.value;
};

const updateSettings = async (key, value) => {
  const type = typeof value === 'object' ? 'object' : typeof value;
  const setting = await Settings.findOneAndUpdate(
    { key },
    { value, type },
    { new: true, upsert: true, runValidators: true }
  );
  return setting.value;
};

const buildDateFilter = (startDate, endDate) => {
  const filter = {};
  if (startDate) filter.$gte = new Date(startDate);
  if (endDate) {
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);
    filter.$lte = end;
  }
  return Object.keys(filter).length > 0 ? filter : undefined;
};

// Money in / money out for the admin Monetization page, from the actual
// transaction records (and withdrawal requests) in the chosen date range.
const buildPaymentSummary = async (dateFilter) => {
  const Withdrawal = require('../models/Withdrawal.model');
  const match = { status: { $nin: ['pending', 'failed', 'cancelled'] } };
  if (dateFilter) match.createdAt = dateFilter;
  const rows = await Transaction.aggregate([
    { $match: match },
    {
      $group: {
        _id: { type: '$type', category: '$category', userType: '$userType' },
        amount: { $sum: '$amount' },
        count: { $sum: 1 },
      },
    },
  ]);
  const round = (n) => Math.round((n || 0) * 100) / 100;
  const bucket = () => ({ amount: 0, count: 0 });
  const add = (b, r) => { b.amount += r.amount || 0; b.count += r.count || 0; };
  const out = {
    recharges: { ...bucket(), users: bucket(), guests: bucket() },
    bonuses: bucket(),
    adminCredits: bucket(),
    calls: { clientSpend: bucket(), providerCredits: bucket() },
    live: { viewerSpend: bucket(), streamerCredits: bucket() },
    refunds: bucket(),
    penalties: bucket(),
  };
  rows.forEach((r) => {
    const { type, category, userType } = r._id || {};
    if (category === 'deposit' && ['deposit', 'credit', 'wallet_credit'].includes(type)) {
      add(out.recharges, r);
      add(userType === 'Guest' ? out.recharges.guests : out.recharges.users, r);
    } else if (type === 'bonus' || category === 'bonus') {
      add(out.bonuses, r);
    } else if (category === 'adjustment' && type === 'credit') {
      add(out.adminCredits, r);
    } else if (category === 'consultation' && ['debit', 'consultation_payment', 'consultation'].includes(type)) {
      add(out.calls.clientSpend, r);
    } else if (category === 'consultation' && ['credit', 'earning'].includes(type)) {
      add(out.calls.providerCredits, r);
    } else if (category === 'live-stream' && type === 'debit') {
      add(out.live.viewerSpend, r);
    } else if (category === 'live-stream' && type === 'credit') {
      add(out.live.streamerCredits, r);
    } else if (category === 'refund' || type === 'refund') {
      add(out.refunds, r);
    } else if (type === 'penalty' || category === 'penalty') {
      add(out.penalties, r);
    }
  });

  // Withdrawals come from the requests themselves (status shows if they were paid)
  const wMatch = {};
  if (dateFilter) wMatch.createdAt = dateFilter;
  const wRows = await Withdrawal.aggregate([
    { $match: wMatch },
    { $group: { _id: '$status', amount: { $sum: '$amount' }, net: { $sum: { $ifNull: ['$netAmount', '$amount'] } }, count: { $sum: 1 } } },
  ]);
  const withdrawals = { requested: bucket(), paid: bucket(), inProgress: bucket(), rejected: bucket() };
  wRows.forEach((w) => {
    const r = { amount: w.amount, count: w.count };
    add(withdrawals.requested, r);
    if (w._id === 'processed' || w._id === 'approved') add(withdrawals.paid, { amount: w.net, count: w.count });
    else if (w._id === 'pending' || w._id === 'processing') add(withdrawals.inProgress, r);
    else add(withdrawals.rejected, r); // rejected, failed, cancelled
  });

  const fix = (o) => {
    if (o && typeof o === 'object') Object.keys(o).forEach((k) => {
      if (k === 'amount') o[k] = round(o[k]);
      else fix(o[k]);
    });
    return o;
  };
  fix(out);
  fix(withdrawals);
  out.calls.platformCommission = round(out.calls.clientSpend.amount - out.calls.providerCredits.amount);
  out.live.platformCommission = round(out.live.viewerSpend.amount - out.live.streamerCredits.amount);
  out.withdrawals = withdrawals;
  out.moneyIn = round(out.recharges.amount + out.bonuses.amount + out.adminCredits.amount + out.refunds.amount);
  out.moneyOut = round(withdrawals.paid.amount);
  return out;
};

const getMonetizationOverview = async (req, res, next) => {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = buildDateFilter(startDate, endDate);

    const settings = await getOrCreateSettings('monetization', DEFAULT_MONETIZATION_SETTINGS);
    const commissionRate = settings.platformCommission || DEFAULT_MONETIZATION_SETTINGS.platformCommission;
    const walletFeePct = settings.walletRechargeFee || DEFAULT_MONETIZATION_SETTINGS.walletRechargeFee;

    const consultationMatch = { status: 'completed', totalAmount: { $gt: 0 } };
    if (dateFilter) consultationMatch.createdAt = dateFilter;

    const consultationAgg = await Consultation.aggregate([
      { $match: consultationMatch },
      {
        $group: {
          _id: null,
          totalGross: { $sum: '$totalAmount' },
          transactions: { $sum: 1 },
        },
      },
    ]);
    const totalGross = consultationAgg[0]?.totalGross || 0;
    const commissionTransactions = consultationAgg[0]?.transactions || 0;
    const commissionRevenue = Math.round(totalGross * commissionRate) / 100;

    const rechargeMatch = { status: 'completed', amount: { $gt: 0 } };
    if (dateFilter) rechargeMatch.createdAt = dateFilter;

    const walletRecharges = await PhonePe.find({
      ...(dateFilter ? { createdAt: dateFilter } : {}),
      transactionStatus: 'CR',
      amount: { $gt: 0 },
    });
    const totalRechargeAmount = walletRecharges.reduce((s, r) => s + (r.amount || 0), 0);
    const walletRechargeCount = walletRecharges.length;
    const walletRechargeRevenue = Math.round(totalRechargeAmount * walletFeePct) / 100;

    const totalRevenue = commissionRevenue + walletRechargeRevenue;

    const prevMonthStart = new Date();
    prevMonthStart.setMonth(prevMonthStart.getMonth() - 1);
    prevMonthStart.setDate(1);
    const prevMonthEnd = new Date();
    prevMonthEnd.setDate(0);
    prevMonthEnd.setHours(23, 59, 59, 999);

    const currMonthStart = new Date();
    currMonthStart.setDate(1);

    const [prevComm, currComm, prevWallet, currWallet] = await Promise.all([
      Consultation.aggregate([
        { $match: { status: 'completed', totalAmount: { $gt: 0 }, createdAt: { $gte: prevMonthStart, $lte: prevMonthEnd } } },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } },
      ]),
      Consultation.aggregate([
        { $match: { status: 'completed', totalAmount: { $gt: 0 }, createdAt: { $gte: currMonthStart } } },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } },
      ]),
      PhonePe.find({
        createdAt: { $gte: prevMonthStart, $lte: prevMonthEnd },
        transactionStatus: 'CR',
        amount: { $gt: 0 },
      }),
      PhonePe.find({
        createdAt: { $gte: currMonthStart },
        transactionStatus: 'CR',
        amount: { $gt: 0 },
      }),
    ]);

    const prevTotal = (prevComm[0]?.total || 0) * commissionRate / 100
      + prevWallet.reduce((s, r) => s + (r.amount || 0), 0) * walletFeePct / 100;
    const currTotal = (currComm[0]?.total || 0) * commissionRate / 100
      + currWallet.reduce((s, r) => s + (r.amount || 0), 0) * walletFeePct / 100;
    const growth = prevTotal > 0 ? Math.round(((currTotal - prevTotal) / prevTotal) * 1000) / 10 : 0;

    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
    sixMonthsAgo.setDate(1);

    const monthlyConsultations = await Consultation.aggregate([
      {
        $match: {
          status: 'completed',
          totalAmount: { $gt: 0 },
          createdAt: { $gte: sixMonthsAgo },
        },
      },
      {
        $group: {
          _id: {
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' },
          },
          gross: { $sum: '$totalAmount' },
          txCount: { $sum: 1 },
        },
      },
      { $sort: { '_id.year': 1, '_id.month': 1 } },
    ]);

    const monthlyRechargesRaw = await PhonePe.aggregate([
      {
        $match: {
          transactionStatus: 'CR',
          amount: { $gt: 0 },
          createdAt: { $gte: sixMonthsAgo },
        },
      },
      {
        $group: {
          _id: {
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' },
          },
          total: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ]);

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlyData = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date();
      d.setMonth(d.getMonth() - i);
      const year = d.getFullYear();
      const month = d.getMonth() + 1;
      const c = monthlyConsultations.find(m => m._id.year === year && m._id.month === month);
      const w = monthlyRechargesRaw.find(m => m._id.year === year && m._id.month === month);
      const commissionAmt = Math.round((c?.gross || 0) * commissionRate * 100) / 10000;
      const walletAmt = Math.round((w?.total || 0) * walletFeePct * 100) / 10000;
      monthlyData.push({
        month: monthNames[month - 1],
        commission: commissionAmt,
        subscriptions: 0,
        wallet: walletAmt,
      });
    }

    res.json({
      success: true,
      data: {
        commission: {
          revenue: commissionRevenue,
          transactions: commissionTransactions,
          rate: commissionRate,
          growth,
        },
        subscriptions: {
          revenue: 0,
          count: 0,
          growth: 0,
        },
        walletRecharges: {
          revenue: walletRechargeRevenue,
          count: walletRechargeCount,
          feePercentage: walletFeePct,
          growth,
        },
        totalRevenue,
        monthlyData,
        growthOverall: growth,
        settings,
        // Never let the summary break the rest of the page
        paymentSummary: await buildPaymentSummary(dateFilter).catch((e) => {
          console.error('Payment summary failed:', e.message);
          return null;
        }),
      },
    });
  } catch (error) {
    next(error);
  }
};

const getMonetizationSettings = async (req, res, next) => {
  try {
    const settings = await getOrCreateSettings('monetization', DEFAULT_MONETIZATION_SETTINGS);
    res.json({ success: true, data: settings });
  } catch (error) {
    next(error);
  }
};

const updateMonetizationSettings = async (req, res, next) => {
  try {
    const { platformCommission, walletRechargeFee, minWithdrawal, maxWithdrawal } = req.body;
    if (platformCommission !== undefined) {
      const pc = Number(platformCommission);
      if (!Number.isFinite(pc) || pc < 0 || pc > 100) {
        return res.status(400).json({ success: false, message: 'Platform commission must be between 0 and 100' });
      }
    }
    const current = await getOrCreateSettings('monetization', DEFAULT_MONETIZATION_SETTINGS);
    const updated = {
      ...current,
      ...(platformCommission !== undefined && { platformCommission: Number(platformCommission) }),
      ...(walletRechargeFee !== undefined && { walletRechargeFee: Number(walletRechargeFee) }),
      ...(minWithdrawal !== undefined && { minWithdrawal: Number(minWithdrawal) }),
      ...(maxWithdrawal !== undefined && { maxWithdrawal: Number(maxWithdrawal) }),
    };
    const result = await updateSettings('monetization', updated);
    // Billing caches the commission for 30s; drop it so the new % applies to the next charge
    require('../utils/platformCommission').clearPlatformCommissionCache();
    res.json({ success: true, data: result, message: 'Monetization settings updated' });
  } catch (error) {
    next(error);
  }
};

const getCommissionRules = async (req, res, next) => {
  try {
    const rules = await getOrCreateSettings('commissionRules', DEFAULT_COMMISSION_RULES);
    res.json({ success: true, data: rules });
  } catch (error) {
    next(error);
  }
};

const createCommissionRule = async (req, res, next) => {
  try {
    const rules = await getOrCreateSettings('commissionRules', DEFAULT_COMMISSION_RULES);
    const newRule = {
      id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      category: req.body.category,
      type: req.body.type || 'percentage',
      rate: Number(req.body.rate) || 0,
      minAmount: Number(req.body.minAmount) || 0,
      maxAmount: Number(req.body.maxAmount) || 0,
      isActive: req.body.isActive !== false,
      effectiveFrom: req.body.effectiveFrom || new Date().toISOString().split('T')[0],
      description: req.body.description || '',
    };
    rules.push(newRule);
    await updateSettings('commissionRules', rules);
    res.json({ success: true, data: newRule, message: 'Commission rule created' });
  } catch (error) {
    next(error);
  }
};

const updateCommissionRule = async (req, res, next) => {
  try {
    const { id } = req.params;
    const rules = await getOrCreateSettings('commissionRules', DEFAULT_COMMISSION_RULES);
    const idx = rules.findIndex(r => r.id === id);
    if (idx === -1) return res.status(404).json({ success: false, message: 'Rule not found' });
    rules[idx] = {
      ...rules[idx],
      ...(req.body.category !== undefined && { category: req.body.category }),
      ...(req.body.type !== undefined && { type: req.body.type }),
      ...(req.body.rate !== undefined && { rate: Number(req.body.rate) }),
      ...(req.body.minAmount !== undefined && { minAmount: Number(req.body.minAmount) }),
      ...(req.body.maxAmount !== undefined && { maxAmount: Number(req.body.maxAmount) }),
      ...(req.body.isActive !== undefined && { isActive: req.body.isActive }),
      ...(req.body.description !== undefined && { description: req.body.description }),
    };
    await updateSettings('commissionRules', rules);
    res.json({ success: true, data: rules[idx], message: 'Commission rule updated' });
  } catch (error) {
    next(error);
  }
};

const deleteCommissionRule = async (req, res, next) => {
  try {
    const { id } = req.params;
    const rules = await getOrCreateSettings('commissionRules', DEFAULT_COMMISSION_RULES);
    const filtered = rules.filter(r => r.id !== id);
    if (filtered.length === rules.length) {
      return res.status(404).json({ success: false, message: 'Rule not found' });
    }
    await updateSettings('commissionRules', filtered);
    res.json({ success: true, message: 'Commission rule deleted' });
  } catch (error) {
    next(error);
  }
};

const getPlatformFees = async (req, res, next) => {
  try {
    const fees = await getOrCreateSettings('platformFees', DEFAULT_PLATFORM_FEES);
    res.json({ success: true, data: fees });
  } catch (error) {
    next(error);
  }
};

const updatePlatformFees = async (req, res, next) => {
  try {
    const current = await getOrCreateSettings('platformFees', DEFAULT_PLATFORM_FEES);
    const updated = {
      ...current,
      ...(req.body.bookingFee !== undefined && { bookingFee: Number(req.body.bookingFee) }),
      ...(req.body.paymentProcessingFee !== undefined && { paymentProcessingFee: Number(req.body.paymentProcessingFee) }),
      ...(req.body.cancellationFee !== undefined && { cancellationFee: Number(req.body.cancellationFee) }),
      ...(req.body.refundFee !== undefined && { refundFee: Number(req.body.refundFee) }),
      ...(req.body.disputeFee !== undefined && { disputeFee: Number(req.body.disputeFee) }),
    };
    const result = await updateSettings('platformFees', updated);
    res.json({ success: true, data: result, message: 'Platform fees updated' });
  } catch (error) {
    next(error);
  }
};

const getTieredCommissions = async (req, res, next) => {
  try {
    const tiers = await getOrCreateSettings('tieredCommissions', DEFAULT_TIERED_COMMISSIONS);
    res.json({ success: true, data: tiers });
  } catch (error) {
    next(error);
  }
};

const updateTieredCommissions = async (req, res, next) => {
  try {
    const { tiers } = req.body;
    if (!Array.isArray(tiers)) {
      return res.status(400).json({ success: false, message: 'tiers must be an array' });
    }
    const cleaned = tiers.map(t => ({
      id: t.id || `tier-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      minEarnings: Number(t.minEarnings) || 0,
      maxEarnings: Number(t.maxEarnings) || 0,
      rate: Number(t.rate) || 0,
      level: t.level || '',
    }));
    const result = await updateSettings('tieredCommissions', cleaned);
    res.json({ success: true, data: result, message: 'Tiered commissions updated' });
  } catch (error) {
    next(error);
  }
};

const getCommissionStats = async (req, res, next) => {
  try {
    const monetization = await getOrCreateSettings('monetization', DEFAULT_MONETIZATION_SETTINGS);
    const commissionRate = monetization.platformCommission || 10;

    const completedAgg = await Consultation.aggregate([
      { $match: { status: 'completed', totalAmount: { $gt: 0 } } },
      {
        $group: {
          _id: null,
          gross: { $sum: '$totalAmount' },
          transactions: { $sum: 1 },
        },
      },
    ]);
    const totalGross = completedAgg[0]?.gross || 0;
    const totalTransactions = completedAgg[0]?.transactions || 0;
    const totalCommissionEarned = Math.round(totalGross * commissionRate) / 100;
    const averageCommissionRate = commissionRate;

    const pendingAgg = await Consultation.aggregate([
      { $match: { status: { $in: ['ongoing', 'pending'] }, totalAmount: { $gt: 0 } } },
      { $group: { _id: null, gross: { $sum: '$totalAmount' } } },
    ]);
    const pendingCommissions = Math.round((pendingAgg[0]?.gross || 0) * commissionRate) / 100;

    res.json({
      success: true,
      data: {
        totalCommissionEarned,
        averageCommissionRate,
        totalTransactions,
        pendingCommissions,
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getAllProviders,
  getProviderById,
  updateProvider,
  updateProviderStatus,
  toggleProviderVisibility,
  toggleProviderRecommended,
  getAdminStats,
  makeCurrentUserAdmin,
  createAdminUser,
  getKycRequests,
  getKycRequestById,
  verifyKycRequest,
  reviewKycCertificates,
  bulkVerifyExistingProviders,
  fixUserRoles,
  getReportsAndBlocks,
  updateReportStatus,
  getMonetizationOverview,
  getMonetizationSettings,
  updateMonetizationSettings,
  getCommissionRules,
  createCommissionRule,
  updateCommissionRule,
  deleteCommissionRule,
  getPlatformFees,
  updatePlatformFees,
  getTieredCommissions,
  updateTieredCommissions,
  getCommissionStats,
};
