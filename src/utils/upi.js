// UPI payout details: { name, upiId }. Withdrawals are paid to this UPI ID.
// UPI ID format: handle@bank, e.g. ravi.k@okaxis, 9876543210@ybl
const UPI_ID_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/;

// Returns { value: { name, upiId } } or { error: '...' }
const cleanUpiDetails = (input) => {
  const name = String(input?.name || '').trim().replace(/\s+/g, ' ');
  const upiId = String(input?.upiId || '').trim().toLowerCase();
  if (name.length < 2 || name.length > 100) return { error: 'Please enter the account holder name (as in your UPI app)' };
  if (!UPI_ID_RE.test(upiId)) return { error: 'Please enter a valid UPI ID, e.g. name@okaxis' };
  return { value: { name, upiId } };
};

const hasUpi = (details) => !!(details && details.upiId && UPI_ID_RE.test(details.upiId));

module.exports = { cleanUpiDetails, hasUpi };
