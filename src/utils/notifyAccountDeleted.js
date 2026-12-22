// Tells a person their account was deleted, on every channel we still have:
//  • a push notification to their phone(s) — send BEFORE their push tokens are wiped
//  • a live 'account:deleted' event to any open web/app session, which signs them out
// Never throws: a failed notice must not block the deletion itself.
const notifyAccountDeleted = async ({ id, fcmTokens = [], message, io }) => {
  const title = 'Account deleted';
  const body = message || 'Your QuickChat account has been deleted by admin. Contact support if you think this is a mistake.';
  try {
    const tokens = (fcmTokens || []).filter((t) => typeof t === 'string' && t.length > 10);
    if (tokens.length) {
      const { sendMulticastNotification } = require('./firebase');
      await sendMulticastNotification({
        token: tokens,
        title,
        body,
        data: { action: 'account_deleted', type: 'account_deleted' },
      });
    }
  } catch (err) {
    console.error('Account-deleted push failed:', err.message);
  }
  try {
    if (io) io.to(`user:${id}`).emit('account:deleted', { title, message: body });
  } catch (err) {
    console.error('Account-deleted socket event failed:', err.message);
  }
};

module.exports = { notifyAccountDeleted };
