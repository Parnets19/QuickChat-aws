// Referral reward: credited to the referrer only when the referred person's
// KYC is approved by an admin (not at registration).
//
// Registration sets `referralRewardPending: true` on the new user. The credit
// claims that flag atomically, so the reward is paid at most once — even if
// KYC is approved again later, or two approvals race.
const { User, Transaction } = require('../models');
const { createNotification } = require('./notifications');

const rewardAmount = () => Number(process.env.REFERRAL_BONUS_AMOUNT) || 50;

/**
 * Credit the referrer of `referredUserId` if a reward is still pending.
 * Returns the amount credited, or 0 when there was nothing to pay.
 */
const creditReferralRewardOnKyc = async (referredUserId, io = null) => {
  // Claim the pending reward (only one caller can win this)
  const referred = await User.findOneAndUpdate(
    { _id: referredUserId, referralRewardPending: true, referredBy: { $ne: null } },
    { $set: { referralRewardPending: false, referralRewardCreditedAt: new Date() } },
    { new: true }
  ).select('fullName referredBy');
  if (!referred) return 0;

  const amount = rewardAmount();
  try {
    const before = await User.findById(referred.referredBy).select('wallet fullName');
    if (!before) return 0; // referrer account no longer exists
    // Into the wallet AND promoBalance: spent first on calls, never withdrawable,
    // not counted as earnings.
    const after = await User.findByIdAndUpdate(
      referred.referredBy,
      { $inc: { wallet: amount, promoBalance: amount, referralCount: 1, referralEarnings: amount } },
      { new: true }
    ).select('wallet promoBalance');

    const name = referred.fullName || 'Your friend';
    await Transaction.create({
      user: referred.referredBy,
      userType: 'User',
      type: 'bonus',
      category: 'bonus',
      amount,
      balance: after.wallet,
      description: `Referral credit — ${name}'s profile was verified (usable for calls, not withdrawable)`,
      status: 'completed',
      paymentMethod: 'wallet',
      metadata: {
        referredUserId: referred._id,
        referredUserName: name,
        previousBalance: before.wallet || 0,
        newBalance: after.wallet,
        referralCredit: true,
        withdrawable: false,
        trigger: 'kyc_approved',
      },
    });

    createNotification({
      userId: referred.referredBy,
      title: `🎉 ₹${amount} referral credit added`,
      message: `${name}'s profile was verified. Use the credit for calls — referral credit can't be withdrawn.`,
      type: 'wallet',
      data: {
        action: 'referral_credit',
        amount: String(amount),
        referredUserName: name,
        walletBalance: String(after.wallet),
        referralCredit: String(after.promoBalance),
      },
      sendPush: true,
      io,
    }).catch(err => console.error('Referral notification error:', err.message));

    if (io) {
      io.to(`user:${referred.referredBy}`).emit('referral:credited', {
        amount,
        referredUserName: name,
        walletBalance: after.wallet,
        referralCredit: after.promoBalance,
        withdrawable: Math.max(0, after.wallet - after.promoBalance),
      });
    }
    console.log(`💰 Referral credit ₹${amount} → ${before.fullName} (${referred.referredBy}) for ${name} (KYC approved)`);
    return amount;
  } catch (err) {
    // Put the claim back so a later approval can retry
    await User.updateOne({ _id: referred._id }, { $set: { referralRewardPending: true }, $unset: { referralRewardCreditedAt: 1 } }).catch(() => {});
    console.error('⚠️ Referral credit failed:', err.message);
    return 0;
  }
};

module.exports = { creditReferralRewardOnKyc };
