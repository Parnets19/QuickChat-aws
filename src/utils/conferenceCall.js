// Leaving a call with 3+ people (conference).
//
// Rules:
//   • Hanging up = YOU leave. The others carry on.
//   • Money: the caller pays the person they called (main leg); whoever adds
//     someone pays the person they added. A leg is billed only while BOTH of
//     its people are on the call — when either leaves, it is settled (the
//     started minute is rounded up, like every call).
//   • Nobody talks for free: anyone left without an active leg to a person
//     still on the call is ended too ("X left").
//   • When one person (or nobody) is left, the whole call ends for everyone.
const { User, Guest, Consultation, Transaction } = require('../models');
const conferenceBilling = require('./conferenceBilling');

const { money } = conferenceBilling;
const { getPlatformCommissionRate } = require('./platformCommission');
const same = (a, b) => a != null && b != null && String(a) === String(b);

// ── Main leg (caller → provider) ────────────────────────────────────────────
// Bill whole call time up to endAt (rounded up, min 1 min) minus what the
// per-minute charger already billed, then mark the leg ended. Once only.
const settleMainLeg = async (consultationId, endAt = new Date()) => {
  const c = await Consultation.findById(consultationId);
  if (!c || c.mainLegEndedAt) return 0;

  let start = c.webrtcConnectedAt || null;
  if (!start && c.bothSidesAcceptedAt && endAt - c.bothSidesAcceptedAt > 60000) start = c.bothSidesAcceptedAt;
  const already = Number(c.duration) || 0;
  const rate = Number(c.rate) || 0;
  let minutes = 0;
  let payer = null;
  if (start && rate > 0 && c.bothSidesAcceptedAt) {
    const target = Math.max(1, Math.ceil((endAt - start) / 60000));
    payer = await (c.userType === 'Guest' ? Guest : User).findById(c.user);
    if (payer) minutes = Math.max(0, Math.min(target - already, Math.floor((payer.wallet || 0) / rate)));
  }

  // Claim: mark the leg ended and reserve the minutes in one write
  const claim = await Consultation.updateOne(
    { _id: c._id, mainLegEndedAt: null, duration: already === 0 ? { $in: [0, null] } : already },
    { $set: { mainLegEndedAt: endAt, duration: already + minutes, billingStarted: !!start } }
  );
  if (claim.modifiedCount === 0) return 0; // someone else settled it

  if (minutes <= 0 || !payer) return 0;
  const amount = money(minutes * rate);
  const before = payer.wallet || 0;
  payer.wallet = Math.max(0, money(before - amount));
  payer.totalSpent = money((payer.totalSpent || 0) + amount);
  await payer.save();
  await Consultation.updateOne({ _id: c._id }, { $inc: { totalAmount: amount } });

  const provider = await User.findById(c.provider);
  const commission = money(amount * (await getPlatformCommissionRate()));
  const net = money(amount - commission);
  if (provider) {
    provider.earnings = money((provider.earnings || 0) + net);
    provider.wallet = money((provider.wallet || 0) + net);
    await provider.save();
  }
  await Transaction.create([
    {
      user: payer._id, userType: c.userType === 'Guest' ? 'Guest' : 'User', consultationId: c._id,
      type: 'debit', category: 'consultation', amount, balance: payer.wallet,
      description: `Call charge - ${minutes} minute(s) @ ₹${rate}/min with ${provider?.fullName || 'provider'}`,
      status: 'completed', paymentMethod: 'wallet',
      metadata: { providerId: c.provider, duration: minutes, rate, previousBalance: before, newBalance: payer.wallet, source: 'conference-leave' },
    },
    ...(provider ? [{
      user: provider._id, userType: 'User', consultationId: c._id,
      type: 'credit', category: 'consultation', amount: net, balance: provider.wallet,
      description: `Earnings from call - ${minutes} minute(s) @ ₹${rate}/min with ${payer.fullName || payer.name || 'client'}`,
      status: 'completed', paymentMethod: 'wallet',
      metadata: { clientId: payer._id, duration: minutes, rate, grossAmount: amount, platformCommission: commission, netAmount: net, source: 'conference-leave' },
    }] : []),
  ]);
  console.log(`💸 CONFERENCE: main leg settled ₹${amount} (${minutes} min) for ${c._id}`);
  return amount;
};

// ── Who is on the call, and how they are linked ─────────────────────────────
const peopleOnCall = (c) => {
  const people = [];
  if (!c.callerLeftAt) people.push({ id: String(c.user), kind: 'caller' });
  if (!c.providerLeftAt) people.push({ id: String(c.provider), kind: 'provider' });
  for (const p of c.participants || []) {
    if (p.billingStartedAt && !p.leftAt) people.push({ id: String(p.userId), kind: 'participant' });
  }
  return people;
};

