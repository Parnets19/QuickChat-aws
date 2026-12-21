/**
 * Shared helper for the admin "Profile Edits" audit trail.
 *
 * recordProfileEdit() compares a user document before/after a change and stores
 * one ProfileEditLog entry with per-field diffs:
 *   { field, label, kind, oldValue, newValue, added?, removed? }
 *
 * Rules: never throws (logging must not break a save), writes nothing when
 * nothing changed, masks bank/UPI values, never records secrets.
 */
const ProfileEditLog = require('../models/ProfileEditLog.model');

// Never logged, whatever the caller asks for.
const FORBIDDEN = /password|token|otp|secret|pin$/i;

// Legacy mirror fields of rates (kept in sync by the server, so they would only add noise).
const SKIP_PATHS = new Set([
  'rates.audio', 'rates.video', 'rates.chargeType',
  'rates.perMinute.audio', 'rates.perMinute.video',
  'rates.perHour.audio', 'rates.perHour.video',
  'upiDetails.updatedAt',
]);

const LABELS = {
  fullName: 'Name',
  email: 'Email',
  dateOfBirth: 'Date of birth',
  gender: 'Gender',
  address: 'Address',
  profession: 'Profession',
  education: 'Education',
  hobbies: 'Hobbies',
  skills: 'Skills',
  languagesKnown: 'Languages',
  bio: 'Bio',
  portfolioLinks: 'Portfolio links',
  professionCategory: 'Professional category',
  professionCategoryOther: 'Professional category (other)',
  profilePhoto: 'Profile photo',
  portfolioMedia: 'Portfolio media',
  professionVideo: 'Profession videos',
  professionalCertificates: 'Professional certificates',
  serviceCategories: 'Service categories',
  availability: 'Availability',
  'place.village': 'Village',
  'place.town': 'Town',
  'place.city': 'City',
  'place.state': 'State',
  'place.country': 'Country',
  'place.coordinates.lat': 'Latitude',
  'place.coordinates.lng': 'Longitude',
  'consultationModes.chat': 'Chat mode enabled',
  'consultationModes.audio': 'Audio mode enabled',
  'consultationModes.video': 'Video mode enabled',
  'consultationModes.live': 'Live mode enabled',
  'rates.chat': 'Chat rate',
  'rates.live': 'Live rate',
  'rates.defaultChargeType': 'Default charge type',
  'rates.perMinute.audioVideo': 'Rate per minute (audio/video)',
  'rates.perHour.audioVideo': 'Rate per hour (audio/video)',
  'bankDetails.accountNumber': 'Bank account number',
  'bankDetails.ifscCode': 'Bank IFSC',
  'bankDetails.accountHolderName': 'Bank account holder',
  'bankDetails.bankName': 'Bank name',
  'upiDetails.name': 'UPI name',
  'upiDetails.upiId': 'UPI ID',
  caption: 'Caption',
  tags: 'Tags',
  reelCategory: 'Reel category',
  videoUrl: 'Reel video',
  thumbnailUrl: 'Reel thumbnail',
};

const MEDIA_ARRAYS = new Set(['portfolioMedia', 'professionVideo', 'professionalCertificates']);
const IMAGE_FIELDS = new Set(['profilePhoto', 'thumbnailUrl']);
const VIDEO_FIELDS = new Set(['videoUrl']);

const humanize = (path) => {
  const last = String(path).split('.').pop().replace(/([A-Z])/g, ' $1').trim();
  return last.charAt(0).toUpperCase() + last.slice(1).toLowerCase();
};
const labelFor = (path) => LABELS[path] || humanize(path);

const isObjectId = (v) => v && typeof v === 'object' && (v._bsontype === 'ObjectId' || v._bsontype === 'ObjectID');
const isPlainObject = (v) =>
  v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !isObjectId(v);

const toPlain = (doc) => {
  if (!doc) return {};
  if (typeof doc.toObject === 'function') return doc.toObject({ depopulate: true });
  return doc;
};

// ── masking ────────────────────────────────────────────────────────────────
const maskLast4 = (v) => {
  const s = String(v);
  return s.length <= 4 ? '••••' : `${'•'.repeat(Math.min(s.length - 4, 8))}${s.slice(-4)}`;
};
const maskUpi = (v) => {
  const s = String(v);
  const at = s.indexOf('@');
  if (at < 0) return maskLast4(s);
  return `${s.slice(0, Math.min(2, at))}•••${s.slice(at)}`;
};
const maskFor = (path, v) => {
  if (v === null || v === undefined) return v;
  if (path === 'bankDetails.accountNumber') return maskLast4(v);
  if (path === 'upiDetails.upiId') return maskUpi(v);
  return v;
};

