const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const crypto = require("crypto");

const db = getFirestore();
const REGION = "asia-south1";
const tiers = new Set(["Basic", "Standard", "Premium"]);
const durations = new Set([15, 30, 60, 120, 180]);

function uidOf(req) {
  if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Please sign in first.");
  return req.auth.uid;
}
function cleanString(value, max, field) {
  if (typeof value !== "string") throw new HttpsError("invalid-argument", field + " is required.");
  const v = value.trim();
  if (!v || v.length > max) throw new HttpsError("invalid-argument", field + " is invalid.");
  return v;
}
async function ensureNotBlocked(a, b) {
  const ids = [a + "_" + b, b + "_" + a];
  const snaps = await Promise.all(ids.map(id => db.doc("blocks/" + id).get()));
  if (snaps.some(s => s.exists)) throw new HttpsError("permission-denied", "This connection is unavailable.");
}
async function ensureMatchMember(matchId, uid) {
  const snap = await db.doc("matches/" + matchId).get();
  if (!snap.exists || !Array.isArray(snap.data().members) || !snap.data().members.includes(uid)) {
    throw new HttpsError("permission-denied", "A mutual match is required.");
  }
  const members = snap.data().members;
  await ensureNotBlocked(members[0], members[1]);
  return { ref: snap.ref, data: snap.data(), members };
}

exports.saveTempoyaProfile = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const d = req.data || {};
  const displayName = cleanString(d.displayName, 60, "Display name");
  const age = Number(d.age);
  const country = cleanString(d.country, 80, "Country");
  const preferredLanguage = cleanString(d.preferredLanguage, 12, "Language");
  const gender = cleanString(d.gender, 30, "Gender");
  if (!Number.isInteger(age) || age < 18 || age > 120) throw new HttpsError("failed-precondition", "TEMPOYA is for adults aged 18 and above.");
  if (!["woman", "man", "non_binary", "self_described"].includes(gender)) throw new HttpsError("invalid-argument", "Choose a valid gender.");
  const bio = typeof d.bio === "string" ? d.bio.trim().slice(0, 240) : "";
  const photoURL = typeof d.photoURL === "string" ? d.photoURL.slice(0, 2048) : "";
  const discoverable = d.discoverable === true;
  const now = FieldValue.serverTimestamp();
  const privateData = { displayName, age, country, preferredLanguage, gender, bio, photoURL, updatedAt: now };
  const publicData = { displayName, age, country, preferredLanguage, gender, bio, photoURL, discoverable, updatedAt: now };
  await db.runTransaction(async tx => {
    const ref = db.doc("users/" + uid);
    const old = await tx.get(ref);
    tx.set(ref, { ...privateData, createdAt: old.exists ? old.data().createdAt : now }, { merge: true });
    tx.set(db.doc("publicProfiles/" + uid), publicData, { merge: true });
  });
  return { saved: true };
});

exports.sendTempoyaInterest = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const target = cleanString(req.data?.targetUserId, 128, "Target user");
  if (target === uid) throw new HttpsError("invalid-argument", "You cannot connect to yourself.");
  await ensureNotBlocked(uid, target);
  const targetProfile = await db.doc("publicProfiles/" + target).get();
  if (!targetProfile.exists || targetProfile.data().discoverable !== true) throw new HttpsError("not-found", "This profile is not available.");
  const likeId = uid + "_" + target;
  const reverseId = target + "_" + uid;
  const matchId = [uid, target].sort().join("_");
  let matched = false;
  await db.runTransaction(async tx => {
    const [reverse, existingMatch] = await Promise.all([tx.get(db.doc("likes/" + reverseId)), tx.get(db.doc("matches/" + matchId))]);
    tx.set(db.doc("likes/" + likeId), { from: uid, to: target, createdAt: Timestamp.now() }, { merge: false });
    if (reverse.exists || existingMatch.exists) {
      tx.set(db.doc("matches/" + matchId), { members: [uid, target].sort(), createdAt: Timestamp.now(), status: "active" }, { merge: true });
      matched = true;
    }
  });
  return { sent: true, matched, matchId: matched ? matchId : null };
});

exports.createTempoyaBookingRequest = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const matchId = cleanString(req.data?.matchId, 260, "Match");
  const targetUserId = cleanString(req.data?.targetUserId, 128, "Target user");
  const durationMinutes = Number(req.data?.durationMinutes);
  const tier = cleanString(req.data?.tier, 20, "Tariff");
  if (!durations.has(durationMinutes) || !tiers.has(tier)) throw new HttpsError("invalid-argument", "Choose a valid duration and tariff.");
  const match = await ensureMatchMember(matchId, uid);
  if (!match.members.includes(targetUserId) || targetUserId === uid) throw new HttpsError("permission-denied", "Booking participant is not part of this match.");
  const bookingId = crypto.randomUUID();
  await db.doc("bookings/" + bookingId).create({
    requesterId: uid, targetUserId, members: [uid, targetUserId].sort(), matchId,
    durationMinutes, requestedTier: tier, status: "pending",
    createdAt: Timestamp.now(), updatedAt: Timestamp.now()
  });
  return { bookingId, status: "pending" };
});

