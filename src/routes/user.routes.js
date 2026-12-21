const express = require('express');
const {
  getUserProfile,
  updateProfile,
  uploadProfilePhoto,
  uploadAadhar,
  uploadProfessionalCertificate,
  uploadPortfolio,
  becomeProvider,
  updateProviderSettings,
  toggleProfileVisibility,
  getDashboard,
  updateBankDetails,
  searchProviders,
  getLocations,
  getFilterOptions,
  getUserDocuments,
  updateDocument,
  deleteDocument,
  updateConsultationStatus,
  getVerificationStatus,
  deactivateAccount,
  reactivateAccount,
  requestAccountDeletion,
  changePassword,
  getReferralStats,
} = require('../controllers/user.controller');
const { protect, isServiceProvider } = require('../middlewares/auth');
const { uploadImage, uploadMedia, upload } = require('../middlewares/upload');

const router = express.Router();

// Public routes
router.get('/profile/:id', getUserProfile);
router.get('/search', searchProviders);
router.get('/locations', getLocations);
router.get('/filter-options', getFilterOptions);

// Test route to verify public access
router.get('/test-public', (req, res) => {
  res.json({ success: true, message: 'Public route working' });
});

// File upload routes (public for registration)
router.post('/upload-profile-photo', uploadImage.single('photo'), uploadProfilePhoto);
router.post(
  '/upload-aadhar',
  upload.fields([
    { name: 'front', maxCount: 1 },
    { name: 'back', maxCount: 1 }, // Optional
  ]),
  uploadAadhar
);
// Optional professional certificate (doctors, lawyers, ...) — public during
// registration. Uses `upload` so PDFs/DOC/DOCX pass the filter, not just images.
router.post(
  '/upload-professional-certificate',
  upload.single('certificate'),
  uploadProfessionalCertificate
);
// Public portfolio upload (used during registration — no auth token yet)
router.post('/upload-portfolio-public', uploadMedia.single('photo'), uploadPortfolio);

// Name-only lookup — returns just fullName for a user ID.
// Used by the mobile app to resolve participant names without hitting visibility guards.
router.get('/name/:id', protect, async (req, res) => {
  try {
    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(200).json({ success: true, data: { fullName: null } });
    }
    const { User } = require('../models');
    const user = await User.findById(req.params.id).select('fullName name mobile').lean();
    // Use fullName first, then name, then last-4-digits of mobile as fallback
    const displayName = user?.fullName || user?.name ||
      (user?.mobile ? `User (${user.mobile.slice(-4)})` : null);
    return res.status(200).json({ success: true, data: { fullName: displayName } });
  } catch (_) {
    return res.status(200).json({ success: true, data: { fullName: null } });
  }
});

// Private routes
router.use(protect);

// Authenticated file upload routes
router.post('/profile-photo', uploadImage.single('photo'), uploadProfilePhoto);
router.post('/portfolio', uploadMedia.single('photo'), uploadPortfolio);
router.post(
  '/aadhar-upload',
  upload.fields([
    { name: 'front', maxCount: 1 },
    { name: 'back', maxCount: 1 }, // Optional
  ]),
  uploadAadhar
);
// One-time certificate upload for providers who registered before the field
// existed. Rejected by the controller if one is already on file.
router.post(
  '/professional-certificate',
  upload.single('certificate'),
  uploadProfessionalCertificate
);
router.get('/dashboard', getDashboard);

// Test endpoint to check current user
router.get('/test-auth', (req, res) => {
  res.json({
    success: true,
    user: req.user,
    message: 'Current authenticated user',
    consultationStatus: req.user?.consultationStatus,
    isServiceProvider: req.user?.isServiceProvider
  });
});
router.put('/profile', updateProfile);
router.post('/become-provider', becomeProvider);
router.put('/provider-settings', isServiceProvider, updateProviderSettings);
router.put('/toggle-visibility', toggleProfileVisibility);
router.put('/bank-details', updateBankDetails);
router.get('/bank-details', async (req, res, next) => {
  try {
    const user = await require('../models/User.model').findById(req.user?._id).select('bankDetails');
    res.status(200).json({
      success: true,
      data: { bankDetails: user?.bankDetails || {} },
    });
  } catch (error) {
    next(error);
  }
});

// UPI payout details (withdrawals are paid to this UPI ID)
router.get('/upi-details', async (req, res, next) => {
  try {
    const user = await require('../models/User.model').findById(req.user?._id).select('upiDetails');
    res.status(200).json({ success: true, data: { upiDetails: user?.upiDetails || {} } });
  } catch (error) {
    next(error);
  }
});
router.put('/upi-details', async (req, res, next) => {
  try {
    const { cleanUpiDetails } = require('../utils/upi');
    const { value, error } = cleanUpiDetails(req.body);
    if (error) return res.status(400).json({ success: false, message: error });
    const UserModel = require('../models/User.model');
    const upiBefore = await UserModel.findById(req.user?._id).select('upiDetails').lean().catch(() => null);
    const user = await UserModel.findByIdAndUpdate(
      req.user?._id,
      { $set: { upiDetails: { ...value, updatedAt: new Date() } } },
      { new: true }
    ).select('fullName mobile userCode upiDetails');
    if (user) require('../utils/profileEditLog').recordProfileEdit({ req, user, before: upiBefore || {}, after: user, fields: ['upiDetails'] });
    res.status(200).json({ success: true, message: 'UPI details saved', data: { upiDetails: user?.upiDetails } });
  } catch (error) {
    next(error);
  }
});
// Document management routes
router.get('/documents', getUserDocuments);
router.put('/documents/:documentId', uploadImage.single('file'), updateDocument);
router.delete('/documents/:documentId', deleteDocument);

router.put('/consultation-status', isServiceProvider, updateConsultationStatus);

// Provider verification status
router.get('/verification-status', isServiceProvider, getVerificationStatus);

// Account deactivation / reactivation / deletion
router.post('/deactivate', deactivateAccount);
router.post('/reactivate', reactivateAccount);
router.post('/request-deletion', requestAccountDeletion);
router.post('/change-password', changePassword);

// Referral stats (authenticated)
router.get('/referral-stats', getReferralStats);

module.exports = router;

