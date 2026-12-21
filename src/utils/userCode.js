const Counter = require('../models/Counter.model');

const USER_CODE_PREFIX = 'QC';
const USER_CODE_START = 1;
// At least 4 digits: QC0001, QC0002 … QC9999, then QC10000 and up.
const USER_CODE_DIGITS = 4;

const formatUserCode = (n) => `${USER_CODE_PREFIX}${String(n).padStart(USER_CODE_DIGITS, '0')}`;

// Atomically reserves the next sequential code, e.g. QC0001.
// The counter doc is seeded so the first $inc yields USER_CODE_START.
const nextUserCode = async () => {
  const doc = await Counter.findOneAndUpdate(
    { _id: 'userCode' },
    [{ $set: { seq: { $add: [{ $ifNull: ['$seq', USER_CODE_START - 1] }, 1] } } }],
    { new: true, upsert: true }
  );
  return formatUserCode(doc.seq);
};

module.exports = { nextUserCode, formatUserCode, USER_CODE_PREFIX, USER_CODE_START };
