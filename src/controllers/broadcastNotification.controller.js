const User = require('../models/User.model');
const Guest = require('../models/Guest.model');
const { sendMulticastNotification, firebaseInitialized } = require('../utils/firebase');
const mongoose = require('mongoose');
const Notification = require('../models/Notification.model');
const { PROFESSION_CATEGORIES, LEGACY_PROFESSION_CATEGORIES } = require('../utils/professionCategories');

const VALID_AUDIENCES = ['all', 'category', 'individual'];
const VALID_TARGETS = ['all', 'providers', 'users', 'guests'];
const MAX_TITLE = 100;
const MAX_BODY = 500;
const MAX_INDIVIDUALS = 200;
const FCM_BATCH = 500;
const BASE_USER_FILTER = { status: { $nin: ['deleted', 'suspended'] } };
const HAS_TOKENS = { fcmTokens: { $exists: true, $not: { $size: 0 } } };

const toList = (v) => {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) return v.split(',').map(x => x.trim()).filter(Boolean);
  return [];
};

/**
 * Validate audience params (from body or query) and build the User filter.
 * Returns { error } or { audience, target, userFilter, includeGuests }.
 */
const resolveAudience = (src = {}) => {
  const audience = src.audience || 'all';
  if (!VALID_AUDIENCES.includes(audience)) return { error: 'Invalid audience' };
  const target = src.target || 'all';
  if (!VALID_TARGETS.includes(target)) return { error: 'Invalid target' };

  if (audience === 'category') {
    const categories = [...new Set(toList(src.categories).map(String))];
    if (categories.length === 0) return { error: 'Select at least one category' };
    const allowed = new Set([...PROFESSION_CATEGORIES, ...LEGACY_PROFESSION_CATEGORIES]);
    if (categories.some(c => !allowed.has(c))) return { error: 'Invalid category selected' };
    return { audience, target, includeGuests: false, userFilter: { ...BASE_USER_FILTER, professionCategory: { $in: categories } } };
  }
  if (audience === 'individual') {
    const ids = [...new Set(toList(src.userIds).map(String))];
    if (ids.length === 0) return { error: 'Select at least one user' };
    if (ids.length > MAX_INDIVIDUALS) return { error: `You can select at most ${MAX_INDIVIDUALS} users` };
    if (ids.some(i => !mongoose.Types.ObjectId.isValid(i))) return { error: 'Invalid user id' };
    return { audience, target, includeGuests: false, userFilter: { _id: { $in: ids }, status: { $ne: 'deleted' } } };
  }
  // audience === 'all' (legacy `target` options still supported)
  const userFilter = { ...BASE_USER_FILTER };
  if (target === 'providers') userFilter.isServiceProvider = true;
  if (target === 'users') userFilter.isServiceProvider = false;
  return {
    audience, target,
    includeGuests: target === 'all' || target === 'guests',
    skipUsers: target === 'guests',
    userFilter,
  };
};

/**
 * GET /admin/users/lookup?q=  — search users by name / userCode / email / mobile
 */
const lookupUsers = async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 60);
    if (q.length < 2) return res.status(200).json({ success: true, data: [] });
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const users = await User.find({
      status: { $ne: 'deleted' },
      $or: [{ fullName: rx }, { userCode: rx }, { email: rx }, { mobile: rx }],
    })
      .select('_id fullName userCode profilePhoto professionCategory')
      .limit(10)
      .lean();
    res.status(200).json({ success: true, data: users });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /admin/broadcast-notification
 * Send a push notification to all users / providers / guests
 */
