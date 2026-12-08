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
function blockRefs(a, b) {
  return [db.doc("blocks/" + a + "_" + b), db.doc("blocks/" + b + "_" + a)];
}
async function ensureNotBlocked(a, b) {
  const snaps = await Promise.all(blockRefs(a, b).map(ref => ref.get()));
  if (snaps.some(s => s.exists)) throw new HttpsError("permission-denied", "This connection is unavailable.");
}
async function ensureNotBlockedInTransaction(tx, a, b) {
  const snaps = await Promise.all(blockRefs(a, b).map(ref => tx.get(ref)));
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
  const requestedDiscoverable = d.discoverable === true;
  const now = FieldValue.serverTimestamp();
  const privateData = { displayName, age, country, preferredLanguage, gender, bio, photoURL, updatedAt: now };
  await db.runTransaction(async tx => {
    const ref = db.doc("users/" + uid);
    const publicRef = db.doc("publicProfiles/" + uid);
    const old = await tx.get(ref);
    // Discovery is server-gated: a client cannot publish an unverified profile.
    const verified = old.exists && old.data().verificationStatus === "verified";
    const publicData = {
      displayName, country, preferredLanguage, gender, bio, photoURL,
      discoverable: requestedDiscoverable && verified,
      updatedAt: now
    };
    tx.set(ref, { ...privateData, createdAt: old.exists ? old.data().createdAt : now }, { merge: true });
    tx.set(publicRef, publicData, { merge: true });
  });
  return { saved: true };
});

exports.sendTempoyaInterest = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const target = cleanString(req.data?.targetUserId, 128, "Target user");
  if (target === uid) throw new HttpsError("invalid-argument", "You cannot connect to yourself.");
  const likeId = uid + "_" + target;
  const reverseId = target + "_" + uid;
  const matchId = [uid, target].sort().join("_");
  let matched = false;
  await db.runTransaction(async tx => {
    const [targetProfile, reverse, existingMatch] = await Promise.all([
      tx.get(db.doc("publicProfiles/" + target)),
      tx.get(db.doc("likes/" + reverseId)),
      tx.get(db.doc("matches/" + matchId))
    ]);
    await ensureNotBlockedInTransaction(tx, uid, target);
    if (!targetProfile.exists || targetProfile.data().discoverable !== true) {
      throw new HttpsError("not-found", "This profile is not available.");
    }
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
  await db.runTransaction(async tx => {
    const currentMatch = await tx.get(match.ref);
    if (!currentMatch.exists || currentMatch.data().status !== "active") throw new HttpsError("failed-precondition", "This match is no longer active.");
    await ensureNotBlockedInTransaction(tx, uid, targetUserId);
    tx.create(db.doc("bookings/" + bookingId), {
      requesterId: uid, targetUserId, members: [uid, targetUserId].sort(), matchId,
      durationMinutes, requestedTier: tier, status: "pending",
      createdAt: Timestamp.now(), updatedAt: Timestamp.now()
    });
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
    if (!Array.isArray(b.members) || b.members.length !== 2) throw new HttpsError("failed-precondition", "Booking participants are invalid.");
    await ensureNotBlockedInTransaction(tx, b.members[0], b.members[1]);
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
    const currentMatch = await tx.get(match.ref);
    if (!currentMatch.exists || currentMatch.data().status !== "active") throw new HttpsError("failed-precondition", "This match is no longer active.");
    await ensureNotBlockedInTransaction(tx, match.members[0], match.members[1]);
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
