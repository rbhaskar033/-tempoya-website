const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const crypto = require("crypto");

const db = getFirestore();
const REGION = "asia-south1";
const tiers = new Set(["Basic", "Standard", "Premium"]);
const durations = new Set([15, 30, 60, 120, 180]);

function blockRefs(a, b) {
  return [db.doc("blocks/" + a + "_" + b), db.doc("blocks/" + b + "_" + a)];
}
function requireAdmin(req) {
  const uid = uidOf(req);
  const token = req.auth?.token || {};
  if (token.admin !== true && token.role !== "admin") {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  return uid;
}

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
  const privateData = { displayName, age, country, preferredLanguage, gender, bio, photoURL,
    discoverablePreference: discoverable, updatedAt: now };
  await db.runTransaction(async tx => {
    const ref = db.doc("users/" + uid);
    const old = await tx.get(ref);
    const identityVerified = old.exists && old.data().verificationStatus === "verified";
    const publicData = { displayName, age, country, preferredLanguage, gender, bio, photoURL,
      identityVerified, discoverable: discoverable && identityVerified, updatedAt: now };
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
  if (!targetProfile.exists || targetProfile.data().discoverable !== true || targetProfile.data().identityVerified !== true) throw new HttpsError("not-found", "This profile is not available.");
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
    const [bookingSnap, sessionSnap] = await Promise.all([tx.get(bookingRef), tx.get(sessionRef)]);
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
    result = { confirmed: true, status, bothParticipantsConfirmed: bothConfirmed,
      fundsReleased: false };
  });
  return result;
});


// -----------------------------------------------------------------------------
// Identity verification. Documents remain private in Cloud Storage; client-side
// writes to verificationRequests are denied by Firestore rules.
// -----------------------------------------------------------------------------
exports.submitTempoyaIdentityVerification = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const documentType = cleanString(req.data?.documentType, 32, "Document type");
  const country = cleanString(req.data?.country, 80, "Country");
  const storagePath = cleanString(req.data?.storagePath, 240, "Document storage path");
  if (!["passport", "national_id", "driving_licence"].includes(documentType)) {
    throw new HttpsError("invalid-argument", "Choose a supported identity document type.");
  }
  const prefix = "identityDocuments/" + uid + "/";
  if (!storagePath.startsWith(prefix) || storagePath.split("/").length !== 3 ||
      storagePath.includes("..") || storagePath.endsWith("/")) {
    throw new HttpsError("permission-denied", "The document must be uploaded to your private identity folder.");
  }
  const file = getStorage().bucket().file(storagePath);
  const [exists] = await file.exists();
  if (!exists) throw new HttpsError("failed-precondition", "Upload your identity document before submitting.");
  const [metadata] = await file.getMetadata();
  const size = Number(metadata.size || 0);
  const contentType = String(metadata.contentType || "").toLowerCase();
  if (size <= 0 || size > 10 * 1024 * 1024 ||
      !["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(contentType)) {
    throw new HttpsError("invalid-argument", "The document must be a PDF or JPEG/PNG/WebP image up to 10 MB.");
  }
  const ref = db.doc("verificationRequests/" + uid);
  await db.runTransaction(async tx => {
    const [existing, user] = await Promise.all([tx.get(ref), tx.get(db.doc("users/" + uid))]);
    if (!user.exists || Number(user.data().age) < 18) {
      throw new HttpsError("failed-precondition", "Complete an adult profile before identity verification.");
    }
    if (user.data().verificationStatus === "verified") {
      throw new HttpsError("already-exists", "This account is already identity verified.");
    }
    if (existing.exists && existing.data().status === "pending") {
      throw new HttpsError("already-exists", "An identity verification request is already pending.");
    }
    const now = Timestamp.now();
    tx.set(ref, { uid, documentType, country, storagePath, contentType, size,
      status: "pending", submittedAt: now, reviewedAt: null, reviewerUid: null, reviewNote: "" });
    tx.set(db.doc("users/" + uid), { verificationStatus: "pending", updatedAt: now }, { merge: true });
    tx.set(db.doc("publicProfiles/" + uid), { identityVerified: false, discoverable: false, updatedAt: now }, { merge: true });
  });
  return { submitted: true, status: "pending" };
});

