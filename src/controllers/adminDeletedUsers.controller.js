// Admin view of deleted accounts. Data comes from DeletedUserArchive, a copy
// saved before the user was anonymised (see utils/archiveDeletedUser.js).
const mongoose = require('mongoose');
const User = require('../models/User.model');
const DeletedUserArchive = require('../models/DeletedUserArchive.model');
const { escapeRegex } = require('../utils/userSearch');
const { buildDateRange } = require('../utils/csvExport');

const LIST_FIELDS =
  'originalUserId userCode fullName email mobile profilePhoto isServiceProvider deletedAt deletedBy deletedByType reason counts snapshotWasAnonymised accountType';

// @route GET /api/admin/deleted-users?search=&page=&limit=&deletedBy=self|admin&startDate=&endDate=
const getDeletedUsers = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const search = String(req.query.search || '').trim().slice(0, 100);
    const filter = {};
    if (['self', 'admin', 'system'].includes(req.query.deletedBy)) filter.deletedByType = req.query.deletedBy;
    const range = buildDateRange(req.query.startDate, req.query.endDate);
    if (range) filter.deletedAt = range;
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' };
      filter.$or = [{ fullName: rx }, { email: rx }, { mobile: rx }, { userCode: rx }];
    }
    const [rows, total, archivedIds, legacyTotal] = await Promise.all([
      DeletedUserArchive.find(filter).select(LIST_FIELDS).sort({ deletedAt: -1 })
        .skip((page - 1) * limit).limit(limit).lean(),
      DeletedUserArchive.countDocuments(filter),
      DeletedUserArchive.distinct('originalUserId'),
      User.countDocuments({ isDeleted: true }),
    ]);
    res.status(200).json({
      success: true,
      data: rows,
      // Accounts deleted before archiving existed: their data was already wiped
      legacyDeletedWithoutArchive: Math.max(0, legacyTotal - archivedIds.length),
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        totalItems: total,
        itemsPerPage: limit,
      },
    });
  } catch (error) {
    console.error('Admin deleted users error:', error);
    res.status(500).json({ success: false, message: 'Failed to load deleted users' });
  }
};

// @route GET /api/admin/deleted-users/:id   (archive _id or the original user id)
const getDeletedUserById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: 'Invalid id' });
    const archive = await DeletedUserArchive.findOne({ $or: [{ _id: id }, { originalUserId: id }] }).lean();
    if (!archive) return res.status(404).json({ success: false, message: 'No saved data for this deleted user' });
    res.status(200).json({ success: true, data: archive });
  } catch (error) {
    console.error('Admin deleted user detail error:', error);
    res.status(500).json({ success: false, message: 'Failed to load deleted user' });
  }
};

module.exports = { getDeletedUsers, getDeletedUserById };
