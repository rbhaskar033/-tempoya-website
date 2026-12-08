const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");

const db = getFirestore();
const REGION = "asia-south1";
const ALLOWED_DOCUMENT_TYPES = new Set(["government_id", "passport", "drivers_license"]);

function requireUser(request) {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Please sign in.");
  return request.auth.uid;
}
function requireAdmin(request) {
  const uid = requireUser(request);
  if (request.auth.token.admin !== true) {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  return uid;
}

/**
 * Creates a private ID-verification review request only after a file is uploaded
 * to the user's private Storage path. It does not approve or verify identity.
 */
exports.submitIdentityVerification = onCall(
  { region: REGION, enforceAppCheck: true },
  async request => {
    const uid = requireUser(request);
    const documentType = String(request.data?.documentType || "");
    const storagePath = String(request.data?.storagePath || "");
    if (!ALLOWED_DOCUMENT_TYPES.has(documentType)) {
      throw new HttpsError("invalid-argument", "Choose a supported identity document type.");
    }
    if (!new RegExp("^users/" + uid.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&") + "/identity/[A-Za-z0-9_-]{16,120}$").test(storagePath)) {
      throw new HttpsError("invalid-argument", "Upload the document to your private identity folder first.");
    }
    const bucket = getStorage().bucket();
    const file = bucket.file(storagePath);
    const [exists] = await file.exists();
    if (!exists) throw new HttpsError("failed-precondition", "Identity document upload was not found.");
    const [metadata] = await file.getMetadata();
    const contentType = String(metadata.contentType || "").toLowerCase();
    const size = Number(metadata.size || 0);
    if (!["image/jpeg", "image/png", "application/pdf"].includes(contentType) || size < 1 || size > 10 * 1024 * 1024) {
      throw new HttpsError("invalid-argument", "Use a JPG, PNG or PDF file up to 10 MB.");
    }
    if (metadata.metadata?.ownerUid !== uid || metadata.metadata?.privateIdentityDocument !== "true") {
      throw new HttpsError("permission-denied", "Identity document ownership metadata is invalid.");
    }
    const existing = await db.collection("identityVerificationRequests")
      .where("uid", "==", uid).where("status", "in", ["pending", "under_review"]).limit(1).get();
    if (!existing.empty) throw new HttpsError("already-exists", "An identity verification request is already pending.");
    const ref = db.collection("identityVerificationRequests").doc();
    await ref.create({
      uid, documentType, storagePath, status: "pending",
      createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
    });
    await db.doc("users/" + uid).set({
      verificationStatus: "pending",
      verificationSubmittedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return { requestId: ref.id, status: "pending" };
  }
);

/** Admin-only queue. Identity documents remain private; only metadata is returned. */
exports.listIdentityVerificationQueue = onCall(
  { region: REGION, enforceAppCheck: true },
  async request => {
    requireAdmin(request);
    const snap = await db.collection("identityVerificationRequests")
      .where("status", "in", ["pending", "under_review"])
      .orderBy("createdAt", "asc").limit(100).get();
    return { requests: snap.docs.map(doc => {
      const data = doc.data();
      return {
        requestId: doc.id, uid: data.uid, documentType: data.documentType,
        status: data.status, createdAt: data.createdAt?.toDate?.().toISOString() || null
      };
    }) };
  }
);

/** Only a pre-provisioned Firebase custom-claim admin may approve/reject. */
exports.reviewIdentityVerification = onCall(
  { region: REGION, enforceAppCheck: true },
  async request => {
    const adminUid = requireAdmin(request);
    const requestId = String(request.data?.requestId || "");
    const decision = String(request.data?.decision || "");
    const note = String(request.data?.note || "").trim().slice(0, 500);
    if (!/^[A-Za-z0-9_-]{20,150}$/.test(requestId) || !["verified", "rejected"].includes(decision)) {
      throw new HttpsError("invalid-argument", "A valid request and review decision are required.");
    }
    const ref = db.doc("identityVerificationRequests/" + requestId);
    await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists || !["pending", "under_review"].includes(snap.data().status)) {
        throw new HttpsError("failed-precondition", "This verification request is no longer reviewable.");
      }
      const uid = snap.data().uid;
      tx.update(ref, {
        status: decision, reviewNote: note, reviewedBy: adminUid,
        reviewedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
      });
      tx.set(db.doc("users/" + uid), {
        verificationStatus: decision,
        verificationReviewedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      const audit = db.collection("adminAuditLogs").doc();
      tx.create(audit, {
        adminUid, action: "identity_verification_" + decision,
        targetUid: uid, requestId, createdAt: FieldValue.serverTimestamp()
      });
    });
    return { requestId, status: decision };
  }
);
