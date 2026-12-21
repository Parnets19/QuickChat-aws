/**
 * Assigns a userCode (QC0001, QC0002, ...) to every user that lacks one,
 * in createdAt order. Idempotent: users that already have a code are skipped,
 * and the counter is first raised to the highest existing numeric code.
 *
 * Usage (from QuickChat-aws/, uses MONGODB_URI from .env):
 *   node scripts/backfill-user-codes.js --dry-run   # report only, writes nothing
 *   node scripts/backfill-user-codes.js             # assign codes
 */
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../src/models/User.model');
const Counter = require('../src/models/Counter.model');
const { nextUserCode, USER_CODE_START, USER_CODE_PREFIX } = require('../src/utils/userCode');

const dryRun = process.argv.includes('--dry-run');

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`Connected${dryRun ? ' (dry run)' : ''}`);
  try {
    const missingFilter = { $or: [{ userCode: { $exists: false } }, { userCode: null }, { userCode: '' }] };
    const missing = await User.countDocuments(missingFilter);
    console.log(`Users missing userCode: ${missing}`);
    if (dryRun || missing === 0) return;

    // Make sure the counter is not behind any code already issued.
    const [top] = await User.aggregate([
      { $match: { userCode: new RegExp(`^${USER_CODE_PREFIX}\\d+$`) } },
      { $project: { n: { $toInt: { $substrCP: ['$userCode', USER_CODE_PREFIX.length, 20] } } } },
      { $group: { _id: null, max: { $max: '$n' } } },
    ]);
    const floor = Math.max(top ? top.max : 0, USER_CODE_START - 1);
    await Counter.updateOne({ _id: 'userCode' }, [{ $set: { seq: { $max: [{ $ifNull: ['$seq', 0] }, floor] } } }], { upsert: true });

    const cursor = User.find(missingFilter).sort({ createdAt: 1, _id: 1 }).select('_id').cursor();
    let done = 0;
    for await (const u of cursor) {
      const userCode = await nextUserCode();
      // Conditional update keeps this safe if a concurrent run/save set one already.
      const r = await User.collection.updateOne(
        { _id: u._id, $or: [{ userCode: { $exists: false } }, { userCode: null }, { userCode: '' }] },
        { $set: { userCode } }
      );
      if (r.modifiedCount) done++;
    }
    console.log(`Assigned ${done} codes`);
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => { console.error(e); process.exit(1); });
