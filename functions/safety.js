const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp, getApps } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const crypto = require("crypto");

if (!getApps().length) initializeApp();
const db = getFirestore();
const REGION = "asia-south1";
const ACTIVE_BOOKING_STATES = new Set(["accepted", "confirmed", "in_progress", "completion_pending", "payment_review_pending"]);

function signedInUid(request) {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Please sign in.");
  return request.auth.uid;
}
function text(value, max) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
}
function isE164(value) {
  return typeof value === "string" && /^\+[1-9]\d{7,14}$/.test(value);
}

/** Emergency contact details are private and are written only by this callable. */
exports.saveEmergencyContact = onCall({ region: REGION, enforceAppCheck: true }, async request => {
  const uid = signedInUid(request);
  const name = String(request.data?.name || "").trim();
  const phone = String(request.data?.phone || "").trim();
  const relationship = String(request.data?.relationship || "").trim();
  if (!text(name, 80) || !isE164(phone) || !text(relationship, 50) || request.data?.consentConfirmed !== true) {
    throw new HttpsError("invalid-argument", "Enter a valid contact and confirm that the contact agreed to be listed.");
  }
  await db.doc("privateEmergencyContacts/" + uid).set({
    uid, name, phone, relationship, consentConfirmed: true,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  return { saved: true };
});

/**
 * Creates an auditable SOS event. Automatic SMS/push delivery is deliberately not
 * claimed: no emergency-contact delivery provider or verified contact-device
 * registration is configured in this project. The caller receives a fallback number.
 */
exports.requestSOS = onCall({ region: REGION, enforceAppCheck: true }, async request => {
  const uid = signedInUid(request);
  const note = String(request.data?.note || "SOS requested").trim().slice(0, 240);
  const bookingId = String(request.data?.bookingId || "").trim().slice(0, 150);
  const contactSnap = await db.doc("privateEmergencyContacts/" + uid).get();
  if (!contactSnap.exists) throw new HttpsError("failed-precondition", "Save an emergency contact first.");
  if (bookingId) {
    const bookingSnap = await db.doc("bookings/" + bookingId).get();
    if (!bookingSnap.exists || !Array.isArray(bookingSnap.data().members) || !bookingSnap.data().members.includes(uid)) {
      throw new HttpsError("permission-denied", "The booking does not belong to this account.");
    }
  }
  const contact = contactSnap.data();
  const eventRef = db.collection("sosEvents").doc();
  await eventRef.create({
    uid, bookingId: bookingId || null, note,
    contactName: contact.name, contactPhone: contact.phone,
    status: "created", deliveryStatus: "not_configured",
    createdAt: FieldValue.serverTimestamp()
  });
  return {
    eventId: eventRef.id,
    created: true,
    deliveryStatus: "not_configured",
    fallbackPhone: contact.phone,
    message: "SOS event saved. Automatic contact notification is not configured. Call the emergency contact or local emergency services now."
  };
});

/** Starts a consent-based location share for the participants of an accepted booking. */
exports.startLiveLocationShare = onCall({ region: REGION, enforceAppCheck: true }, async request => {
  const uid = signedInUid(request);
  const bookingId = String(request.data?.bookingId || "").trim();
  if (!/^[A-Za-z0-9_-]{10,150}$/.test(bookingId) || request.data?.consent !== true) {
    throw new HttpsError("invalid-argument", "A valid booking and explicit location-sharing consent are required.");
  }
  const bookingSnap = await db.doc("bookings/" + bookingId).get();
  if (!bookingSnap.exists) throw new HttpsError("not-found", "Booking not found.");
  const booking = bookingSnap.data();
  if (!Array.isArray(booking.members) || booking.members.length !== 2 || !booking.members.includes(uid) ||
      !ACTIVE_BOOKING_STATES.has(booking.status)) {
    throw new HttpsError("failed-precondition", "Location sharing is available only to participants in an active accepted booking.");
  }
  const now = Date.now();
  const expiresAt = Timestamp.fromMillis(now + 2 * 60 * 60 * 1000);
  const shareId = crypto.randomUUID();
  await db.doc("liveLocationShares/" + shareId).create({
    bookingId, members: booking.members, ownerUid: uid,
    status: "active", consentAt: FieldValue.serverTimestamp(),
    location: null, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    expiresAt
  });
  return { shareId, expiresAt: expiresAt.toDate().toISOString(), updateIntervalSeconds: 30 };
});

/** Only the sharing user may update their coordinates; no client can extend expiry. */
exports.updateLiveLocationShare = onCall({ region: REGION, enforceAppCheck: true }, async request => {
  const uid = signedInUid(request);
  const shareId = String(request.data?.shareId || "").trim();
  const lat = request.data?.latitude;
  const lng = request.data?.longitude;
  const accuracy = request.data?.accuracyMeters;
  if (!/^[A-Za-z0-9_-]{10,100}$/.test(shareId) ||
      typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
      typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180 ||
      (accuracy !== undefined && (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 5000))) {
    throw new HttpsError("invalid-argument", "Invalid location update.");
  }
  const ref = db.doc("liveLocationShares/" + shareId);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Location share not found.");
    const share = snap.data();
    if (share.ownerUid !== uid || share.status !== "active" || !share.expiresAt || share.expiresAt.toMillis() <= Date.now()) {
      throw new HttpsError("permission-denied", "Location sharing is stopped, expired, or not owned by this account.");
    }
    tx.update(ref, {
      location: { latitude: lat, longitude: lng, accuracyMeters: accuracy ?? null, updatedAt: Timestamp.now() },
      updatedAt: FieldValue.serverTimestamp()
    });
  });
  return { updated: true };
});