exports.respondTempoyaBooking = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const bookingId = cleanString(req.data?.bookingId, 150, "Booking");
  const accept = req.data?.accept === true;
  const ref = db.doc("bookings/" + bookingId);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Booking not found.");
    const b = snap.data();
    if (b.targetUserId !== uid || b.status !== "pending") throw new HttpsError("permission-denied", "Only the invited participant can respond to a pending booking.");
    await ensureNotBlocked(b.members[0], b.members[1]);
    tx.update(ref, { status: accept ? "accepted" : "declined", respondedAt: Timestamp.now(), updatedAt: Timestamp.now() });
  });
  return { bookingId, status: accept ? "accepted" : "declined" };
});

exports.sendTempoyaMessage = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const matchId = cleanString(req.data?.matchId, 260, "Match");
  const text = cleanString(req.data?.text, 4000, "Message");
  const match = await ensureMatchMember(matchId, uid);
  const ref = db.collection("matches/" + matchId + "/messages").doc();
  await db.runTransaction(async tx => {
    tx.create(ref, { senderId: uid, text, type: "text", editCount: 0, createdAt: Timestamp.now() });
    tx.update(match.ref, { lastMessageAt: Timestamp.now() });
  });
  return { messageId: ref.id, sent: true };
});

exports.submitTempoyaSOS = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const message = typeof req.data?.message === "string" ? req.data.message.trim().slice(0, 500) : "";
  const lat = Number(req.data?.latitude);
  const lng = Number(req.data?.longitude);
  const hasLocation = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const ref = db.collection("sosEvents").doc();
  await ref.create({
    uid, message, location: hasLocation ? { latitude: lat, longitude: lng } : null,
    status: "received", notificationDelivery: "not_configured",
    createdAt: Timestamp.now(), source: "authenticated_app"
  });
  console.warn("TEMPOYA SOS received; external SMS/push dispatch is not configured", ref.id);
  return { received: true, eventId: ref.id, externalAlertSent: false };
});


// -----------------------------------------------------------------------------
// Meeting timer: server-authoritative start/end times and two-party completion.
// This does not collect, release, or refund money.
// -----------------------------------------------------------------------------
exports.startTempoyaMeetingTimer = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const bookingId = cleanString(req.data?.bookingId, 150, "Booking");
  const bookingRef = db.doc("bookings/" + bookingId);
  const sessionRef = db.doc("meetingSessions/" + bookingId);
  let result;
  await db.runTransaction(async tx => {
    const [bookingSnap, sessionSnap] = await Promise.all([tx.get(bookingRef), tx.get(sessionRef)]);
    if (!bookingSnap.exists) throw new HttpsError("not-found", "Booking not found.");
    const booking = bookingSnap.data();
    if (!Array.isArray(booking.members) || booking.members.length !== 2 || !booking.members.includes(uid)) {
      throw new HttpsError("permission-denied", "Only booking participants can start the meeting timer.");
    }
    const blockSnaps = await Promise.all(blockRefs(booking.members[0], booking.members[1]).map(ref => tx.get(ref)));
    if (blockSnaps.some(snap => snap.exists)) throw new HttpsError("permission-denied", "This meeting is unavailable.");
    if (booking.status !== "accepted") throw new HttpsError("failed-precondition", "Both participants must accept the booking first.");
    if (![15, 30, 60, 120, 180].includes(Number(booking.durationMinutes))) {
      throw new HttpsError("failed-precondition", "The booking duration is invalid.");
    }
    if (sessionSnap.exists) {
      const existing = sessionSnap.data();
      if (existing.status === "active") {
        result = { started: true, alreadyStarted: true, startedAt: existing.startedAt.toDate().toISOString(),
          endsAt: existing.endsAt.toDate().toISOString(), durationMinutes: existing.durationMinutes };
        return;
      }
      throw new HttpsError("failed-precondition", "The meeting timer has already ended and cannot be restarted.");
    }
    const now = Timestamp.now();
    const durationMinutes = Number(booking.durationMinutes);
    const endsAt = Timestamp.fromMillis(now.toMillis() + durationMinutes * 60 * 1000);
    tx.create(sessionRef, {
      bookingId, members: booking.members, durationMinutes, status: "active",
      startedBy: uid, startedAt: now, endsAt,
      completionConfirmations: {}, createdAt: now, updatedAt: now
    });
    tx.update(bookingRef, { meetingStatus: "active", meetingStartedAt: now, meetingEndsAt: endsAt, updatedAt: now });
    result = { started: true, alreadyStarted: false, startedAt: now.toDate().toISOString(),
      endsAt: endsAt.toDate().toISOString(), durationMinutes };
  });
  return result;
});