exports.reviewTempoyaIdentityVerification = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const adminUid = requireAdmin(req);
  const userId = cleanString(req.data?.userId, 128, "User");
  const decision = cleanString(req.data?.decision, 16, "Decision");
  const reviewNote = typeof req.data?.reviewNote === "string" ? req.data.reviewNote.trim().slice(0, 500) : "";
  if (!["approve", "reject"].includes(decision)) throw new HttpsError("invalid-argument", "Decision must be approve or reject.");
  const ref = db.doc("verificationRequests/" + userId);
  await db.runTransaction(async tx => {
    const [requestSnap, userSnap, profileSnap] = await Promise.all([
      tx.get(ref), tx.get(db.doc("users/" + userId)), tx.get(db.doc("publicProfiles/" + userId))
    ]);
    if (!requestSnap.exists || !userSnap.exists) throw new HttpsError("not-found", "Verification request not found.");
    if (requestSnap.data().status !== "pending") throw new HttpsError("failed-precondition", "This request has already been reviewed.");
    const now = Timestamp.now();
    const verified = decision === "approve";
    tx.update(ref, { status: verified ? "approved" : "rejected", reviewerUid: adminUid, reviewedAt: now, reviewNote });
    tx.set(db.doc("users/" + userId), { verificationStatus: verified ? "verified" : "rejected", updatedAt: now }, { merge: true });
    tx.set(db.doc("publicProfiles/" + userId), {
      identityVerified: verified,
      discoverable: verified && userSnap.data().discoverablePreference === true,
      updatedAt: now
    }, { merge: true });
    tx.create(db.collection("adminAuditLogs").doc(), { adminUid, action: "identity_verification_" + decision,
      targetUserId: userId, createdAt: now });
  });
  return { reviewed: true, status: decision === "approve" ? "verified" : "rejected" };
});

// -----------------------------------------------------------------------------
// Venue selection. Google Places UI supplies the place ID and coordinates;
// both booking participants must agree before a venue is confirmed.
// -----------------------------------------------------------------------------
exports.proposeTempoyaBookingVenue = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const bookingId = cleanString(req.data?.bookingId, 150, "Booking");
  const placeId = cleanString(req.data?.placeId, 200, "Google Place ID");
  const name = cleanString(req.data?.name, 120, "Venue name");
  const address = cleanString(req.data?.address, 300, "Venue address");
  const category = cleanString(req.data?.category, 24, "Venue category");
  const latitude = Number(req.data?.latitude), longitude = Number(req.data?.longitude);
  if (!["cafe", "restaurant", "public_place"].includes(category) ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new HttpsError("invalid-argument", "Choose a valid public venue with map coordinates.");
  }
  const ref = db.doc("bookings/" + bookingId);
  let result;
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Booking not found.");
    const booking = snap.data();
    if (!Array.isArray(booking.members) || !booking.members.includes(uid) || booking.status !== "accepted") {
      throw new HttpsError("permission-denied", "Only participants in an accepted booking can propose a venue.");
    }
    const blockSnaps = await Promise.all(blockRefs(booking.members[0], booking.members[1]).map(blockRef => tx.get(blockRef)));
    if (blockSnaps.some(blockSnap => blockSnap.exists)) {
      throw new HttpsError("permission-denied", "This meeting is unavailable.");
    }
    const otherUid = booking.members.find(member => member !== uid);
    const proposal = { placeId, name, address, category, latitude, longitude, proposedBy: uid,
      status: "pending", proposedAt: Timestamp.now() };
    tx.update(ref, { venueProposal: proposal, venueProposalFor: otherUid, venueStatus: "pending", updatedAt: Timestamp.now() });
    result = { proposed: true, awaitingParticipant: otherUid };
  });
  return result;
});

exports.respondTempoyaBookingVenue = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const bookingId = cleanString(req.data?.bookingId, 150, "Booking");
  const accept = req.data?.accept === true;
  const ref = db.doc("bookings/" + bookingId);
  let result;
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Booking not found.");
    const booking = snap.data();
    const proposal = booking.venueProposal;
    if (!Array.isArray(booking.members) || !booking.members.includes(uid) ||
        booking.venueProposalFor !== uid || !proposal || proposal.status !== "pending" ||
        proposal.proposedBy === uid || booking.status !== "accepted") {
      throw new HttpsError("permission-denied", "Only the other booking participant can respond to this venue proposal.");
    }
    const now = Timestamp.now();
    const status = accept ? "confirmed" : "rejected";
    tx.update(ref, { venueProposal: { ...proposal, status, respondedBy: uid, respondedAt: now },
      venueStatus: status, ...(accept ? { venue: { placeId: proposal.placeId, name: proposal.name,
        address: proposal.address, category: proposal.category, latitude: proposal.latitude, longitude: proposal.longitude } } : {}),
      updatedAt: now });
    result = { responded: true, venueStatus: status };
  });
  return result;
});

