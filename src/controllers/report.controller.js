const { User, Consultation, Guest } = require('../models');
const Chat = require('../models/Chat');
const Report = require('../models/Report.model');
const { AppError } = require('../middlewares/errorHandler');
const { sendReportNotificationEmail, sendWarningEmail } = require('../utils/sendEmail');
const { createNotification } = require('../utils/notifications');

// @desc    Submit report and optionally block user
// @route   POST /api/reports
// @access  Private
const submitReport = async (req, res, next) => {
  try {
    const { reportedUserId, consultationId, chatId, reason, description, shouldBlock } = req.body;
    const reporterId = req.user._id;

    console.log('📝 Report submission received:', {
      reporterId,
      reportedUserId,
      consultationId,
      reason,
      shouldBlock,
    });

    // Validation
    if (!reportedUserId || !reason || !description) {
      console.error('❌ Validation failed - missing fields:', {
        hasReportedUserId: !!reportedUserId,
        hasConsultationId: !!consultationId,
        hasReason: !!reason,
        hasDescription: !!description,
      });
      return next(new AppError('All fields are required', 400));
    }

    // The report can come from a call (consultation) or from a chat. A chat id
    // can arrive as `chatId` or, from older clients, inside `consultationId`.
    const mongoose = require('mongoose');
    const isValidId = (v) => mongoose.Types.ObjectId.isValid(v);
    let consultation = null;
    let chat = null;
    if (consultationId && isValidId(consultationId)) {
      consultation = await Consultation.findById(consultationId);
    }
    if (!consultation) {
      const candidateChatId = chatId || consultationId;
      if (candidateChatId && isValidId(candidateChatId)) {
        chat = await Chat.findById(candidateChatId);
      }
    }
    if (!consultation && !chat && reportedUserId && isValidId(reportedUserId)) {
      // The client may not know the chat id: find the chat between these two people.
      chat = await Chat.findOne({
        $or: [
          { user: reporterId, provider: reportedUserId },
          { user: reportedUserId, provider: reporterId },
        ],
      });
    }
    if (!consultation && !chat) {
      console.error('❌ Consultation/chat not found:', { consultationId, chatId });
      return next(new AppError('Consultation not found', 404));
    }
    // Verify reporter was part of the consultation or chat
    const context = consultation || chat;
    const isParticipant =
      context.user?.toString() === reporterId.toString() ||
      context.provider?.toString() === reporterId.toString();
    if (!isParticipant) {
      console.error('❌ User not participant:', {
        reporterId,
        contextUser: context.user,
        contextProvider: context.provider,
      });
      return next(new AppError('You can only report users from your consultations', 403));
    }
    // The reported person must be the other participant
    const otherId = [context.user, context.provider]
      .map((x) => x && x.toString())
      .find((x) => x && x !== reporterId.toString());
    if (otherId && otherId !== String(reportedUserId)) {
      return next(new AppError('Reported user is not part of this conversation', 400));
    }
    // The reported person can be a registered user OR a guest (providers get calls from guests)
    let reportedUser = await User.findById(reportedUserId);
    let reportedIsGuest = false;
    if (!reportedUser) {
      const reportedGuest = await Guest.findById(reportedUserId).select('name').lean();
      if (reportedGuest) {
        reportedUser = { _id: reportedGuest._id, fullName: reportedGuest.name, email: '', isGuest: true };
        reportedIsGuest = true;
      }
    }
    if (!reportedUser) {
      return next(new AppError('Reported user not found', 404));
    }

    // Create report
    const report = await Report.create({
      reporter: reporterId,
      reported: reportedUserId,
      ...(consultation ? { consultation: consultation._id } : { chat: chat._id }),
      reason,
      description,
      isBlocked: shouldBlock || false,
    });

    // If shouldBlock is true, add to the reporter's blocked users. The reporter can be a
    // user or a guest, and a single $push avoids re-validating their whole account
    // (saving the full document used to fail for accounts with older data).
    if (shouldBlock) {
      const Reporter = req.user.isGuest ? Guest : User;
      await Reporter.updateOne(
        { _id: reporterId, 'blockedUsers.userId': { $ne: reportedUserId } },
        {
          $push: {
            blockedUsers: {
              userId: reportedUserId,
              userType: reportedIsGuest ? 'Guest' : 'User',
              reason,
              blockedAt: new Date(),
            },
          },
        }
      );
    }

    // Count total reports against this user
    const totalReports = await Report.countDocuments({
      reported: reportedUserId,
      status: { $in: ['pending', 'reviewed'] },
    });

    // Notify admins in the admin panel bell (this used to be saved as a normal
    // user notification for "admin", so it never showed in the admin panel).
    const { createAdminNotification } = require('../utils/notifications');
    const where = chat ? 'chat' : 'call';
    await createAdminNotification({
      title: 'New User Report',
      message: `${req.user.fullName || 'A user'} reported ${reportedUser.fullName || 'a user'} from a ${where} (${String(reason).replace(/_/g, ' ')}). Total reports: ${totalReports}`,
      type: 'report',
      data: {
        reportId: report._id,
        reporterId,
        reportedUserId,
        reason,
        source: where,
        totalReports,
        isBlocked: shouldBlock,
        action: 'new_report',
      },
      triggeredBy: reporterId,
      affectedUser: reportedUserId,
      io: req.io,
    }).catch((err) => console.error('Admin report notification failed:', err.message));

    // Send email notification to admin
    try {
      await sendReportNotificationEmail({
        reporterName: req.user.fullName,
        reportedName: reportedUser.fullName,
        reportedEmail: reportedUser.email,
        reason,
        description,
        totalReports,
        isBlocked: shouldBlock,
        reportId: report._id,
      });
    } catch (emailError) {
      console.error('Failed to send report email:', emailError);
    }

    // Auto-send warning if this is the first, second, or third report
    if (totalReports <= 3) {
      try {
        // Fetch full report history for dynamic email
        const allReportsAgainstUser = await Report.find({ reported: reportedUserId })
          .populate('reporter', 'fullName')
          .sort({ createdAt: -1 });

        const totalBlocks = allReportsAgainstUser.filter(r => r.isBlocked).length;
        const reportHistory = allReportsAgainstUser.map(r => ({
          reason: r.reason,
          date: r.createdAt,
          reporterName: r.reporter?.fullName || 'Anonymous',
          isBlocked: r.isBlocked,
        }));

        if (reportedUser.email) {
          await sendWarningEmail({
            userName: reportedUser.fullName,
            userEmail: reportedUser.email,
            warningNumber: totalReports,
            reason,
            totalReports,
            totalBlocks,
            reportHistory,
          });
        }

        // Update report with warning sent
        report.warningsSent = totalReports;
        report.actionTaken = 'warning';
        await report.save();
      } catch (emailError) {
        console.error('Failed to send warning email:', emailError);
      }
    }

    res.status(201).json({
      success: true,
      message: shouldBlock 
        ? 'Report submitted and user blocked successfully' 
        : 'Report submitted successfully',
      data: {
        report,
        totalReports,
        warningLevel: totalReports <= 3 ? totalReports : 'requires_admin_action',
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all reports (Admin only)
// @route   GET /api/reports
// @access  Private/Admin
const getAllReports = async (req, res, next) => {
  try {
    const { page = 1, limit = 20, status, reportedUserId, search, blocked, source } = req.query;

    const query = {};
    if (status) query.status = status;
    if (reportedUserId) query.reported = reportedUserId;
    if (blocked === 'true') query.isBlocked = true;
    if (source === 'chat') query.chat = { $exists: true, $ne: null };
    if (source === 'call') query.consultation = { $exists: true, $ne: null };

    // Search by reporter / reported name, email, mobile or userCode
    if (search && String(search).trim()) {
      const rx = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const matched = await User.find({
        $or: [{ fullName: rx }, { email: rx }, { mobile: rx }, { userCode: rx }],
      }).select('_id').limit(500).lean();
      const ids = matched.map((u) => u._id);
      query.$or = [{ reporter: { $in: ids } }, { reported: { $in: ids } }, { description: rx }];
    }

    const userFields = 'fullName email mobile profilePhoto userCode';
    const reports = await Report.find(query)
      .populate('reporter', userFields)
      .populate('reported', userFields)
      .populate('consultation', 'type duration startTime')
      .populate('chat', 'createdAt')
      .populate('reviewedBy', 'fullName email')
      .sort({ createdAt: -1 })
      .skip((parseInt(page) - 1) * parseInt(limit))
      .limit(parseInt(limit));

    const total = await Report.countDocuments(query);

    // A guest isn't in the User collection, so their populate comes back empty:
    // fill the name in from the Guest collection so the admin sees who it was.
    const emptyIds = new Set();
    reports.forEach((r) => {
      if (!r.reporter && r.get('reporter')) emptyIds.add(String(r.get('reporter')));
      if (!r.reported && r.get('reported')) emptyIds.add(String(r.get('reported')));
    });
    let guestById = {};
    if (emptyIds.size) {
      const guests = await Guest.find({ _id: { $in: [...emptyIds] } }).select('name mobile').lean();
      guestById = Object.fromEntries(guests.map((g) => [String(g._id), g]));
    }
    const asGuest = (id) => {
      const g = id && guestById[String(id)];
      return g ? { _id: g._id, fullName: `${g.name} (Guest)`, mobile: g.mobile, email: '', isGuest: true } : null;
    };
    const data = reports.map((r) => {
      const obj = r.toObject();
      if (!obj.reporter) obj.reporter = asGuest(r.get('reporter')) || obj.reporter;
      if (!obj.reported) obj.reported = asGuest(r.get('reported')) || obj.reported;
      return obj;
    });
    // Get statistics
    const stats = await Report.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
        },
      },
    ]);

    res.status(200).json({
      success: true,
      data,
      stats,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get reports for a specific user (Admin only)
// @route   GET /api/reports/user/:userId
// @access  Private/Admin
const getUserReports = async (req, res, next) => {
  try {
    const { userId } = req.params;

    const reports = await Report.find({ reported: userId })
      .populate('reporter', 'fullName email mobile')
      .populate('consultation', 'type duration startTime')
      .sort({ createdAt: -1 });

    const totalReports = reports.length;
    const pendingReports = reports.filter((r) => r.status === 'pending').length;
    const warningsSent = Math.max(...reports.map((r) => r.warningsSent), 0);

    res.status(200).json({
      success: true,
      data: {
        reports,
        summary: {
          totalReports,
          pendingReports,
          warningsSent,
          requiresAction: totalReports > 3 && pendingReports > 0,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Take action on report (Admin only)
// @route   PUT /api/reports/:id/action
// @access  Private/Admin
const takeActionOnReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { action, adminNotes } = req.body;
    const adminId = req.user._id;

    console.log('🎯 takeActionOnReport called:', {
      reportId: id,
      action,
      hasAdminNotes: !!adminNotes,
      adminId,
    });

    if (!action || !['warning', 'suspended', 'dismissed'].includes(action)) {
      return next(new AppError('Valid action is required (warning, suspended, dismissed)', 400));
    }

    const report = await Report.findById(id).populate('reported', 'fullName email');
    if (!report) {
      console.error('❌ Report not found:', id);
      return next(new AppError('Report not found', 404));
    }

    console.log('✅ Report found:', {
      reportId: report._id,
      reportedUser: report.reported.fullName,
      reportedEmail: report.reported.email,
    });

    // Count total reports for this user
    const totalReports = await Report.countDocuments({
      reported: report.reported._id,
      status: { $in: ['pending', 'reviewed'] },
    });

    // Update report
    report.status = action === 'dismissed' ? 'dismissed' : 'resolved';
    // NOTE: actionTaken enum is [none, warning, suspended, banned]. "dismissed" is
    // a status, not an action — recording it in actionTaken throws a Mongoose
    // validation error. Map dismiss to "none".
    report.actionTaken = action === 'dismissed' ? 'none' : action;
    report.adminNotes = adminNotes;
    report.reviewedBy = adminId;
    report.reviewedAt = new Date();

    if (action === 'warning') {
      report.warningsSent = totalReports;
    }

    await report.save();

    // Take action on user account
    const reportedUser = await User.findById(report.reported._id);

    // Fetch full report history for dynamic email
    const allReportsAgainstUser = await Report.find({ reported: report.reported._id })
      .populate('reporter', 'fullName')
      .sort({ createdAt: -1 });

    const totalBlocks = allReportsAgainstUser.filter(r => r.isBlocked).length;
    const reportHistory = allReportsAgainstUser.map(r => ({
      reason: r.reason,
      date: r.createdAt,
      reporterName: r.reporter?.fullName || 'Anonymous',
      isBlocked: r.isBlocked,
    }));

    if (action === 'suspended') {
      reportedUser.status = 'suspended';
      await reportedUser.save();
      console.log('✅ User suspended:', reportedUser.fullName);

      // Send suspension email
      console.log('📧 Attempting to send suspension email...');
      try {
        const emailResult = await sendWarningEmail({
          userName: reportedUser.fullName,
          userEmail: reportedUser.email,
          warningNumber: 'suspended',
          reason: report.reason,
          adminNotes,
          totalReports,
          totalBlocks,
          reportHistory,
        });
        console.log('✅ Suspension email sent:', emailResult);
      } catch (emailError) {
        console.error('❌ Failed to send suspension email:', emailError);
        console.error('❌ Email error stack:', emailError.stack);
      }
    } else if (action === 'warning') {
      // Send warning email
      console.log('📧 Attempting to send warning email...');
      try {
        const emailResult = await sendWarningEmail({
          userName: reportedUser.fullName,
          userEmail: reportedUser.email,
          warningNumber: totalReports,
          reason: report.reason,
          adminNotes,
          totalReports,
          totalBlocks,
          reportHistory,
        });
        console.log('✅ Warning email sent:', emailResult);
      } catch (emailError) {
        console.error('❌ Failed to send warning email:', emailError);
        console.error('❌ Email error stack:', emailError.stack);
      }
    }

    // Send notification to reported user
    await createNotification({
      userId: report.reported._id,
      userType: 'user',
      title: action === 'suspended' ? 'Account Suspended' : 'Warning Received',
      message: action === 'suspended' 
        ? 'Your account has been suspended due to multiple reports'
        : `You have received a warning (${totalReports}/3)`,
      type: 'system',
      data: {
        action,
        reportId: report._id,
        warningNumber: totalReports,
      },
    });

    res.status(200).json({
      success: true,
      message: `Action taken successfully: ${action}`,
      data: report,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get my blocked users
// @route   GET /api/reports/blocked
// @access  Private
const getBlockedUsers = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id).select('blockedUsers');
    // Names for both registered users and guests
    const { Guest } = require('../models');
    const list = user?.blockedUsers || [];
    const ids = list.map(b => String(b.userId));
    const [users, guests] = await Promise.all([
      User.find({ _id: { $in: ids } }).select('fullName profilePhoto').lean(),
      Guest.find({ _id: { $in: ids } }).select('name').lean(),
    ]);
    const byId = {};
    users.forEach(u => { byId[String(u._id)] = { _id: u._id, fullName: u.fullName, profilePhoto: u.profilePhoto || null }; });
    guests.forEach(g => { if (!byId[String(g._id)]) byId[String(g._id)] = { _id: g._id, fullName: g.name || 'Guest', profilePhoto: null, isGuest: true }; });
    res.status(200).json({
      success: true,
      data: list.map(b => {
        const obj = b.toObject ? b.toObject() : b;
        return { ...obj, userId: byId[String(obj.userId)] || { _id: obj.userId, fullName: 'Deleted account', profilePhoto: null } };
      }),
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Unblock user
// @route   DELETE /api/reports/blocked/:userId
// @access  Private
const unblockUser = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const user = await User.findById(req.user._id);

    user.blockedUsers = user.blockedUsers.filter(
      (blocked) => blocked.userId.toString() !== userId
    );

    await user.save();

    res.status(200).json({
      success: true,
      message: 'User unblocked successfully',
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  submitReport,
  getAllReports,
  getUserReports,
  takeActionOnReport,
  getBlockedUsers,
  unblockUser,
};
