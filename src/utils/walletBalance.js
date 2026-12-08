// Wallet split: referral credit (promoBalance) can be spent but never withdrawn.
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// { total, referralCredit, withdrawableBase } for a User or Guest document
const walletSplit = (account) => {
  const total = round2(account?.wallet || 0);
  const referralCredit = round2(Math.min(Math.max(0, account?.promoBalance || 0), Math.max(0, total)));
  return { total, referralCredit, withdrawableBase: round2(Math.max(0, total - referralCredit)) };
};

module.exports = { walletSplit };
