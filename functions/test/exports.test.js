"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");

const entrypoint = readFileSync("index.js", "utf8");
const production = readFileSync("production.js", "utf8");

const expected = [
  "diagnoseFraudDefense",
  "createRazorpayVerificationOrder",
  "verifyRazorpayVerificationPayment",
  "createRazorpayBookingOrder",
  "verifyRazorpayBookingPayment",
  "saveTempoyaProfile",
  "sendTempoyaInterest",
  "createTempoyaBookingRequest",
  "respondTempoyaBooking",
  "sendTempoyaMessage",
  "submitTempoyaSOS",
  "startTempoyaMeetingTimer",
  "getTempoyaMeetingTimer",
  "confirmTempoyaMeetingCompletion",
  "stopTempoyaLiveLocationShare",
  "getTempoyaLiveLocationShare",
  "updateTempoyaLiveLocationShare",
  "startTempoyaLiveLocationShare",
  "saveTempoyaEmergencyContact",
  "submitTempoyaIdentityVerification",
  "reviewTempoyaIdentityVerification",
  "proposeTempoyaBookingVenue",
  "respondTempoyaBookingVenue",
  "getTempoyaAdminOverview",
  "getTempoyaIdentityDocumentUrl",
  "getTempoyaBookingFinancialStatus",
  "createTempoyaBookingRefund",
  "refreshTempoyaBookingRefund",
  "createTempoyaBookingPayoutHold",
  "refreshTempoyaBookingPayout",
  "releaseTempoyaBookingPayoutHold"
];

test("every expected TEMPOYA Firebase callable is exported by a deployed source module", () => {
  for (const name of expected) {
    const source = entrypoint.includes(`exports.${name} =`) ? entrypoint : production;
    assert.match(source, new RegExp(`exports\\.${name}\\s*=\\s*onCall\\s*\\(`), `Missing callable export: ${name}`);
  }
  assert.match(entrypoint, /Object\.assign\(exports,\s*require\("\.\/production"\)\)/);
});
