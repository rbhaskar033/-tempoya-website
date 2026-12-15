import { readFileSync } from "node:fs";
import { before, after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { ref, uploadBytes, getBytes } from "firebase/storage";

const projectId = "demo-tempoya-rules";
let env;
before(async () => {
  env = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
    storage: { rules: readFileSync("storage.rules", "utf8") }
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await setDoc(doc(db, "matches/alice_bob"), { members: ["alice", "bob"], names: {alice:"Alice",bob:"Bob"} });
    await setDoc(doc(db, "likes/alice_bob"), {from:"alice",to:"bob"});
    await setDoc(doc(db, "likes/bob_alice"), {from:"bob",to:"alice"});
    await setDoc(doc(db, "bookings/booking-1"), {
      members:["alice","bob"], requesterId:"alice", matchId:"alice_bob",
      venue:"Public cafe", meetingTime:new Date(Date.now()+86400000),
      durationMinutes:30, status:"requested", paymentStatus:"not_enabled"
    });
    await setDoc(doc(db, "users/alice"), { age: 25, verificationStatus: "verified" });
    await setDoc(doc(db, "users/bob"), { age: 26, verificationStatus: "payment_received_pending_review" });
    await setDoc(doc(db, "users/charlie"), { age: 27, verificationStatus: "verified" });
    await setDoc(doc(db, "publicProfiles/alice"), { age: 25, discoverable: true, displayName: "Alice" });
    await setDoc(doc(db, "publicProfiles/bob"), { age: 26, discoverable: true, displayName: "Bob" });
    const storage = context.storage();
    await uploadBytes(ref(storage, "profilePhotos/alice/profile"), new Uint8Array([1, 2, 3]), { contentType: "image/jpeg" });
    await uploadBytes(ref(storage, "chatPhotos/alice_bob/alice/message-photo"), new Uint8Array([4, 5, 6]), { contentType: "image/jpeg" });
  });
});

test("match and chat are readable before a block", async () => {
  const db = env.authenticatedContext("alice").firestore();
  await assertSucceeds(getDoc(doc(db, "matches/alice_bob")));
  await assertSucceeds(getDoc(doc(db, "matches/alice_bob/messages/message-1")));
});

test("block document ID must match the blocker and blocked user", async () => {
  const db = env.authenticatedContext("alice").firestore();
  await assertFails(setDoc(doc(db, "blocks/wrong-id"), {by:"alice",blocked:"bob",createdAt:new Date()}));
});

test("a block prevents reading match, chat and booking", async () => {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), "blocks/alice_bob"), {by:"alice",blocked:"bob",createdAt:new Date()});
  });
  const db = env.authenticatedContext("bob").firestore();
  await assertFails(getDoc(doc(db, "matches/alice_bob")));
  await assertFails(getDoc(doc(db, "matches/alice_bob/messages/message-1")));
  await assertFails(getDoc(doc(db, "bookings/booking-1")));
});

test("a block prevents creating a new match", async () => {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), "blocks/bob_alice"), {by:"bob",blocked:"alice",createdAt:new Date()});
  });
  const db = env.authenticatedContext("alice").firestore();
  await assertFails(setDoc(doc(db, "matches/alice_bob"), {members:["alice","bob"]}));
});


test("public profiles require verified adult owner and verified adult viewer", async () => {
  const verifiedViewer = env.authenticatedContext("charlie").firestore();
  await assertSucceeds(getDoc(doc(verifiedViewer, "publicProfiles/alice")));
  await assertFails(getDoc(doc(verifiedViewer, "publicProfiles/bob")));
  const pendingViewer = env.authenticatedContext("bob").firestore();
  await assertFails(getDoc(doc(pendingViewer, "publicProfiles/alice")));
});

test("blocking either direction hides public profiles and profile photos", async () => {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), "blocks/charlie_alice"), {
      by: "charlie", blocked: "alice", createdAt: new Date()
    });
  });
  const db = env.authenticatedContext("charlie").firestore();
  await assertFails(getDoc(doc(db, "publicProfiles/alice")));
  const storage = env.authenticatedContext("charlie").storage();
  await assertFails(getBytes(ref(storage, "profilePhotos/alice/profile")));
});

test("profile photos remain private until both users are verified adults", async () => {
  const verifiedViewer = env.authenticatedContext("charlie").storage();
  await assertSucceeds(getBytes(ref(verifiedViewer, "profilePhotos/alice/profile")));
  const pendingViewer = env.authenticatedContext("bob").storage();
  await assertFails(getBytes(ref(pendingViewer, "profilePhotos/alice/profile")));
  const owner = env.authenticatedContext("alice").storage();
  await assertSucceeds(getBytes(ref(owner, "profilePhotos/alice/profile")));
});

test("chat photos cannot be read or uploaded after either user blocks the match", async () => {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), "blocks/alice_bob"), { by: "alice", blocked: "bob", createdAt: new Date() });
  });
  const bobStorage = env.authenticatedContext("bob").storage();
  await assertFails(getBytes(ref(bobStorage, "chatPhotos/alice_bob/alice/message-photo")));
  await assertFails(uploadBytes(ref(bobStorage, "chatPhotos/alice_bob/bob/new-photo"), new Uint8Array([7, 8]), { contentType: "image/jpeg" }));
});

test("chat photos are restricted to verified members of an unblocked match", async () => {
  const charlieStorage = env.authenticatedContext("charlie").storage();
  await assertFails(getBytes(ref(charlieStorage, "chatPhotos/alice_bob/alice/message-photo")));
  const pendingStorage = env.authenticatedContext("bob").storage();
  await assertFails(getBytes(ref(pendingStorage, "chatPhotos/alice_bob/alice/message-photo")));
});
