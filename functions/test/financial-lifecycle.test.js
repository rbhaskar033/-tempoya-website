"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  canStartRefund, canStartPayout, isMeetingFullyConfirmed, isTransferHeld, isTransferReleased, classifyTransfer
} = require("../financial-lifecycle");

test("refund cannot start while another refund is pending or unknown", () => {
  for (const status of ["initiating", "pending", "processed", "unknown"]) {
    assert.equal(canStartRefund({refund:{status}}), false, status);
  }
});

test("refund cannot start while payout exists or requires reconciliation", () => {
  for (const status of ["creating", "hold_created", "releasing", "released", "settled", "unknown"]) {
    assert.equal(canStartRefund({payout:{status}}), false, status);
  }
});

test("refund can be retried only after a definite failure and released/reversed payout state", () => {
  assert.equal(canStartRefund({refund:{status:"failed"}, payout:{status:"reversed"}, lock:{state:"refund_failed"}}), true);
  assert.equal(canStartRefund({refund:{status:"unknown"}, lock:{state:"refund_unknown"}}), false);
});

test("payout cannot start while refund is pending, processed or unknown", () => {
  for (const status of ["initiating", "pending", "processed", "unknown"]) {
    assert.equal(canStartPayout({refund:{status}}), false, status);
  }
});

test("payout cannot be started a second time while a transfer exists", () => {
  for (const status of ["creating", "hold_created", "releasing", "released", "settled", "unknown"]) {
    assert.equal(canStartPayout({payout:{status}}), false, status);
  }
});

test("payout requires exactly two participant confirmations and completed status", () => {
  assert.equal(isMeetingFullyConfirmed({status:"completed",members:["a","b"],completionConfirmations:{a:true,b:true}}), true);
  assert.equal(isMeetingFullyConfirmed({status:"completed",members:["a","b"],completionConfirmations:{a:true}}), false);
  assert.equal(isMeetingFullyConfirmed({status:"active",members:["a","b"],completionConfirmations:{a:true,b:true}}), false);
  assert.equal(isMeetingFullyConfirmed({status:"completed",members:["a"],completionConfirmations:{a:true}}), false);
});

test("provider transfer must confirm hold and release states explicitly", () => {
  assert.equal(isTransferHeld({on_hold:true,settlement_status:"on_hold"}), true);
  assert.equal(isTransferHeld({on_hold:true,settlement_status:"pending"}), false);
  assert.equal(isTransferHeld({on_hold:false,settlement_status:"on_hold"}), false);
  assert.equal(isTransferReleased({on_hold:false,settlement_status:"pending"}), true);
  assert.equal(isTransferReleased({on_hold:false,settlement_status:"unknown"}), false);
  assert.equal(isTransferReleased({on_hold:true}), false);
});

test("provider transfer reconciliation accepts only explicit terminal hold/release states", () => {
  assert.equal(classifyTransfer({id:"trf_1",status:"pending",on_hold:true,settlement_status:"on_hold"}), "hold_created");
  assert.equal(classifyTransfer({id:"trf_1",status:"processed",on_hold:false,settlement_status:"pending"}), "released");
  assert.equal(classifyTransfer({id:"trf_1",status:"processed",on_hold:false,settlement_status:"settled"}), "released");
  assert.equal(classifyTransfer({id:"trf_1",status:"failed",on_hold:false,settlement_status:"pending"}), "failed");
  assert.equal(classifyTransfer({id:"trf_1",status:"reversed",on_hold:false,settlement_status:"pending"}), "reversed");
  assert.equal(classifyTransfer({id:"trf_1",status:"pending",on_hold:true,settlement_status:"pending"}), "unknown");
  assert.equal(classifyTransfer(null), "unknown");
});
