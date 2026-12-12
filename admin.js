import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import { getAuth, onAuthStateChanged, getIdTokenResult, signOut } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app-check.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-functions.js";
import { firebaseConfig } from "./firebase-config.js";
import { recaptchaEnterpriseSiteKey } from "./app-check-config.js";

// Admin UI entry point: all privileged reads and writes are server-authorized callable operations.
const statusEl = document.getElementById("status");
const dashboard = document.getElementById("dashboard");
const refreshButton = document.getElementById("refresh");
const signoutButton = document.getElementById("signout");
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const functions = getFunctions(app, "asia-south1");
let overviewCall;
let reviewCall;
let documentUrlCall;
let auditCall;
let bookingsCall;
let sosUpdateCall;
let reportModerationCall;
let financeStatusCall;
let refundCall;
let refundRefreshCall;
let payoutHoldCall;
let payoutRefreshCall;
let payoutReleaseCall;
let setAdminRoleCall;
let isSuperAdmin = false;
let currentUser = null;

function status(message, kind = "") {
  statusEl.textContent = message;
  statusEl.className = "admin-status" + (kind ? " " + kind : "");
}
function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined && text !== null) el.textContent = String(text);
  if (className) el.className = className;
  return el;
}
function clear(el) { el.replaceChildren(); }
function when(value) {
  if (!value) return "Date unavailable";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "Date unavailable" : d.toLocaleString();
}
function empty(list, message) { list.append(node("p", message, "empty")); }

