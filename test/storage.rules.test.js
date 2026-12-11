import { readFileSync } from "node:fs";
import { before, after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { ref, uploadString, getBytes, deleteObject, updateMetadata } from "firebase/storage";
import { doc, setDoc } from "firebase/firestore";

const projectId = "demo-tempoya-rules";
let env;
const payload = "TEMPOYA storage rules test payload";

before(async () => {
  env = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
    storage: { rules: readFileSync("storage.rules", "utf8") }
  });
});

after(async () => { await env.cleanup(); });

beforeEach(async () => {
  await env.clearStorage();
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await setDoc(doc(db, "publicProfiles/alice"), {
      identityVerified: true, discoverable: true
    });
    await setDoc(doc(db, "publicProfiles/charlie"), {
      identityVerified: false, discoverable: false
    });
    await setDoc(doc(db, "matches/alice_bob"), {
      members: ["alice", "bob"], status: "active"
    });
  });
});

test("owner can upload and read own profile photo", async () => {
  const storage = env.authenticatedContext("alice").storage();
  const photo = ref(storage, "profilePhotos/alice/avatar.jpg");
  await assertSucceeds(uploadString(photo, payload, "raw", { contentType: "image/jpeg" }));
  await assertSucceeds(getBytes(photo));
});

test("verified discoverable profile photo is readable by another signed-in adult", async () => {
  const owner = env.authenticatedContext("alice").storage();
  const photo = ref(owner, "profilePhotos/alice/avatar.jpg");
  await uploadString(photo, payload, "raw", { contentType: "image/jpeg" });
  const viewer = env.authenticatedContext("bob").storage();
  await assertSucceeds(getBytes(ref(viewer, "profilePhotos/alice/avatar.jpg")));
});

test("unverified profile photo is not readable by other users", async () => {
  const owner = env.authenticatedContext("charlie").storage();
  const photo = ref(owner, "profilePhotos/charlie/avatar.jpg");
  await uploadString(photo, payload, "raw", { contentType: "image/jpeg" });
  const viewer = env.authenticatedContext("alice").storage();
  await assertFails(getBytes(ref(viewer, "profilePhotos/charlie/avatar.jpg")));
});

test("users cannot upload profile photos into another user's folder", async () => {
  const storage = env.authenticatedContext("alice").storage();
  await assertFails(uploadString(ref(storage, "profilePhotos/bob/avatar.jpg"), payload, "raw", {
    contentType: "image/jpeg"
  }));
});

test("identity document is private and immutable", async () => {
  const owner = env.authenticatedContext("alice").storage();
  const path = "identityDocuments/alice/passport_2026.pdf";
  const identity = ref(owner, path);
  await assertSucceeds(uploadString(identity, payload, "raw", { contentType: "application/pdf" }));
  await assertSucceeds(getBytes(identity));
  const other = env.authenticatedContext("bob").storage();
  await assertFails(getBytes(ref(other, path)));
  await assertFails(updateMetadata(identity, { contentType: "application/octet-stream" }));
  await assertFails(deleteObject(identity));
});

test("identity filename and MIME type must be valid", async () => {
  const storage = env.authenticatedContext("alice").storage();
  await assertFails(uploadString(ref(storage, "identityDocuments/alice/../../passport.pdf"), payload, "raw", {
    contentType: "application/pdf"
  }));
  await assertFails(uploadString(ref(storage, "identityDocuments/alice/passport.exe"), payload, "raw", {
    contentType: "application/octet-stream"
  }));
});

test("only current match participants can access chat photos", async () => {
  const alice = env.authenticatedContext("alice").storage();
  const path = "chatPhotos/alice_bob/alice/image.jpg";
  const photo = ref(alice, path);
  await assertSucceeds(uploadString(photo, payload, "raw", { contentType: "image/jpeg" }));
  const bob = env.authenticatedContext("bob").storage();
  const outsider = env.authenticatedContext("charlie").storage();
  await assertSucceeds(getBytes(ref(bob, path)));
  await assertFails(getBytes(ref(outsider, path)));
});

test("blocking either participant removes chat photo access", async () => {
  const alice = env.authenticatedContext("alice").storage();
  const path = "chatPhotos/alice_bob/alice/image.jpg";
  await uploadString(ref(alice, path), payload, "raw", { contentType: "image/jpeg" });
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), "blocks/bob_alice"), {
      by: "bob", blocked: "alice", createdAt: new Date()
    });
  });
  const bob = env.authenticatedContext("bob").storage();
  await assertFails(getBytes(ref(bob, path)));
});

test("unknown storage paths remain denied", async () => {
  const storage = env.authenticatedContext("alice").storage();
  await assertFails(uploadString(ref(storage, "private/random.txt"), payload, "raw", {
    contentType: "text/plain"
  }));
});
