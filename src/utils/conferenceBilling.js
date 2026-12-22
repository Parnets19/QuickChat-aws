// Billing for people ADDED to a call (conference participants).
//
// The person who added them (participants[].invitedBy) pays the added
// person's own per-minute rate, from the moment the added person joins the
// call until they leave or the call ends. Same rules as the main call:
//   • whole minutes are charged while the call runs (server charger tick)
//   • on leave / call end the started minute is rounded UP (minimum 1 minute)
//   • the added person is credited the amount minus platform commission
// Minutes are "claimed" atomically before money moves, so two code paths
// (tick + leave, two servers) can never bill the same minute twice.
const mongoose = require('mongoose');
const { User, Guest, Consultation, Transaction } = require('../models');

// Commission comes from admin Monetization Settings (was a fixed 10%)
const { getPlatformCommissionRate } = require('./platformCommission');
const ABSENT_GRACE_MS = 90 * 1000; // left without telling us (app closed / crashed)

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Per-minute rate of a provider for this call type (0 = free / not a provider)
const rateFor = (user, callType) => {
  if (!user?.isServiceProvider) return 0;
  const r = user.rates || {};
  const pm = r.perMinute || {};
  const v = callType === 'video'
    ? (pm.video ?? pm.audioVideo ?? r.video)
    : (pm.audio ?? pm.audioVideo ?? r.audio);
  return Math.max(0, Number(v) || 0);
};

const idVariants = (id) => {
  const s = String(id);
  return mongoose.Types.ObjectId.isValid(s) && s.length === 24 ? [s, new mongoose.Types.ObjectId(s)] : [s];
};

// The added person joined the call: start their billing clock (once)
const markParticipantJoined = async (consultationId, userId) => {
  if (!consultationId || !userId) return false;
  const res = await Consultation.updateOne(
    {
      _id: consultationId,
      status: 'ongoing',
      participants: { $elemMatch: { userId: { $in: idVariants(userId) }, billingStartedAt: null, leftAt: null, legEndedAt: null } },
    },
    { $set: { 'participants.$.billingStartedAt': new Date(), 'participants.$.lastSeenAt': new Date(), 'participants.$.billingStarted': true } }
  );
  return res.modifiedCount > 0;
};

// Charge `minutesTarget` total minutes for one participant (only the part not
// billed yet). Returns { charged, short } — short = payer couldn't afford it.
const billParticipant = async (consultation, participant, minutesTarget, source) => {
  const rate = Number(participant.rate) || 0;
  const already = Number(participant.duration) || 0;
  const owed = Math.floor(minutesTarget) - already;
  if (rate <= 0 || owed <= 0 || !participant.invitedBy) return { charged: 0, short: false };

  const PayerModel = participant.invitedByType === 'Guest' ? Guest : User;
  const payer = await PayerModel.findById(participant.invitedBy);
  if (!payer) return { charged: 0, short: false };

  const affordable = Math.floor((payer.wallet || 0) / rate);
  const minutes = Math.min(owed, affordable);
  const short = minutes < owed;
  if (minutes <= 0) return { charged: 0, short };

  // Claim the minutes first (no double billing)
  const claim = await Consultation.updateOne(
    {
      _id: consultation._id,
      participants: { $elemMatch: { _id: participant._id, duration: already === 0 ? { $in: [0, null] } : already } },
    },
    { $set: { 'participants.$.duration': already + minutes } }
  );
  if (claim.modifiedCount === 0) return { charged: 0, short: false };

  const amount = money(minutes * rate);
  const walletBefore = payer.wallet || 0;
  payer.wallet = Math.max(0, money(walletBefore - amount));
  payer.totalSpent = money((payer.totalSpent || 0) + amount);
  await payer.save();

  const earner = await User.findById(participant.userId);
  const commission = money(amount * (await getPlatformCommissionRate()));
  const net = money(amount - commission);
  if (earner) {
    earner.earnings = money((earner.earnings || 0) + net);
    earner.wallet = money((earner.wallet || 0) + net);
    await earner.save();
  }
  await Consultation.updateOne(
    { _id: consultation._id, 'participants._id': participant._id },
    { $inc: { 'participants.$.totalAmount': amount } }
  );

  const payerName = payer.fullName || payer.name || 'Caller';
  const earnerName = earner?.fullName || participant.name || 'Participant';
  await Transaction.create([
    {
      user: payer._id,
      userType: participant.invitedByType === 'Guest' ? 'Guest' : 'User',
      consultationId: consultation._id,
      type: 'debit',
      category: 'consultation',
      amount,
      balance: payer.wallet,
      description: `Conference call - ${minutes} minute(s) @ ₹${rate}/min with ${earnerName} (added)`,
      status: 'completed',
      paymentMethod: 'wallet',
      metadata: { conference: true, participantId: participant.userId, duration: minutes, rate, previousBalance: walletBefore, newBalance: payer.wallet, source },
    },
    ...(earner ? [{
      user: earner._id,
      userType: 'User',
      consultationId: consultation._id,
      type: 'credit',
      category: 'consultation',
      amount: net,
      balance: earner.wallet,
      description: `Earnings from conference call - ${minutes} minute(s) @ ₹${rate}/min with ${payerName}`,
      status: 'completed',
      paymentMethod: 'wallet',
      metadata: { conference: true, payerId: payer._id, duration: minutes, rate, grossAmount: amount, platformCommission: commission, netAmount: net, source },
    }] : []),
  ]);
  console.log(`💸 CONFERENCE: ₹${amount} (${minutes} min) ${payerName} → ${earnerName} [${source}]`);
  return { charged: amount, short };
};