function renderVerifications(items) {
  const list = document.getElementById("verification-list");
  clear(list);
  if (!items?.length) return empty(list, "No pending identity reviews.");
  for (const item of items) {
    const card = node("article", null, "admin-item");
    card.append(node("strong", "User: " + item.userId));
    card.append(node("p", "Document: " + (item.documentType || "Not specified")));
    card.append(node("p", "Country: " + (item.country || "Not specified")));
    card.append(node("p", "Submitted: " + when(item.submittedAt)));
    const actions = node("div", null, "admin-item-actions");
    const view = node("button", "View private document", "admin-btn secondary");
    view.type = "button";
    view.addEventListener("click", async () => {
      view.disabled = true;
      try {
        const result = await documentUrlCall({userId:item.userId});
        if (!result.data?.url) throw new Error("Secure document link was not returned.");
        window.open(result.data.url, "_blank", "noopener,noreferrer");
      } catch (error) { status(error.message || "Could not open private document.", "error"); }
      finally { view.disabled = false; }
    });
    const approve = node("button", "Approve", "admin-btn");
    approve.type = "button";
    approve.addEventListener("click", () => decide(item.userId, "approve", approve, reject));
    const reject = node("button", "Reject", "admin-btn danger");
    reject.type = "button";
    reject.addEventListener("click", () => decide(item.userId, "reject", reject, approve));
    actions.append(view, approve, reject);
    card.append(actions);
    list.append(card);
  }
}
async function decide(userId, decision, active, other) {
  const note = window.prompt("Optional review note (do not include sensitive document numbers):", "") || "";
  if (!window.confirm("Confirm " + decision + " identity verification for this user?")) return;
  active.disabled = true; other.disabled = true;
  try {
    await reviewCall({userId, decision, reviewNote:note.slice(0,500)});
    status("Identity review saved. Refreshing the administrator queue…", "ok");
    await loadDashboard();
  } catch (error) {
    status(error.message || "Identity review could not be saved.", "error");
    active.disabled = false; other.disabled = false;
  }
}
function renderReports(items) {
  const list = document.getElementById("reports-list"); clear(list);
  if (!items?.length) return empty(list, "No reports are currently recorded.");
  for (const item of items) {
    const card = node("article", null, "admin-item");
    card.append(node("strong", "Report: " + item.reportId));
    card.append(node("p", "From: " + (item.by || "Unknown") + " · Reported user: " + (item.reported || "Unknown")));
    card.append(node("p", "Reason: " + (item.reason || "Not supplied")));
    card.append(node("p", "Received: " + when(item.createdAt)));
    card.append(node("p", "Moderation status: " + (item.moderationStatus || "pending")));
    const actions = node("div", null, "admin-item-actions");
    for (const decision of ["reviewed", "actioned", "dismissed"]) {
      const button = node("button", decision[0].toUpperCase() + decision.slice(1),
        "admin-btn " + (decision === "dismissed" ? "danger" : "secondary"));
      button.type = "button";
      button.disabled = ["reviewed", "actioned", "dismissed"].includes(item.moderationStatus);
      button.addEventListener("click", async () => {
        const note = window.prompt("Optional moderation note:", "") || "";
        if (!window.confirm("Confirm report decision: " + decision + "?")) return;
        button.disabled = true;
        try {
          await reportModerationCall({reportId:item.reportId,decision,note:note.slice(0,500)});
          status("Report moderation decision saved and audited.", "ok");
          await loadDashboard();
        } catch(error) {
          status(error.message || "Report moderation failed.", "error");
          button.disabled = false;
        }
      });
      actions.append(button);
    }
    card.append(actions);
    list.append(card);
  }
}
function renderSos(items) {
  const list = document.getElementById("sos-list"); clear(list);
  if (!items?.length) return empty(list, "No open SOS events.");
  for (const item of items) {
    const card = node("article", null, "admin-item");
    card.append(node("strong", "SOS event: " + item.eventId));
    card.append(node("p", "User: " + (item.uid || "Unknown") + " · Status: " + item.status));
    card.append(node("p", "External alert delivery: " + item.notificationDelivery));
    card.append(node("p", "Received: " + when(item.createdAt)));
    const actions = node("div", null, "admin-item-actions");
    for (const state of ["acknowledged", "resolved"]) {
      const button = node("button", state === "acknowledged" ? "Acknowledge case" : "Mark resolved",
        "admin-btn " + (state === "resolved" ? "danger" : "secondary"));
      button.type = "button";
      button.disabled = item.status === "resolved";
      button.addEventListener("click", async () => {
        const note = window.prompt("Optional case note:", "") || "";
        if (!window.confirm("Confirm SOS case status: " + state + "? This does not send an SMS, phone call or push alert.")) return;
        button.disabled = true;
        try {
          await sosUpdateCall({eventId:item.eventId,status:state,note:note.slice(0,500)});
          status("SOS case updated and audit entry recorded. External alert delivery is not implied.", "ok");
          await loadDashboard();
        } catch(error) {
          status(error.message || "SOS case update failed.", "error");
          button.disabled = false;
        }
      });
      actions.append(button);
    }
    card.append(actions);
    list.append(card);
  }
}
function renderBookings(items) {
  const list = document.getElementById("bookings-list"); clear(list);
  if (!items?.length) return empty(list, "No bookings have been recorded.");
  for (const item of items) {
    const card = node("article", null, "admin-item");
    card.append(node("strong", "Booking: " + item.bookingId));
    card.append(node("p", "Status: " + item.status + " · Duration: " + (item.durationMinutes ?? "—") + " minutes"));
    card.append(node("p", "Participants: " + (item.members || []).join(", ")));
    card.append(node("p", "Created: " + when(item.createdAt)));
    const actions = node("div", null, "admin-item-actions");
    const statusButton = node("button", "Load financial status", "admin-btn secondary");
    statusButton.type = "button";
    statusButton.addEventListener("click", async () => {
      statusButton.disabled = true;
      try {
        const result = await financeStatusCall({bookingId:item.bookingId});
        const data = result.data || {};
        const summary = "Payment: " + data.paymentStatus + " · Refund: " + data.refundStatus +
          " · Payout: " + data.payoutStatus + " · Lock: " + data.financialLock +
          " · Reconciliation required: " + data.reconciliationRequired;
        card.append(node("p", summary));
        card.append(node("p", "Amount: " + (data.amount ?? "—") + " " + (data.currency || "") +
          " · Meeting: " + data.meetingStatus + " · Confirmations: " + data.completionConfirmations));
      } catch(error) { status(error.message || "Financial status unavailable.", "error"); }
      finally { statusButton.disabled = false; }
    });
    actions.append(statusButton);
    for (const [action,label,callable] of [
      ["refund","Create refund",refundCall],
      ["refundRefresh","Refresh refund",refundRefreshCall],
      ["hold","Create payout hold",payoutHoldCall],
      ["payoutRefresh","Refresh payout",payoutRefreshCall],
      ["release","Release payout",payoutReleaseCall]
    ]) {
      const button = node("button", label, "admin-btn " + (action === "refund" || action === "release" ? "danger" : "secondary"));
      button.type = "button";
      button.dataset.bookingId = item.bookingId;
      button.addEventListener("click", () => runFinanceAction(button, action, label));
      actions.append(button);
    }
    card.append(actions);
    list.append(card);
  }
}
function renderAudit(items) {
  const list = document.getElementById("audit-list"); clear(list);
  if (!items?.length) return empty(list, "No administrator audit entries are recorded.");
  for (const item of items) {
    const card = node("article", null, "admin-item");
    card.append(node("strong", item.action));
    card.append(node("p", "Admin: " + (item.adminUid || "Unknown") + " · Target: " +
      (item.targetUserId || item.bookingId || item.targetEventId || item.reportId || "—")));
    card.append(node("p", "Time: " + when(item.createdAt)));
    list.append(card);
  }
}