/** Either participant can immediately revoke the active share. */
exports.stopLiveLocationShare = onCall({ region: REGION, enforceAppCheck: true }, async request => {
  const uid = signedInUid(request);
  const shareId = String(request.data?.shareId || "").trim();
  if (!/^[A-Za-z0-9_-]{10,100}$/.test(shareId)) throw new HttpsError("invalid-argument", "Invalid share ID.");
  const ref = db.doc("liveLocationShares/" + shareId);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Location share not found.");
    const share = snap.data();
    if (!Array.isArray(share.members) || !share.members.includes(uid)) throw new HttpsError("permission-denied", "Only booking participants can stop sharing.");
    if (share.status === "active") tx.update(ref, {
      status: "stopped", location: null, stoppedBy: uid,
      stoppedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
    });
  });
  return { stopped: true };
});

/** Records both participants' completion confirmations; never releases payment. */
exports.confirmBookingCompletion = onCall({ region: REGION, enforceAppCheck: true }, async request => {
  const uid = signedInUid(request);
  const bookingId = String(request.data?.bookingId || "").trim();
  if (!/^[A-Za-z0-9_-]{10,150}$/.test(bookingId)) throw new HttpsError("invalid-argument", "Invalid booking ID.");
  const ref = db.doc("bookings/" + bookingId);
  const result = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Booking not found.");
    const booking = snap.data();
    if (!Array.isArray(booking.members) || booking.members.length !== 2 || !booking.members.includes(uid)) {
      throw new HttpsError("permission-denied", "Only booking participants can confirm completion.");
    }
    if (!ACTIVE_BOOKING_STATES.has(booking.status)) throw new HttpsError("failed-precondition", "Booking is not in a completable state.");
    const confirmations = booking.completionConfirmations || {};
    if (confirmations[uid]) return { alreadyConfirmed: true, bothConfirmed: booking.members.every(id => Boolean(confirmations[id])) };
    confirmations[uid] = { confirmedAt: Timestamp.now() };
    const bothConfirmed = booking.members.every(id => Boolean(confirmations[id]));
    tx.update(ref, {
      completionConfirmations: confirmations,
      status: bothConfirmed ? "payment_review_pending" : "completion_pending",
      paymentStatus: booking.paymentStatus || "not_enabled",
      updatedAt: FieldValue.serverTimestamp()
    });
    return { alreadyConfirmed: false, bothConfirmed };
  });
  return {
    ...result,
    status: result.bothConfirmed ? "payment_review_pending" : "completion_pending",
    paymentStatus: "not_released",
    message: result.bothConfirmed
      ? "Both participants confirmed. Payment has NOT been released."
      : "Your confirmation is saved. Waiting for the other participant."
  };
});