const isPresent = (io, consultationId, userId) => {
  const room = io?.sockets?.adapter?.rooms?.get(`consultation:${consultationId}`);
  if (!room) return false;
  for (const sid of room) {
    if (String(io.sockets.sockets.get(sid)?.data?.userId) === String(userId)) return true;
  }
  return false;
};

// Final bill for one participant's leg up to `endAt` (round the started minute
// UP). personLeft = the person also left the call (not just their leg ended).
const settleParticipant = async (consultation, participant, endAt, source, personLeft = true) => {
  const end = endAt || new Date();
  let result = { charged: 0, short: false };
  if (participant.billingStartedAt && !participant.legEndedAt) {
    const seconds = Math.max(0, (end - new Date(participant.billingStartedAt)) / 1000);
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    result = await billParticipant(consultation, participant, minutes, source);
  }
  await Consultation.updateOne(
    { _id: consultation._id, participants: { $elemMatch: { _id: participant._id, legEndedAt: null } } },
    { $set: { 'participants.$.legEndedAt': end } }
  );
  if (personLeft) {
    await Consultation.updateOne(
      { _id: consultation._id, participants: { $elemMatch: { _id: participant._id, leftAt: null } } },
      { $set: { 'participants.$.leftAt': end } }
    );
  }
  return result;
};

const findParticipant = (consultation, userId) =>
  (consultation.participants || []).find(x => String(x.userId) === String(userId));

// The added person left the call
const settleParticipantLeft = async (consultationId, userId, endAt = new Date()) => {
  const consultation = await Consultation.findById(consultationId);
  if (!consultation) return null;
  const p = findParticipant(consultation, userId);
  if (!p || p.leftAt) return null;
  return settleParticipant(consultation, p, endAt, 'participant-left', true);
};

// Only the participant's paid leg ends (their payer left); they may stay
const endParticipantLeg = async (consultationId, userId, endAt = new Date()) => {
  const consultation = await Consultation.findById(consultationId);
  if (!consultation) return null;
  const p = findParticipant(consultation, userId);
  if (!p || p.legEndedAt) return null;
  return settleParticipant(consultation, p, endAt, 'payer-left', false);
};

// The whole call ended: settle everyone still on it
const settleAllParticipants = async (consultationId, endAt = new Date()) => {
  const consultation = await Consultation.findById(consultationId);
  if (!consultation) return;
  for (const p of consultation.participants || []) {
    if (!p.leftAt || (p.billingStartedAt && !p.legEndedAt)) {
      await settleParticipant(consultation, p, endAt, 'call-ended', true).catch(e => console.error('CONFERENCE settle error:', e.message));
    }
  }
};

// Server charger tick (every ~30s while the call is ongoing). Returns true when
// a payer ran out of money for an added person.
// Server charger tick (every ~30s while the call is ongoing).
// Returns { short, absent }: short = a payer ran out of money for an added
// person; absent = [{ userId, lastSeenAt }] of added people who vanished.
const chargeParticipantsTick = async (consultation, now, io) => {
  let short = false;
  const absent = [];
  for (const p of consultation.participants || []) {
    if (!p.billingStartedAt || p.leftAt) continue;
    try {
      if (isPresent(io, consultation._id, p.userId)) {
        await Consultation.updateOne(
          { _id: consultation._id, 'participants._id': p._id },
          { $set: { 'participants.$.lastSeenAt': now } }
        );
      } else if (now - new Date(p.lastSeenAt || p.billingStartedAt) > ABSENT_GRACE_MS) {
        // Gone without leaving properly (app closed / no network)
        absent.push({ userId: String(p.userId), lastSeenAt: new Date(p.lastSeenAt || p.billingStartedAt) });
        continue;
      }
      if (p.legEndedAt || !(Number(p.rate) > 0)) continue;
      const wholeMinutes = Math.floor((now - new Date(p.billingStartedAt)) / 60000);
      const r = await billParticipant(consultation, p, wholeMinutes, 'server-charger');
      if (r.short) short = true;
    } catch (e) {
      console.error('CONFERENCE tick error:', e.message);
    }
  }
  return { short, absent };
};

module.exports = {
  rateFor,
  markParticipantJoined,
  settleParticipantLeft,
  endParticipantLeg,
  settleAllParticipants,
  chargeParticipantsTick,
  getPlatformCommissionRate,
  money,
};
