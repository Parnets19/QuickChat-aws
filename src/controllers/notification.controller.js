const { Notification, User } = require('../models');
const mongoose = require('mongoose');
const { AppError } = require('../middlewares/errorHandler');

// @desc    Get user notifications
// @route   GET /api/notifications
// @access  Private
const getNotifications = async (req, res, next) => {
  try {
    const { page = 1, limit = 20, isRead } = req.query;

    const query = {
      user: req.user?._id,
      // Exclude chat message notifications — they belong in Chat tab
      'data.action': { $ne: 'new_message' },
      // Exclude notifications with empty/missing title AND message
      $or: [
        { title: { $exists: true, $ne: '' } },
        { message: { $exists: true, $ne: '' } },
      ],
    };
    if (isRead !== undefined) {
      query.isRead = isRead === 'true';
    }

    const notifications = await Notification.find(query)
      .sort({ createdAt: -1 })
      .skip((parseInt(page) - 1) * parseInt(limit))
      .limit(parseInt(limit));

    const total = await Notification.countDocuments(query);
    const unreadCount = await Notification.countDocuments({
      user: req.user?._id,
      isRead: false,
      'data.action': { $ne: 'new_message' },
      $or: [
        { title: { $exists: true, $ne: '' } },
        { message: { $exists: true, $ne: '' } },
      ],
    });

    // Follow / like / comment / share notifications: attach the person's name and
    // photo so the app can show their picture and open their profile.
    const ACTOR_ACTIONS = ['follow', 'like', 'comment', 'share'];
    const actorIdOf = (n) =>
      n.data && ACTOR_ACTIONS.includes(n.data.action) ? n.data.actorId || n.data.followerId : null;
    const followerIds = [
      ...new Set(
        notifications
          .map(actorIdOf)
          .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
          .map(String)
      ),
    ];
    const followers = followerIds.length
      ? await User.find({ _id: { $in: followerIds } })
          .select('fullName profilePhoto isServiceProvider providerVerificationStatus isProfileHidden status')
          .lean()
      : [];
    const followerMap = new Map(followers.map((u) => [String(u._id), u]));
    const enriched = notifications.map((n) => {
      const obj = n.toObject ? n.toObject() : n;
      const id = actorIdOf(obj);
      const u = id ? followerMap.get(String(id)) : null;
      if (u) {
        obj.actor = {
          _id: u._id,
          fullName: u.fullName,
          profilePhoto: u.profilePhoto || null,
          // same rules as GET /users/profile/:id
          canOpenProfile:
            !u.isProfileHidden &&
            u.status === 'active' &&
            (!u.isServiceProvider || u.providerVerificationStatus === 'verified'),
        };
      }
      return obj;
    });

    res.status(200).json({
      success: true,
      data: enriched,
      unreadCount,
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

// @desc    Mark notification as read
// @route   PUT /api/notifications/:id/read
// @access  Private
const markAsRead = async (req, res, next) => {
  try {
    const notification = await Notification.findById(req.params.id);

    if (!notification) {
      return next(new AppError('Notification not found', 404));
    }

    if (notification.user.toString() !== req.user?._id.toString()) {
      return next(new AppError('Not authorized', 403));
    }

    notification.isRead = true;
    await notification.save();

    res.status(200).json({
      success: true,
      message: 'Notification marked as read',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Mark all notifications as read
// @route   PUT /api/notifications/read-all
// @access  Private
const markAllAsRead = async (req, res, next) => {
  try {
    await Notification.updateMany(
      { user: req.user?._id, isRead: false },
      { isRead: true }
    );

    res.status(200).json({
      success: true,
      message: 'All notifications marked as read',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete notification
// @route   DELETE /api/notifications/:id
// @access  Private
const deleteNotification = async (req, res, next) => {
  try {
    const notification = await Notification.findById(req.params.id);

    if (!notification) {
      return next(new AppError('Notification not found', 404));
    }

    if (notification.user.toString() !== req.user?._id.toString()) {
      return next(new AppError('Not authorized', 403));
    }

    await notification.deleteOne();

    res.status(200).json({
      success: true,
      message: 'Notification deleted',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete many of my notifications
// @route   DELETE /api/notifications?scope=old|read|all&olderThanDays=7
// @access  Private (users and guests)
const deleteManyNotifications = async (req, res, next) => {
  try {
    const scope = ['old', 'read', 'all'].includes(req.query.scope) ? req.query.scope : 'old';
    const days = Math.min(365, Math.max(1, parseInt(req.query.olderThanDays, 10) || 7));
    const filter = { user: req.user?._id };
    if (scope === 'old') filter.createdAt = { $lt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) };
    if (scope === 'read') filter.isRead = true;
    const result = await Notification.deleteMany(filter);
    res.status(200).json({ success: true, deleted: result.deletedCount || 0 });
  } catch (error) {
    next(error);
  }
};

// @desc    Get unread count
// @route   GET /api/notifications/unread-count
// @access  Private
const getUnreadCount = async (req, res, next) => {
  try {
    const count = await Notification.countDocuments({
      user: req.user?._id,
      isRead: false,
      // Exclude chat message notifications — they belong in Chat tab
      'data.action': { $ne: 'new_message' },
    });

    res.status(200).json({
      success: true,
      data: { count },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getNotifications,
  deleteManyNotifications,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  getUnreadCount,
};