// -----------------------------------------------------------------------------
// Admin dashboard API. Admin authority comes only from Firebase Auth custom
// claims (admin=true or role=admin), never from a client-editable Firestore field.
// -----------------------------------------------------------------------------
exports.getTempoyaAdminOverview = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  requireAdmin(req);
  const [verificationCount, reportCount, sosCount, verificationSnap, reportSnap, sosSnap] = await Promise.all([
    db.collection("verificationRequests").where("status", "==", "pending").count().get(),
    db.collection("reports").count().get(),
    db.collection("sosEvents").where("status", "in", ["received", "open"]).count().get(),
    db.collection("verificationRequests").where("status", "==", "pending").orderBy("submittedAt", "asc").limit(30).get(),
    db.collection("reports").orderBy("createdAt", "desc").limit(20).get(),
    db.collection("sosEvents").orderBy("createdAt", "desc").limit(20).get()
  ]);
  return {
    counts: { pendingVerifications: verificationCount.data().count, reports: reportCount.data().count,
      openSosEvents: sosCount.data().count },
    verificationQueue: verificationSnap.docs.map(doc => ({ userId: doc.id, documentType: doc.data().documentType,
      country: doc.data().country, submittedAt: doc.data().submittedAt?.toDate?.().toISOString() || null })),
    reports: reportSnap.docs.map(doc => ({ reportId: doc.id, by: doc.data().by || null,
      reported: doc.data().reported || null, reason: doc.data().reason || "", createdAt: doc.data().createdAt?.toDate?.().toISOString() || null })),
    sosEvents: sosSnap.docs.map(doc => ({ eventId: doc.id, uid: doc.data().uid || null,
      status: doc.data().status || "unknown", notificationDelivery: doc.data().notificationDelivery || "unknown",
      createdAt: doc.data().createdAt?.toDate?.().toISOString() || null }))
  };
});


exports.getTempoyaIdentityDocumentUrl = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  requireAdmin(req);
  const userId = cleanString(req.data?.userId, 128, "User");
  const snap = await db.doc("verificationRequests/" + userId).get();
  if (!snap.exists) throw new HttpsError("not-found", "Verification request not found.");
  const path = snap.data().storagePath;
  if (typeof path !== "string" || !path.startsWith("identityDocuments/" + userId + "/")) {
    throw new HttpsError("failed-precondition", "Private identity document path is invalid.");
  }
  const [url] = await getStorage().bucket().file(path).getSignedUrl({
    action: "read", expires: Date.now() + 5 * 60 * 1000
  });
  return { url, expiresInSeconds: 300 };
});


// -----------------------------------------------------------------------------
// Emergency contact and consent-based booking location sharing.
// Location updates are participant-only and expire after two hours. The Android
// client currently sends a single current-location update; this is not background
// or continuous tracking.
// -----------------------------------------------------------------------------
exports.saveTempoyaEmergencyContact = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const name = cleanString(req.data?.name, 100, "Contact name");
  const phone = cleanString(req.data?.phone, 20, "Contact phone");
  const relationship = cleanString(req.data?.relationship, 60, "Relationship");
  if (!/^\\+[1-9]\\d{7,14}$/.test(phone)) {
    throw new HttpsError("invalid-argument", "Enter a valid international phone number.");
  }
  if (req.data?.consentConfirmed !== true) {
    throw new HttpsError("failed-precondition", "Confirm that this contact agreed to be listed as your emergency contact.");
  }
  await db.doc("users/" + uid).set({
    emergencyContact: { name, phone, relationship, consentConfirmed: true, updatedAt: Timestamp.now() },
    updatedAt: Timestamp.now()
  }, { merge: true });
  return { saved: true };
});

