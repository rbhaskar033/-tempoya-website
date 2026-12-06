import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const page = await readFile(new URL("../safety.html", import.meta.url), "utf8");
const backend = await readFile(new URL("../functions/safety.js", import.meta.url), "utf8");
test("safety page calls the authenticated emergency-contact callable", () => {
  assert.match(page, /saveEmergencyContact/);
  assert.match(page, /contact-consent/);
  assert.match(backend, /enforceAppCheck: true/);
});
test("SOS UI does not claim automatic delivery is configured", () => {
  assert.match(page, /delivery status:/i);
  assert.match(backend, /deliveryStatus: "not_configured"/);
});
test("live location requires explicit consent and can be stopped", () => {
  assert.match(page, /location-consent/);
  assert.match(page, /startLiveLocationShare/);
  assert.match(page, /stopLiveLocationShare/);
  assert.match(backend, /expiresAt/);
  assert.match(backend, /status: "stopped"/);
});
test("completion confirmation never releases payment", () => {
  assert.match(backend, /paymentStatus: "not_released"/);
  assert.match(backend, /payment_review_pending/);
});