// ── normalising ────────────────────────────────────────────────────────────
const dateOnly = (d) => {
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? String(d) : t.toISOString().split('T')[0];
};

const formatAvailability = (item) => {
  const slots = (item?.slots || []).map((s) => `${s.start}-${s.end}`).join(', ');
  return `${item?.day || ''}${slots ? ` ${slots}` : ''}`.trim();
};

const arrayItem = (field, item) => {
  if (item === null || item === undefined) return '';
  if (isObjectId(item)) return String(item);
  if (field === 'availability') return formatAvailability(item);
  if (MEDIA_ARRAYS.has(field) && typeof item === 'object') {
    const tag = item.type && item.type !== 'video' ? `${item.type}: ` : '';
    return `${tag}${item.url || ''}`.trim();
  }
  if (typeof item === 'object') {
    if (item.name && !item.url) return String(item.name);
    if (item.url) return String(item.url);
    try { return JSON.stringify(item); } catch (_) { return ''; }
  }
  return String(item);
};

const normalize = (path, v) => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return dateOnly(v);
  if (isObjectId(v)) return String(v);
  if (typeof v === 'string') {
    return /^\d{4}-\d{2}-\d{2}T/.test(v) && path === 'dateOfBirth' ? dateOnly(v) : v;
  }
  if (Array.isArray(v)) return v.map((i) => arrayItem(path, i)).filter((s) => s !== '');
  return v;
};

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isEmpty = (v) => v === null || (Array.isArray(v) && v.length === 0);

const kindFor = (path, value) => {
  if (Array.isArray(value)) return MEDIA_ARRAYS.has(path) ? 'media' : 'list';
  if (IMAGE_FIELDS.has(path)) return 'image';
  if (VIDEO_FIELDS.has(path)) return 'video';
  return 'text';
};

// Flatten nested plain objects into dotted leaf paths.
const flatten = (obj, prefix, out) => {
  Object.keys(obj || {}).forEach((key) => {
    const path = prefix ? `${prefix}.${key}` : key;
    const v = obj[key];
    if (isPlainObject(v)) flatten(v, path, out);
    else out[path] = v;
  });
  return out;
};

const leafMap = (data, field) => {
  const v = data ? data[field] : undefined;
  if (isPlainObject(v)) return flatten(v, field, {});
  return { [field]: v };
};

/**
 * Compare `before` and `after` for the given top-level fields.
 * Returns an array of change objects (empty when nothing changed).
 */
const computeChanges = (beforeDoc, afterDoc, fields) => {
  const before = toPlain(beforeDoc);
  const after = toPlain(afterDoc);
  const changes = [];
  (fields || []).forEach((field) => {
    if (FORBIDDEN.test(field)) return;
    const b = leafMap(before, field);
    const a = leafMap(after, field);
    const paths = [...new Set([...Object.keys(b), ...Object.keys(a)])];
    paths.forEach((path) => {
      if (SKIP_PATHS.has(path) || FORBIDDEN.test(path)) return;
      const oldN = normalize(field, b[path]);
      const newN = normalize(field, a[path]);
      if (sameValue(oldN, newN)) return;
      if (isEmpty(oldN) && isEmpty(newN)) return;
      const change = {
        field: path,
        label: labelFor(path),
        kind: kindFor(path, Array.isArray(newN) ? newN : oldN),
        oldValue: Array.isArray(oldN) ? oldN : maskFor(path, oldN),
        newValue: Array.isArray(newN) ? newN : maskFor(path, newN),
      };
      if (Array.isArray(oldN) || Array.isArray(newN)) {
        const o = Array.isArray(oldN) ? oldN : [];
        const n = Array.isArray(newN) ? newN : [];
        change.oldValue = o;
        change.newValue = n;
        change.added = n.filter((x) => !o.includes(x));
        change.removed = o.filter((x) => !n.includes(x));
        if (!change.added.length && !change.removed.length) return; // reorder only
      }
      changes.push(change);
    });
  });
  return changes;
};

const detectSource = (req) => {
  const h = (req && req.headers) || {};
  const explicit = String(h['x-client-platform'] || h['x-platform'] || '').toLowerCase();
  if (explicit) return /web/.test(explicit) ? 'web' : 'app';
  const ua = String(h['user-agent'] || '');
  if (/okhttp|dart|cfnetwork|expo|reactnative/i.test(ua)) return 'app';
  return ua ? 'web' : 'unknown';
};