async function loadDashboard() {
  if (!currentUser) return;
  refreshButton.disabled = true;
  status("Loading secure administrator data…");
  try {
    const result = await overviewCall({});
    const data = result.data || {};
    const [bookingsResult, auditResult] = await Promise.all([bookingsCall({}), auditCall({})]);
    document.getElementById("pending-count").textContent = data.counts?.pendingVerifications ?? "—";
    document.getElementById("reports-count").textContent = data.counts?.reports ?? "—";
    document.getElementById("sos-count").textContent = data.counts?.openSosEvents ?? "—";
    renderVerifications(data.verificationQueue || []);
    renderReports(data.reports || []);
    renderSos(data.sosEvents || []);
    renderBookings(bookingsResult.data?.bookings || []);
    renderAudit(auditResult.data?.logs || []);
    dashboard.classList.remove("hidden");
    status("Secure administrator session active. Review decisions are recorded by Firebase.", "ok");
  } catch (error) {
    dashboard.classList.add("hidden");
    status(error.message || "Administrator data could not be loaded.", "error");
  } finally { refreshButton.disabled = false; }
}

try {
  initializeAppCheck(app, {
    provider: new ReCaptchaEnterpriseProvider(recaptchaEnterpriseSiteKey),
    isTokenAutoRefreshEnabled: true
  });
  overviewCall = httpsCallable(functions, "getTempoyaAdminOverview");
  setAdminRoleCall = httpsCallable(functions, "setTempoyaAdminRole");
  reviewCall = httpsCallable(functions, "reviewTempoyaIdentityVerification");
  documentUrlCall = httpsCallable(functions, "getTempoyaIdentityDocumentUrl");
  auditCall = httpsCallable(functions, "getTempoyaAdminAuditLogs");
  bookingsCall = httpsCallable(functions, "getTempoyaAdminBookings");
  sosUpdateCall = httpsCallable(functions, "updateTempoyaSosCase");
  reportModerationCall = httpsCallable(functions, "moderateTempoyaReport");
  financeStatusCall = httpsCallable(functions, "getTempoyaAdminFinancialStatus");
  refundCall = httpsCallable(functions, "createTempoyaBookingRefund");
  refundRefreshCall = httpsCallable(functions, "refreshTempoyaBookingRefund");
  payoutHoldCall = httpsCallable(functions, "createTempoyaBookingPayoutHold");
  payoutRefreshCall = httpsCallable(functions, "refreshTempoyaBookingPayout");
  payoutReleaseCall = httpsCallable(functions, "releaseTempoyaBookingPayoutHold");
  onAuthStateChanged(auth, async user => {
    currentUser = user;
    signoutButton.hidden = !user;
    if (!user) {
      dashboard.classList.add("hidden");
      refreshButton.disabled = true;
      status("Sign in with an authorized administrator account from the TEMPOYA website, then reopen this page.", "error");
      return;
    }
    try {
      const token = await getIdTokenResult(user, true);
      if (token.claims.admin !== true && token.claims.role !== "admin") {
        dashboard.classList.add("hidden");
        refreshButton.disabled = true;
        status("Access denied. This Firebase account does not have the administrator custom claim.", "error");
        return;
      }
      isSuperAdmin = token.claims.superAdmin === true;
      document.getElementById("role-management").classList.toggle("hidden", !isSuperAdmin);
      refreshButton.disabled = false;
      await loadDashboard();
    } catch (error) {
      dashboard.classList.add("hidden");
      status(error.message || "Could not verify administrator access.", "error");
    }
  });
} catch (error) {
  status(error.message || "Secure administrator setup failed. Check Firebase App Check configuration.", "error");
}
refreshButton.addEventListener("click", loadDashboard);
async function changeAdminRole(enabled) {
  if (!isSuperAdmin) return status("Super-admin permission is required.", "error");
  const targetUid = document.getElementById("admin-target-uid").value.trim();
  if (!targetUid) return status("Enter the Firebase User UID.", "error");
  if (!window.confirm((enabled ? "Grant" : "Revoke") + " administrator access for " + targetUid + "?")) return;
  const buttons = [document.getElementById("grant-admin"), document.getElementById("revoke-admin")];
  buttons.forEach(button => button.disabled = true);
  try {
    await setAdminRoleCall({targetUid, enabled});
    status("Administrator role updated and audit entry recorded. The target user must refresh their ID token.", "ok");
    document.getElementById("admin-target-uid").value = "";
    await loadDashboard();
  } catch(error) {
    status(error.message || "Administrator role update failed.", "error");
  } finally { buttons.forEach(button => button.disabled = false); }
}
document.getElementById("grant-admin").addEventListener("click", () => changeAdminRole(true));
document.getElementById("revoke-admin").addEventListener("click", () => changeAdminRole(false));
signoutButton.addEventListener("click", async () => {
  await signOut(auth);
  dashboard.classList.add("hidden");
  status("Signed out.");
});
