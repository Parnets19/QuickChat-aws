const express = require('express');
const {
  getNotifications,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  deleteManyNotifications,
  getUnreadCount,
} = require('../controllers/notification.controller');
const {
  testSendNotification,
  checkFCMTokens,
  checkFirebaseStatus
} = require('../controllers/notification.test.controller');
const { protect } = require('../middlewares/auth');

const router = express.Router();

router.use(protect);

// Test endpoints
router.get('/test-firebase', checkFirebaseStatus);
router.post('/test-send', testSendNotification);
router.get('/check-fcm-tokens/:userId', checkFCMTokens);

// Regular notification endpoints
router.get('/', getNotifications);
router.get('/unread-count', getUnreadCount);
router.put('/:id/read', markAsRead);
router.put('/read-all', markAllAsRead);
router.delete('/', deleteManyNotifications); // bulk: ?scope=old|read|all
router.delete('/:id', deleteNotification);

module.exports = router;