const sendBroadcastNotification = async (req, res, next) => {
  try {
    const {
      title: rawTitle,
      body: rawBody,
      imageUrl,   // optional
      data = {},  // extra data payload
    } = req.body;
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    const body = typeof rawBody === 'string' ? rawBody.trim() : '';

    if (!title || !body) {
      return res.status(400).json({ success: false, message: 'Title and body are required' });
    }
    if (title.length > MAX_TITLE || body.length > MAX_BODY) {
      return res.status(400).json({ success: false, message: `Title max ${MAX_TITLE} and message max ${MAX_BODY} characters` });
    }
    if (imageUrl && !/^https?:\/\//i.test(String(imageUrl))) {
      return res.status(400).json({ success: false, message: 'Image URL must start with http(s)://' });
    }
    const aud = resolveAudience(req.body);
    if (aud.error) return res.status(400).json({ success: false, message: aud.error });
    const { audience, target } = aud;

    if (!firebaseInitialized) {
      return res.status(503).json({ success: false, message: 'Firebase is not initialized on this server' });
    }

    // ── Resolve recipients ────────────────────────────────────────────────────
    let users = [];
    if (!aud.skipUsers) {
      users = await User.find(aud.userFilter).select('_id fcmTokens').lean();
    }
    const userTokens = [];
    users.forEach(u => {
      if (Array.isArray(u.fcmTokens)) userTokens.push(...u.fcmTokens);
    });
    let guestTokens = [];
    if (aud.includeGuests) {
      const guests = await Guest.find(HAS_TOKENS).select('fcmTokens').lean();
      guests.forEach(g => {
        if (Array.isArray(g.fcmTokens)) guestTokens.push(...g.fcmTokens);
      });
    }

    // ── In-app notifications (bulk insert, registered users only) ────────────
    let notified = 0;
    if (users.length > 0) {
      const extra = imageUrl ? { imageUrl: String(imageUrl) } : {};
      const IN_APP_CHUNK = 1000;
      for (let i = 0; i < users.length; i += IN_APP_CHUNK) {
        const docs = users.slice(i, i + IN_APP_CHUNK).map(u => ({
          user: u._id,
          title,
          message: body,
          type: 'system',
          data: { action: 'broadcast_saved', audience, ...extra },
          isRead: false,
        }));
        try {
          const inserted = await Notification.insertMany(docs, { ordered: false });
          notified += inserted.length;
          if (req.io && users.length <= 500) {
            inserted.forEach(n => req.io.to(`user:${n.user}`).emit('notification:new', {
              _id: n._id, title, message: body, type: 'system', data: n.data, isRead: false, createdAt: n.createdAt,
            }));
          }
        } catch (e) {
          // insertMany with ordered:false reports partial success
          notified += e?.insertedDocs?.length || 0;
          console.error('Broadcast in-app insert error:', e.message);
        }
      }
    }

    // Deduplicate and filter valid tokens. Registered users get 'broadcast_saved' (the app
    // must not also save a local copy, since the DB notification already exists);
    // guests keep the legacy 'broadcast' action (saved locally by the app).
    const isValid = t => t && typeof t === 'string' && t.length > 10;
    const userTokenSet = [...new Set(userTokens)].filter(isValid);
    const guestTokenSet = [...new Set(guestTokens)].filter(t => isValid(t) && !userTokenSet.includes(t));
    const allTokens = [...userTokenSet, ...guestTokenSet];

    if (allTokens.length === 0) {
      return res.status(200).json({
        success: true,
        message: notified > 0
          ? `In-app notification saved for ${notified} user(s); no active devices for push`
          : 'No recipients found for the selected audience',
        stats: { totalTokens: 0, successCount: 0, failureCount: 0, batches: 0, notified, pushSent: 0, pushFailed: 0 },
      });
    }

    const batches = [];
    for (let i = 0; i < userTokenSet.length; i += FCM_BATCH) {
      batches.push({ tokens: userTokenSet.slice(i, i + FCM_BATCH), action: 'broadcast_saved' });
    }
    for (let i = 0; i < guestTokenSet.length; i += FCM_BATCH) {
      batches.push({ tokens: guestTokenSet.slice(i, i + FCM_BATCH), action: 'broadcast' });
    }

    // ── Send in batches of 500 (FCM multicast limit) ──────────────────────────
    let totalSuccess = 0;
    let totalFailure = 0;
    for (const batchInfo of batches) {
      const batch = batchInfo.tokens;
      const notificationPayload = {
        title,
        body,
        token: batch,
        data: {
          ...(data && typeof data === 'object' && !Array.isArray(data) ? data : {}),
          action: batchInfo.action,
          target,
          audience,
          ...(imageUrl ? { imageUrl: String(imageUrl) } : {}),
        },
      };
      if (imageUrl) notificationPayload.imageUrl = String(imageUrl);
      try {
        const result = await sendMulticastNotification(notificationPayload);
        if (result.success) {
          totalSuccess += result.successCount || 0;
          totalFailure += result.failureCount || 0;
        } else {
          totalFailure += batch.length;
        }
      } catch (e) {
        console.error('Broadcast batch error:', e.message);
        totalFailure += batch.length;
      }
    }

    console.log(`📢 Broadcast sent — target: ${target}, tokens: ${allTokens.length}, success: ${totalSuccess}, failed: ${totalFailure}`);

    res.status(200).json({
      success: true,
      message: `Broadcast notification sent successfully`,
      stats: {
        totalTokens: allTokens.length,
        successCount: totalSuccess,
        failureCount: totalFailure,
        batches: batches.length,
        notified,
        pushSent: totalSuccess,
        pushFailed: totalFailure,
      },
    });
  } catch (error) {
    console.error('❌ Broadcast notification error:', error);
    next(error);
  }
};

/**
 * GET /admin/broadcast-notification/stats
 * Returns audience size counts so admin can preview before sending
 */
const getBroadcastStats = async (req, res, next) => {
  try {
    // Audience preview (category / individual / legacy target)
    if (req.query.audience) {
      const aud = resolveAudience(req.query);
      if (aud.error) return res.status(400).json({ success: false, message: aud.error });
      const [recipients, devices, guestDevices] = await Promise.all([
        aud.skipUsers ? 0 : User.countDocuments(aud.userFilter),
        aud.skipUsers ? 0 : User.countDocuments({ ...aud.userFilter, ...HAS_TOKENS }),
        aud.includeGuests ? Guest.countDocuments(HAS_TOKENS) : 0,
      ]);
      return res.status(200).json({
        success: true,
        data: { recipients: recipients + guestDevices, users: recipients, withPushDevices: devices + guestDevices },
      });
    }
    const activeFilter = { status: { $nin: ['deleted', 'suspended'] }, fcmTokens: { $exists: true, $not: { $size: 0 } } };

    const [allUsers, providers, regularUsers, guests] = await Promise.all([
      User.countDocuments(activeFilter),
      User.countDocuments({ ...activeFilter, isServiceProvider: true }),
      User.countDocuments({ ...activeFilter, isServiceProvider: false }),
      Guest.countDocuments({ fcmTokens: { $exists: true, $not: { $size: 0 } } }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        all: allUsers + guests,
        providers,
        users: regularUsers,
        guests,
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = { sendBroadcastNotification, getBroadcastStats, lookupUsers };
