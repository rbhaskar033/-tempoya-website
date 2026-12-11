"use strict";

const REFUND_IN_PROGRESS = new Set(["initiating", "pending", "processed", "unknown"]);
const PAYOUT_IN_PROGRESS = new Set(["creating", "hold_created", "releasing", "released", "settled", "unknown"]);

function canStartRefund({ refund, payout, lock }) {
  if (refund && !["failed", "provider_rejected"].includes(refund.status)) return false;
  if (payout && !["failed", "reversed"].includes(payout.status)) return false;
  if (lock && lock.state !== "refund_failed") return false;
  return true;
}

function canStartPayout({ refund, payout, lock }) {
  if (payout && PAYOUT_IN_PROGRESS.has(payout.status)) return false;
  if (refund && !["failed", "provider_rejected"].includes(refund.status)) return false;
  if (lock && lock.state !== "refund_failed") return false;
  return true;
}

function isMeetingFullyConfirmed(session) {
  return !!session && session.status === "completed" &&
    Array.isArray(session.members) && session.members.length === 2 &&
    session.members.every(uid => session.completionConfirmations?.[uid] === true);
}

function isTransferHeld(transfer) {
  return !!transfer && transfer.on_hold === true && transfer.settlement_status === "on_hold";
}

function isTransferReleased(transfer) {
  return !!transfer && transfer.on_hold === false &&
    ["pending", "settled"].includes(transfer.settlement_status);
}

function classifyTransfer(transfer) {
  if (!transfer || !transfer.id) return "unknown";
  if (transfer.status === "failed") return "failed";
  if (transfer.status === "reversed") return "reversed";
  if (isTransferHeld(transfer)) return "hold_created";
  if (isTransferReleased(transfer)) return "released";
  return "unknown";
}

module.exports = { canStartRefund, canStartPayout, isMeetingFullyConfirmed, isTransferHeld, isTransferReleased, classifyTransfer };