/**
 * @param {object} opts
 * @param {object} opts.req        express request (ip, user agent, source)
 * @param {object} opts.user       user doc AFTER the change (for name/mobile/id)
 * @param {object} [opts.before]   user doc/plain object BEFORE the change
 * @param {object} [opts.after]    defaults to opts.user
 * @param {string[]} [opts.fields] top-level fields to compare
 * @param {Array}  [opts.changes]  precomputed changes (used instead of before/after)
 * @param {string} [opts.entity]   'profile' | 'reel'
 * @param {string} [opts.action]   'update' | 'create' | 'delete'
 * @param {object} [opts.reel]     { id, thumbnailUrl, videoUrl, caption }
 * @returns {Promise<object|null>} never rejects
 */
const recordProfileEdit = async (opts = {}) => {
  try {
    const { req, user, before, after, fields, entity = 'profile', action = 'update', reel } = opts;
    if (!user || !user._id) return null;
    const changes = opts.changes || computeChanges(before, after || user, fields);
    if (!changes.length) return null;
    return await ProfileEditLog.create({
      user: user._id,
      userName: user.fullName,
      userMobile: user.mobile,
      userCode: user.userCode,
      entity,
      action,
      reel: reel || undefined,
      source: detectSource(req),
      changes,
      ip: (req && (req.ip || (req.headers && req.headers['x-forwarded-for']))) || '',
      userAgent: (req && req.headers && req.headers['user-agent']) || '',
    });
  } catch (err) {
    console.error('ProfileEditLog error:', err.message);
    return null;
  }
};

const reelSnapshot = (reel) => {
  const r = toPlain(reel);
  return {
    id: r._id,
    thumbnailUrl: r.thumbnailUrl || r.imageUrl || undefined,
    videoUrl: r.videoUrl || undefined,
    caption: r.caption || undefined,
  };
};

// Changes for a reel that was just created (old = empty) or deleted (new = empty).
const reelLifecycleChanges = (reel, action) => {
  const r = toPlain(reel);
  const empty = {};
  const full = {
    caption: r.caption,
    tags: r.tags,
    reelCategory: r.reelCategory,
    videoUrl: r.videoUrl,
    thumbnailUrl: r.thumbnailUrl,
  };
  const fields = Object.keys(full);
  return action === 'delete' ? computeChanges(full, empty, fields) : computeChanges(empty, full, fields);
};

const escapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Build the Mongo filter for the admin list/export from query params:
 * userId, search (name / userCode / mobile / field label), field, entity,
 * action, startDate, endDate.
 */
const buildProfileEditFilter = async (query = {}) => {
  const { userId, search, field, entity, action, startDate, endDate } = query;
  const filter = {};
  if (userId && /^[a-f\d]{24}$/i.test(String(userId))) filter.user = userId;
  if (entity === 'reel') filter.entity = 'reel';
  else if (entity === 'profile') filter.entity = { $ne: 'reel' };
  if (['create', 'update', 'delete'].includes(action)) {
    filter.action = action === 'update' ? { $nin: ['create', 'delete'] } : action;
  }
  if (field) filter['changes.field'] = { $regex: `^${escapeRegex(field)}`, $options: 'i' };
  if (startDate || endDate) {
    const range = {};
    if (startDate) range.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(endDate))) end.setUTCHours(23, 59, 59, 999);
      range.$lte = end;
    }
    filter.createdAt = range;
  }
  const term = String(search || '').trim();
  if (term) {
    const rx = { $regex: escapeRegex(term), $options: 'i' };
    const User = require('../models/User.model');
    // Match on the live user too, so renamed users and logs written before userCode existed are found.
    const ids = await User.find({ $or: [{ fullName: rx }, { userCode: rx }, { mobile: rx }] })
      .select('_id').limit(500).lean().catch(() => []);
    filter.$or = [
      { user: { $in: ids.map((u) => u._id) } },
      { userName: rx },
      { userCode: rx },
      { userMobile: rx },
      { 'changes.field': rx },
      { 'changes.label': rx },
    ];
  }
  return filter;
};

module.exports = {
  buildProfileEditFilter,
  recordProfileEdit,
  computeChanges,
  reelSnapshot,
  reelLifecycleChanges,
  detectSource,
};