// Active legs between people who are both still on the call
const activeLegs = (c, onCall) => {
  const here = new Set(onCall.map(x => x.id));
  const legs = [];
  if (!c.mainLegEndedAt && here.has(String(c.user)) && here.has(String(c.provider))) {
    legs.push([String(c.user), String(c.provider)]);
  }
  for (const p of c.participants || []) {
    if (p.billingStartedAt && !p.leftAt && !p.legEndedAt && here.has(String(p.userId)) && here.has(String(p.invitedBy))) {
      legs.push([String(p.invitedBy), String(p.userId)]);
    }
  }
  return legs;
};

// Is this call a conference (someone was added and joined)?
const hasJoinedParticipants = (c) => (c.participants || []).some(p => p.billingStartedAt);

const nameOf = async (id) => {
  const u = await User.findById(id).select('fullName').lean().catch(() => null);
  return u?.fullName || 'A participant';
};

// Mark one person as gone and settle every leg that touches them
const removePerson = async (consultationId, personId, endAt) => {
  const c = await Consultation.findById(consultationId);
  if (!c) return;
  if (same(personId, c.user) || same(personId, c.provider)) {
    await Consultation.updateOne(
      { _id: c._id },
      { $set: same(personId, c.user) ? { callerLeftAt: c.callerLeftAt || endAt } : { providerLeftAt: c.providerLeftAt || endAt } }
    );
    await settleMainLeg(c._id, endAt);
  } else {
    await conferenceBilling.settleParticipantLeft(c._id, personId, endAt);
  }
  // Legs this person was paying for end too (the added people may stay)
  const fresh = await Consultation.findById(consultationId);
  for (const p of fresh.participants || []) {
    if (same(p.invitedBy, personId) && !p.legEndedAt) {
      await conferenceBilling.endParticipantLeg(consultationId, p.userId, endAt);
    }
  }
};

/**
 * Someone hung up / dropped out. Returns:
 *   { handled: false }            not a conference — caller does the normal end
 *   { handled: true, endWholeCall: false }  the others carry on
 *   { handled: true, endWholeCall: true }   0–1 people left — end it for all
 */
const handleLeave = async (consultationId, leaverId, io, { endAt = new Date() } = {}) => {
  const c0 = await Consultation.findById(consultationId);
  if (!c0 || c0.status !== 'ongoing' || !hasJoinedParticipants(c0)) return { handled: false };

  const leaverName = await nameOf(leaverId);
  await removePerson(consultationId, leaverId, endAt);
  const removed = [String(leaverId)];

  // Anyone now without an active leg can't stay (no free calls)
  for (let guard = 0; guard < 10; guard++) {
    const c = await Consultation.findById(consultationId);
    const onCall = peopleOnCall(c);
    const linked = new Set(activeLegs(c, onCall).flat());
    const unlinked = onCall.filter(x => !linked.has(x.id));
    if (onCall.length <= 1 || unlinked.length === 0) break;
    for (const person of unlinked) {
      await removePerson(consultationId, person.id, endAt);
      removed.push(person.id);
      io?.to(`user:${person.id}`).emit('consultation:ended', {
        consultationId: String(consultationId),
        reason: 'link_left',
        message: `Call ended — ${leaverName} left`,
        timestamp: new Date(),
      });
    }
  }

  // Tell everyone still there who left
  if (io) {
    for (const id of removed) {
      io.to(`consultation:${consultationId}`).emit('participant-left', { userId: id, consultationId: String(consultationId) });
    }
  }

  const c = await Consultation.findById(consultationId);
  const remaining = peopleOnCall(c);
  console.log(`📞 CONFERENCE: ${leaverName} left ${consultationId}; ${remaining.length} still on the call`);
  return { handled: true, endWholeCall: remaining.length <= 1, remaining: remaining.map(x => x.id) };
};

// End the whole call from the server (last person left, or nobody linked).
// Uses the normal billing end, then closes every phone that was on it.
const endWholeCall = async (consultationId, io, reason = 'everyone_left') => {
  const c = await Consultation.findById(consultationId);
  if (!c || c.status !== 'ongoing') return;
  const { endConsultation } = require('../controllers/realTimeBilling.controller');
  await new Promise((resolve) => {
    const res = { status: () => res, json: () => resolve() };
    endConsultation(
      { body: { consultationId: String(consultationId), reason }, user: { _id: c.user, id: c.user, isGuest: c.userType === 'Guest' }, io, app: { get: () => io }, systemEnd: true },
      res
    ).then(resolve, resolve);
  });
  if (io) {
    const payload = { consultationId: String(consultationId), reason, message: 'Call ended', timestamp: new Date() };
    io.to(`consultation:${consultationId}`).emit('consultation:ended', payload);
    const ids = new Set([String(c.user), String(c.provider), ...(c.participants || []).map(p => String(p.userId))]);
    ids.forEach(id => io.to(`user:${id}`).emit('consultation:ended', payload));
  }
};

module.exports = { handleLeave, endWholeCall, settleMainLeg, peopleOnCall };