exports.getTempoyaMeetingTimer = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const bookingId = cleanString(req.data?.bookingId, 150, "Booking");
  const sessionRef = db.doc("meetingSessions/" + bookingId);
  let result;
  await db.runTransaction(async tx => {
    const snap = await tx.get(sessionRef);
    if (!snap.exists) throw new HttpsError("not-found", "Meeting timer has not been started.");
    const session = snap.data();
    if (!Array.isArray(session.members) || !session.members.includes(uid)) {
      throw new HttpsError("permission-denied", "Only meeting participants can view this timer.");
    }
    const now = Timestamp.now();
    let status = session.status;
    if (status === "active" && session.endsAt.toMillis() <= now.toMillis()) {
      status = "expired";
      tx.update(sessionRef, { status, expiredAt: now, updatedAt: now });
      tx.update(db.doc("bookings/" + bookingId), { meetingStatus: "expired", updatedAt: now });
    }
    result = {
      bookingId, status, durationMinutes: session.durationMinutes,
      startedAt: session.startedAt.toDate().toISOString(),
      endsAt: session.endsAt.toDate().toISOString(),
      remainingSeconds: status === "active" ? Math.max(0, Math.floor((session.endsAt.toMillis() - now.toMillis()) / 1000)) : 0,
      completionConfirmations: Object.keys(session.completionConfirmations || {}).filter(id => session.completionConfirmations[id] === true).length
    };
  });
  return result;
});

exports.confirmTempoyaMeetingCompletion = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const bookingId = cleanString(req.data?.bookingId, 150, "Booking");
  const bookingRef = db.doc("bookings/" + bookingId);
  const sessionRef = db.doc("meetingSessions/" + bookingId);
  let result;
  await db.runTransaction(async tx => {
    const paymentRef = db.doc("bookingPayments/" + bookingId);
    const payoutRef = db.doc("payoutReviewCases/" + bookingId);
    const [bookingSnap, sessionSnap, paymentSnap, payoutSnap] = await Promise.all([
      tx.get(bookingRef), tx.get(sessionRef), tx.get(paymentRef), tx.get(payoutRef)
    ]);
    if (!bookingSnap.exists || !sessionSnap.exists) throw new HttpsError("not-found", "Meeting session not found.");
    const booking = bookingSnap.data();
    const session = sessionSnap.data();
    if (!Array.isArray(session.members) || !session.members.includes(uid) ||
        !Array.isArray(booking.members) || !booking.members.includes(uid)) {
      throw new HttpsError("permission-denied", "Only meeting participants can confirm completion.");
    }
    const blockSnaps = await Promise.all(blockRefs(session.members[0], session.members[1]).map(ref => tx.get(ref)));
    if (blockSnaps.some(snap => snap.exists)) throw new HttpsError("permission-denied", "This meeting is unavailable.");
    if (!["active", "expired", "completion_pending"].includes(session.status)) {
      throw new HttpsError("failed-precondition", "This meeting cannot be completed in its current state.");
    }
    const confirmations = { ...(session.completionConfirmations || {}), [uid]: true };
    const bothConfirmed = session.members.every(memberId => confirmations[memberId] === true);
    const now = Timestamp.now();
    const status = bothConfirmed ? "completed" : "completion_pending";
    tx.update(sessionRef, { completionConfirmations: confirmations, status, updatedAt: now,
      ...(bothConfirmed ? { completedAt: now } : {}) });
    tx.update(bookingRef, { meetingStatus: status, updatedAt: now,
      ...(bothConfirmed ? { meetingCompletedAt: now } : {}) });
    let payoutReviewCreated = false;
    if (bothConfirmed && paymentSnap.exists && paymentSnap.data().status === "paid" && !payoutSnap.exists) {
      const payment = paymentSnap.data();
      if (booking.requesterId && booking.targetUserId && Number.isSafeInteger(payment.amount) &&
          typeof payment.currency === "string" && payment.currency.length === 3) {
        tx.create(payoutRef, {
          bookingId, payerUid: booking.requesterId, recipientUid: booking.targetUserId,
          grossAmountMinor: payment.amount, currency: payment.currency,
          provider: "razorpay", providerPaymentId: payment.razorpayPaymentId || null,
          status: "awaiting_settlement_integration", createdAt: now, updatedAt: now,
          fundsTransferred: false
        });
        payoutReviewCreated = true;
      }
    }
    result = { confirmed: true, status, bothParticipantsConfirmed: bothConfirmed,
      payoutReviewCreated, fundsReleased: false };
  });
  return result;
});


// -----------------------------------------------------------------------------
// Completion-to-payout review ledger. This records eligibility only; it does not
// claim that Razorpay funds are escrowed or transfer money to a recipient.
// Actual settlement remains disabled until a compliant provider transfer flow,
// recipient KYC, fee policy and reconciliation are implemented and tested.
// -----------------------------------------------------------------------------
exports.listTempoyaPayoutReviewQueue = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  uidOf(req);
  if (req.auth.token.admin !== true) {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  const snap = await db.collection("payoutReviewCases")
    .where("status", "==", "awaiting_settlement_integration")
    .orderBy("createdAt", "asc")
    .limit(50)
    .get();
  return {
    cases: snap.docs.map(doc => {
      const d = doc.data();
      return {
        id: doc.id, bookingId: d.bookingId, recipientUid: d.recipientUid,
        payerUid: d.payerUid, grossAmountMinor: d.grossAmountMinor,
        currency: d.currency, createdAt: d.createdAt?.toDate?.().toISOString() || null,
        status: d.status
      };
    })
  };
});
