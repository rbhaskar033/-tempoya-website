const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp, getApps } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

if (!getApps().length) initializeApp();
const db = getFirestore();

function signedIn(request) {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Please sign in first.");
  return request.auth.uid;
}
function requireAdmin(request) {
  const uid = signedIn(request);
  if (request.auth.token.admin !== true && request.auth.token.role !== "admin") {
    throw new HttpsError("permission-denied", "Administrator access is required.");
  }
  return uid;
}
function validPrivatePath(path, uid) {
  return typeof path === "string" &&
    path.startsWith("identityDocuments/" + uid + "/") &&
    !path.includes("..") && path.length <= 500;
}

exports.submitIdentityVerification = onCall(
  { region: "asia-south1", enforceAppCheck: true },
  async request => {
    const uid = signedIn(request);
    const { documentType, frontStoragePath, backStoragePath, consent } = request.data || {};
    if (consent !== true) throw new HttpsError("failed-precondition", "Identity verification consent is required.");
    if (!["passport", "drivers_license", "national_id"].includes(documentType)) {
      throw new HttpsError("invalid-argument", "Select a supported identity document type.");
    }
    if (!validPrivatePath(frontStoragePath, uid) ||
        (backStoragePath != null && !validPrivatePath(backStoragePath, uid))) {
      throw new HttpsError("invalid-argument", "Upload documents to your private identityDocuments folder first.");
    }

    const userRef = db.doc("users/" + uid);
    const submissionRef = db.doc("identityVerification/" + uid);
    await db.runTransaction(async tx => {
      const [userSnap, submissionSnap] = await Promise.all([tx.get(userRef), tx.get(submissionRef)]);
      if (!userSnap.exists || !Number.isInteger(userSnap.data().age) || userSnap.data().age < 18) {
        throw new HttpsError("failed-precondition", "A saved adult profile is required.");
      }
      if (submissionSnap.exists && submissionSnap.data().status === "pending") {
        throw new HttpsError("already-exists", "Your identity verification is already pending review.");
      }
      tx.set(submissionRef, {
        uid, documentType, frontStoragePath, backStoragePath: backStoragePath || null,
        status: "pending", submittedAt: FieldValue.serverTimestamp(),
        reviewedAt: null, reviewedBy: null, reviewNote: null
      });
      tx.set(userRef, { verificationStatus: "pending" }, { merge: true });
    });
    return { ok: true, status: "pending" };
  }
);

exports.listIdentityVerificationQueue = onCall(
  { region: "asia-south1", enforceAppCheck: true },
  async request => {
    requireAdmin(request);
    const snapshot = await db.collection("identityVerification")
      .where("status", "==", "pending").orderBy("submittedAt", "asc").limit(50).get();
    return { items: snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        uid: data.uid, documentType: data.documentType,
        frontStoragePath: data.frontStoragePath, backStoragePath: data.backStoragePath || null,
        submittedAt: data.submittedAt?.toDate?.().toISOString() || null
      };
    }) };
  }
);

exports.reviewIdentityVerification = onCall(
  { region: "asia-south1", enforceAppCheck: true },
  async request => {
    const reviewerUid = requireAdmin(request);
    const targetUid = String(request.data?.uid || "");
    const decision = request.data?.decision;
    const note = String(request.data?.note || "").trim().slice(0, 500);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(targetUid) || !["verified", "rejected"].includes(decision)) {
      throw new HttpsError("invalid-argument", "A valid user and review decision are required.");
    }
    const submissionRef = db.doc("identityVerification/" + targetUid);
    const userRef = db.doc("users/" + targetUid);
    await db.runTransaction(async tx => {
      const [submissionSnap, userSnap] = await Promise.all([tx.get(submissionRef), tx.get(userRef)]);
      if (!submissionSnap.exists || !userSnap.exists || submissionSnap.data().status !== "pending") {
        throw new HttpsError("failed-precondition", "No pending identity verification exists for this user.");
      }
      tx.update(submissionRef, {
        status: decision, reviewedAt: FieldValue.serverTimestamp(),
        reviewedBy: reviewerUid, reviewNote: note || null
      });
      tx.update(userRef, {
        verificationStatus: decision,
        identityVerifiedAt: decision === "verified" ? FieldValue.serverTimestamp() : null
      });
    });
    return { ok: true, status: decision };
  }
);

exports.getIdentityDocumentUrl = onCall(
  { region: "asia-south1", enforceAppCheck: true },
  async request => {
    requireAdmin(request);
    const targetUid = String(request.data?.uid || "");
    const side = request.data?.side === "back" ? "backStoragePath" : "frontStoragePath";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(targetUid)) {
      throw new HttpsError("invalid-argument", "A valid user is required.");
    }
    const snap = await db.doc("identityVerification/" + targetUid).get();
    if (!snap.exists) throw new HttpsError("not-found", "Verification submission not found.");
    const path = snap.data()[side];
    if (!validPrivatePath(path, targetUid)) throw new HttpsError("failed-precondition", "No private document was submitted for this side.");
    const bucket = require("firebase-admin/storage").getStorage().bucket();
    const [url] = await bucket.file(path).getSignedUrl({
      action: "read", expires: Date.now() + 5 * 60 * 1000
    });
    return { url, expiresInSeconds: 300 };
  }
);