exports.startTempoyaLiveLocationShare = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const bookingId = cleanString(req.data?.bookingId, 150, "Booking");
  if (req.data?.consent !== true) throw new HttpsError("failed-precondition", "Explicit location-sharing consent is required.");
  const bookingRef = db.doc("bookings/" + bookingId);
  const bookingSnap = await bookingRef.get();
  if (!bookingSnap.exists) throw new HttpsError("not-found", "Booking not found.");
  const booking = bookingSnap.data();
  if (!Array.isArray(booking.members) || booking.members.length !== 2 || !booking.members.includes(uid) ||
      !["accepted"].includes(booking.status) && booking.meetingStatus !== "active") {
    throw new HttpsError("permission-denied", "Only participants in an accepted active booking can share location.");
  }
  await ensureNotBlocked(booking.members[0], booking.members[1]);
  const shareId = bookingId + "_" + uid;
  const now = Timestamp.now();
  const expiresAt = Timestamp.fromMillis(now.toMillis() + 2 * 60 * 60 * 1000);
  await db.doc("liveLocationShares/" + shareId).set({
    bookingId, ownerUid: uid, recipientUid: booking.members.find(member => member !== uid),
    members: booking.members, consent: true, status: "active", expiresAt,
    createdAt: now, updatedAt: now
  }, { merge: true });
  return { started: true, shareId, expiresAt: expiresAt.toDate().toISOString() };
});

exports.updateTempoyaLiveLocationShare = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const shareId = cleanString(req.data?.shareId, 300, "Location share");
  const latitude = Number(req.data?.latitude);
  const longitude = Number(req.data?.longitude);
  const accuracyMeters = Number(req.data?.accuracyMeters);
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180 ||
      !Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > 10000) {
    throw new HttpsError("invalid-argument", "Location coordinates or accuracy are invalid.");
  }
  const ref = db.doc("liveLocationShares/" + shareId);
  const outcome = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Location share not found.");
    const share = snap.data();
    if (share.ownerUid !== uid || share.status !== "active") {
      throw new HttpsError("permission-denied", "Only the owner can update an active location share.");
    }
    const now = Timestamp.now();
    if (!share.expiresAt || share.expiresAt.toMillis() <= now.toMillis()) {
      tx.update(ref, { status: "expired", location: FieldValue.delete(), updatedAt: now });
      return "expired";
    }
    const bookingSnap = await tx.get(db.doc("bookings/" + share.bookingId));
    if (!bookingSnap.exists || (bookingSnap.data().status !== "accepted" &&
        bookingSnap.data().meetingStatus !== "active")) {
      tx.update(ref, { status: "stopped", location: FieldValue.delete(), updatedAt: now });
      return "booking-inactive";
    }
    tx.update(ref, { location: { latitude, longitude, accuracyMeters, updatedAt: now }, updatedAt: now });
    return "updated";
  });
  if (outcome === "expired") throw new HttpsError("deadline-exceeded", "Location-sharing session has expired.");
  if (outcome === "booking-inactive") throw new HttpsError("failed-precondition", "The booking is no longer active.");
  return { updated: true };
});

exports.getTempoyaLiveLocationShare = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const shareId = cleanString(req.data?.shareId, 300, "Location share");
  const ref = db.doc("liveLocationShares/" + shareId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Location share not found.");
  const share = snap.data();
  if (!Array.isArray(share.members) || !share.members.includes(uid)) {
    throw new HttpsError("permission-denied", "Only booking participants can view this location share.");
  }
  await ensureNotBlocked(share.members[0], share.members[1]);
  const now = Timestamp.now();
  if (share.status === "active" && share.expiresAt?.toMillis() <= now.toMillis()) {
    await ref.update({ status: "expired", location: FieldValue.delete(), updatedAt: now });
    return { status: "expired", location: null };
  }
  return { status: share.status, location: share.status === "active" ? share.location || null : null,
    expiresAt: share.expiresAt?.toDate?.().toISOString() || null };
});

exports.stopTempoyaLiveLocationShare = onCall({ region: REGION, enforceAppCheck: true }, async req => {
  const uid = uidOf(req);
  const shareId = cleanString(req.data?.shareId, 300, "Location share");
  const ref = db.doc("liveLocationShares/" + shareId);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Location share not found.");
    const share = snap.data();
    if (share.ownerUid !== uid) throw new HttpsError("permission-denied", "Only the person who started sharing can stop it.");
    tx.update(ref, { status: "stopped", location: FieldValue.delete(), stoppedAt: Timestamp.now(), updatedAt: Timestamp.now() });
  });
  return { stopped: true, locationCleared: true };
});
