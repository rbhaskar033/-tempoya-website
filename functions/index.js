const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const crypto = require("crypto");
const { canStartRefund, canStartPayout, isMeetingFullyConfirmed, isTransferHeld, isTransferReleased, classifyTransfer } = require("./financial-lifecycle");

initializeApp();
const db = getFirestore();
function requireAuth(request) {
  if (!request.auth || !request.auth.uid) throw new HttpsError("unauthenticated", "Please sign in first.");
  return request.auth.uid;
}

// Global launch gate: all real payment collection and verification remain disabled
// until the complete security and end-to-end launch review is approved.
const TEMPOYA_LIVE_PAYMENTS_ENABLED = false;
function requirePaymentsEnabled() {
  if (!TEMPOYA_LIVE_PAYMENTS_ENABLED) {
    throw new HttpsError("failed-precondition", "TEMPOYA payments are temporarily disabled pending final security approval.");
  }
}

const { GoogleAuth } = require("google-auth-library");
const RECAPTCHA_ENTERPRISE_SITE_KEY = "6LfdwhluAAAAAC0hcyt2TgXk5or3JNDrEQxATrMH";
function isAllowedFraudDefenseHostname(hostname) {
  const normalized = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  return normalized === "tempoya.app" || normalized.endsWith(".tempoya.app") ||
    normalized === "tempoya.com" || normalized.endsWith(".tempoya.com");
}
const recaptchaGoogleAuth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });

async function verifyFraudDefenseToken(token, expectedAction, request) {
  if (typeof token !== "string" || token.length < 20 || token.length > 8192) {
    throw new HttpsError("invalid-argument", "A fresh Fraud Defense token is required.");
  }
  let accessToken;
  try {
    const client = await recaptchaGoogleAuth.getClient();
    const tokenResult = await client.getAccessToken();
    accessToken = typeof tokenResult === "string" ? tokenResult : tokenResult?.token;
  } catch (error) {
    console.error("Fraud Defense Google authentication failed", error.message);
    throw new HttpsError("failed-precondition", "Fraud Defense backend authentication is not configured. Grant the reCAPTCHA Enterprise Agent role to the Functions runtime service account.");
  }
  if (!accessToken) throw new HttpsError("failed-precondition", "Fraud Defense could not obtain backend credentials.");

  let response;
  try {
    response = await fetch("https://recaptchaenterprise.googleapis.com/v1/projects/tempoya/assessments", {
      method: "POST",
      headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" },
      body: JSON.stringify({ event: {
        token, siteKey: RECAPTCHA_ENTERPRISE_SITE_KEY, expectedAction,
        userAgent: request.rawRequest?.headers?.["user-agent"] || ""
      } })
    });
  } catch (error) {
    console.error("Fraud Defense assessment request failed", error.message);
    throw new HttpsError("unavailable", "Fraud Defense could not be reached. Please retry shortly.");
  }
  const assessment = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Fraud Defense assessment API error", response.status, assessment.error?.status || "unknown");
    throw new HttpsError("failed-precondition", "Google Cloud Fraud Defense assessment failed. Check the reCAPTCHA Enterprise API and Functions runtime service-account permission.");
  }
  const properties = assessment.tokenProperties || {};
  if (properties.valid !== true) {
    console.warn("Fraud Defense rejected token", properties.invalidReason || "invalid");
    throw new HttpsError("permission-denied", "Fraud Defense rejected the security token. Refresh the page and try again.");
  }
  if (!isAllowedFraudDefenseHostname(properties.hostname)) {
    console.warn("Fraud Defense hostname mismatch", properties.hostname || "missing");
    throw new HttpsError("permission-denied", "Fraud Defense token came from an unapproved website domain.");
  }
  if (properties.action !== expectedAction) {
    console.warn("Fraud Defense action mismatch", properties.action || "missing", expectedAction);
    throw new HttpsError("permission-denied", "Fraud Defense action did not match the requested operation.");
  }
  return { score: assessment.riskAnalysis?.score ?? null };
}


// No-payment diagnostic: confirms Auth + App Check + reCAPTCHA Enterprise assessment.
// Requires a signed-in user and valid Firebase App Check token; never creates a Razorpay order.
exports.diagnoseFraudDefense = onCall(
  { region:"asia-south1", invoker:"public", enforceAppCheck:true },
  async request => {
    requireAuth(request);
    try {
      const result = await verifyFraudDefenseToken(request.data?.recaptchaToken, "backend_diagnostic", request);
      return { ok:true, stage:"assessment", score:result.score, message:"Google reCAPTCHA Enterprise assessment succeeded." };
    } catch (error) {
      console.error("TEMPOYA no-payment diagnostic failed", error.code || "unknown", error.message || "");
      return {
        ok:false,
        stage:"assessment",
        code:error.code || "unknown",
        message:error.message || "Fraud Defense assessment failed."
      };
    }
  }
);

// Razorpay verification checkout. Secrets must be configured in Firebase before deployment.
// Razorpay/account approval and international-currency support are controlled by Razorpay.
const RAZORPAY_KEY_ID = defineSecret("RAZORPAY_KEY_ID");
const RAZORPAY_KEY_SECRET = defineSecret("RAZORPAY_KEY_SECRET");
const RAZORPAY_FEES = {
  IN:{country:"India",currency:"INR",amount:100}, US:{country:"United States",currency:"USD",amount:100},
  CA:{country:"Canada",currency:"CAD",amount:100}, GB:{country:"United Kingdom",currency:"GBP",amount:100},
  AU:{country:"Australia",currency:"AUD",amount:100}, NZ:{country:"New Zealand",currency:"NZD",amount:100},
  SG:{country:"Singapore",currency:"SGD",amount:100}, AE:{country:"United Arab Emirates",currency:"AED",amount:100},
  SA:{country:"Saudi Arabia",currency:"SAR",amount:100}, QA:{country:"Qatar",currency:"QAR",amount:100},
  DE:{country:"Germany",currency:"EUR",amount:100}, FR:{country:"France",currency:"EUR",amount:100},
  IT:{country:"Italy",currency:"EUR",amount:100}, ES:{country:"Spain",currency:"EUR",amount:100},
  NL:{country:"Netherlands",currency:"EUR",amount:100}, IE:{country:"Ireland",currency:"EUR",amount:100},
  JP:{country:"Japan",currency:"JPY",amount:1}, KR:{country:"South Korea",currency:"KRW",amount:1},
  MY:{country:"Malaysia",currency:"MYR",amount:100}, TH:{country:"Thailand",currency:"THB",amount:100},
  ID:{country:"Indonesia",currency:"IDR",amount:1}, PH:{country:"Philippines",currency:"PHP",amount:100}
};
function razorpayAuth() {
  return "Basic " + Buffer.from(RAZORPAY_KEY_ID.value() + ":" + RAZORPAY_KEY_SECRET.value()).toString("base64");
}
async function razorpayRequest(path, options = {}) {
  const response = await fetch("https://api.razorpay.com/v1" + path, {
    ...options, headers: { Authorization: razorpayAuth(), "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Razorpay API error", response.status, body.error?.code || "unknown");
    throw new HttpsError("failed-precondition", "Razorpay checkout is not enabled for this account/currency yet. No account was verified.");
  }
  return body;
}

exports.createRazorpayVerificationOrder = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    requirePaymentsEnabled();
    const uid = requireAuth(request);
    await verifyFraudDefenseToken(request.data?.recaptchaToken, "verification_checkout", request);
    const countryCode = String(request.data?.countryCode || "").toUpperCase();
    const fee = RAZORPAY_FEES[countryCode];
    if (!fee) throw new HttpsError("invalid-argument","Unsupported country.");
    const userRef = db.doc("users/" + uid), paymentRef = db.doc("verificationPayments/" + uid);
    const [userSnap,paymentSnap] = await Promise.all([userRef.get(),paymentRef.get()]);
    if (!userSnap.exists) throw new HttpsError("failed-precondition","Save your profile first.");
    const user=userSnap.data();
    if (!user.displayName || !Number.isInteger(user.age) || user.age<18 || user.country!==fee.country)
      throw new HttpsError("failed-precondition","Your saved adult profile country must match the selected country.");
    if (user.verificationFeePaid===true || user.verificationStatus==="verified" ||
        (paymentSnap.exists && paymentSnap.data().status==="paid"))
      throw new HttpsError("already-exists","This account has already paid the one-time verification fee.");
    const attemptId=crypto.randomUUID();
    await db.runTransaction(async tx=>{
      const snap=await tx.get(paymentRef);
      if(snap.exists && snap.data().status==="paid") throw new HttpsError("already-exists","Verification fee already paid.");
      if(snap.exists && ["creating","pending"].includes(snap.data().status) &&
        snap.data().provider==="razorpay" && snap.data().createdAt?.toMillis?.()>Date.now()-30*60*1000)
        throw new HttpsError("aborted","A verification checkout is already pending. Wait 30 minutes before creating another.");
      tx.set(paymentRef,{uid,countryCode,currency:fee.currency,amount:fee.amount,status:"creating",
        attemptId,provider:"razorpay",purpose:"account_verification_one_time",createdAt:Timestamp.now()});
    });
    try {
      const order=await razorpayRequest("/orders",{method:"POST",body:JSON.stringify({
        amount:fee.amount,currency:fee.currency,receipt:"tv_"+uid.slice(0,18)+"_"+attemptId.slice(0,8),
        notes:{uid,countryCode,attemptId,purpose:"account_verification_one_time"}
      })});
      await paymentRef.set({uid,countryCode,currency:fee.currency,amount:fee.amount,status:"pending",
        provider:"razorpay",razorpayOrderId:order.id,attemptId,purpose:"account_verification_one_time",
        createdAt:Timestamp.now()},{merge:true});
      return {keyId:RAZORPAY_KEY_ID.value(),orderId:order.id,amount:fee.amount,currency:fee.currency,
        businessName:"TEMPOYA",description:"One-time account verification",prefill:{name:user.displayName,email:user.email||undefined,contact:user.phoneNumber||undefined}};
    } catch(error) {
      await paymentRef.set({status:"checkout_creation_failed",updatedAt:Timestamp.now()},{merge:true});
      if(error instanceof HttpsError) throw error;
      console.error("Razorpay order creation failed",error.message);
      throw new HttpsError("internal","Could not create Razorpay order. No account was verified.");
    }
  }
);

exports.verifyRazorpayVerificationPayment = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    requirePaymentsEnabled();
    const uid=requireAuth(request);
    await verifyFraudDefenseToken(request.data?.recaptchaToken, "verification_payment", request);
    const orderId=String(request.data?.razorpay_order_id||"");
    const paymentId=String(request.data?.razorpay_payment_id||"");
    const signature=String(request.data?.razorpay_signature||"");
    if(!orderId||!paymentId||!signature) throw new HttpsError("invalid-argument","Missing Razorpay payment details.");
    const expected=crypto.createHmac("sha256",RAZORPAY_KEY_SECRET.value()).update(orderId+"|"+paymentId).digest("hex");
    const a=Buffer.from(expected),b=Buffer.from(signature);
    if(a.length!==b.length||!crypto.timingSafeEqual(a,b)) throw new HttpsError("permission-denied","Payment signature is invalid.");
    const paymentRef=db.doc("verificationPayments/"+uid),userRef=db.doc("users/"+uid);
    const [pSnap,uSnap]=await Promise.all([paymentRef.get(),userRef.get()]);
    if(!pSnap.exists||!uSnap.exists) throw new HttpsError("failed-precondition","No matching verification order was found.");
    const p=pSnap.data(),u=uSnap.data();
    if(p.provider!=="razorpay"||p.razorpayOrderId!==orderId||p.uid!==uid||
       p.purpose!=="account_verification_one_time") throw new HttpsError("permission-denied","Order does not match this account.");
    if(p.status==="paid") return {verified:true,alreadyPaid:true};
    const payment=await razorpayRequest("/payments/"+encodeURIComponent(paymentId));
    if(payment.order_id!==orderId||payment.status!=="captured"||payment.amount!==p.amount||
       String(payment.currency).toUpperCase()!==String(p.currency).toUpperCase())
      throw new HttpsError("failed-precondition","Razorpay has not confirmed a captured payment matching this order.");
    await db.runTransaction(async tx=>{
      const [freshP,freshU]=await Promise.all([tx.get(paymentRef),tx.get(userRef)]);
      if(!freshP.exists||!freshU.exists) throw new HttpsError("not-found","Account or payment record not found.");
      const fp=freshP.data(),fu=freshU.data();
      if(fp.status==="paid") return;
      if(fp.razorpayOrderId!==orderId||fp.attemptId!==p.attemptId) throw new HttpsError("aborted","Payment attempt changed.");
      if(fu.verificationFeePaid===true||fu.verificationStatus==="verified") {
        tx.set(paymentRef,{status:"paid",razorpayPaymentId:paymentId,updatedAt:Timestamp.now()},{merge:true});
        return;
      }
      tx.set(paymentRef,{status:"paid",razorpayPaymentId:paymentId,paidAt:Timestamp.now(),updatedAt:Timestamp.now()},{merge:true});
      tx.set(userRef,{verificationFeePaid:true,verificationFeePaidAt:Timestamp.now(),
        verificationFeeCountry:fp.countryCode,verificationFeeCurrency:fp.currency,
        verificationStatus:"payment_received_pending_review",updatedAt:FieldValue.serverTimestamp()},{merge:true});
    });
    return {verified:true,alreadyPaid:false};
  }
);

// Booking checkout uses the server-side final tariff table; clients cannot choose an amount.
// Captured payments are recorded as paid. This is NOT escrow, split settlement or a hold/release service.
const BOOKING_COUNTRY_CODES = {
  "India":"IN","United States":"US","Canada":"CA","United Kingdom":"GB","Australia":"AU",
  "New Zealand":"NZ","Singapore":"SG","United Arab Emirates":"AE","Saudi Arabia":"SA","Qatar":"QA",
  "Germany":"DE","France":"FR","Italy":"IT","Spain":"ES","Netherlands":"NL","Ireland":"IE",
  "Japan":"JP","South Korea":"KR","Malaysia":"MY","Thailand":"TH","Indonesia":"ID","Philippines":"PH"
};
const BOOKING_CURRENCIES = {
  IN:"INR",US:"USD",CA:"CAD",GB:"GBP",AU:"AUD",NZ:"NZD",SG:"SGD",AE:"AED",SA:"SAR",QA:"QAR",
  DE:"EUR",FR:"EUR",IT:"EUR",ES:"EUR",NL:"EUR",IE:"EUR",JP:"JPY",KR:"KRW",MY:"MYR",TH:"THB",ID:"IDR",PH:"PHP"
};
const BOOKING_TARIFFS = {
  IN:{
    Basic:{"15":99,"30":199,"60":299,"120":499,"180":699},
    Standard:{"15":299,"30":499,"60":699,"120":999,"180":1299},
    Premium:{"15":599,"30":999,"60":1299,"120":1799,"180":2299}
  },
  INTERNATIONAL:{
    Basic:{"15":3,"30":5,"60":7,"120":9,"180":11},
    Standard:{"15":6,"30":8,"60":10,"120":12,"180":14},
    Premium:{"15":9,"30":10,"60":12,"120":14,"180":16}
  }
};
const ZERO_DECIMAL_CURRENCIES = new Set(["JPY","KRW","IDR"]);
function bookingMinorUnits(amount,currency) {
  return Math.round(amount * (ZERO_DECIMAL_CURRENCIES.has(currency) ? 1 : 100));
}

exports.createRazorpayBookingOrder = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    requirePaymentsEnabled();
    const uid=requireAuth(request);
    await verifyFraudDefenseToken(request.data?.recaptchaToken, "booking_checkout", request);
    const bookingId=String(request.data?.bookingId||"").trim();
    const tier=String(request.data?.tier||"");
    if(!bookingId || bookingId.length>150 || !["Basic","Standard","Premium"].includes(tier))
      throw new HttpsError("invalid-argument","Choose a valid booking and tariff tier.");
    const bookingRef=db.doc("bookings/"+bookingId);
    const bookingSnap=await bookingRef.get();
    if(!bookingSnap.exists) throw new HttpsError("not-found","Booking not found.");
    const booking=bookingSnap.data();
    if(booking.requesterId!==uid || !Array.isArray(booking.members) || !booking.members.includes(uid))
      throw new HttpsError("permission-denied","Only the booking requester can pay.");
    if(booking.status!=="accepted") throw new HttpsError("failed-precondition","Both people must accept the booking before payment.");
    if(![15,30,60,120,180].includes(booking.durationMinutes))
      throw new HttpsError("failed-precondition","Booking duration is invalid.");
    const userSnap=await db.doc("users/"+uid).get();
    if(!userSnap.exists) throw new HttpsError("failed-precondition","Save your profile first.");
    const countryCode=BOOKING_COUNTRY_CODES[String(userSnap.data().country||"")];
    const currency=BOOKING_CURRENCIES[countryCode];
    if(!countryCode||!currency) throw new HttpsError("failed-precondition","Your saved profile country is not supported.");
    const table=countryCode==="IN"?BOOKING_TARIFFS.IN:BOOKING_TARIFFS.INTERNATIONAL;
    const majorAmount=table[tier][String(booking.durationMinutes)];
    const amount=bookingMinorUnits(majorAmount,currency);
    const paymentRef=db.doc("bookingPayments/"+bookingId);
    const existing=await paymentRef.get();
    if(existing.exists && existing.data().status==="paid")
      throw new HttpsError("already-exists","This booking has already been paid.");
    if(existing.exists && ["creating","pending"].includes(existing.data().status) &&
       existing.data().createdAt?.toMillis?.()>Date.now()-30*60*1000)
      throw new HttpsError("aborted","A payment attempt is already pending. Check payment status before retrying.");
    const attemptId=crypto.randomUUID();
    await paymentRef.set({uid,bookingId,countryCode,currency,amount,tier,durationMinutes:booking.durationMinutes,
      status:"creating",provider:"razorpay",purpose:"booking",attemptId,createdAt:Timestamp.now()});
    try {
      const order=await razorpayRequest("/orders",{method:"POST",body:JSON.stringify({
        amount,currency,receipt:"tb_"+bookingId.slice(0,18)+"_"+attemptId.slice(0,8),
        notes:{uid,bookingId,countryCode,tier,durationMinutes:String(booking.durationMinutes),attemptId,purpose:"booking"}
      })});
      await paymentRef.set({status:"pending",razorpayOrderId:order.id,updatedAt:Timestamp.now()},{merge:true});
      return {keyId:RAZORPAY_KEY_ID.value(),orderId:order.id,amount,currency,
        businessName:"TEMPOYA",description:tier+" meeting booking ("+booking.durationMinutes+" min)"};
    } catch(error) {
      await paymentRef.set({status:"checkout_creation_failed",updatedAt:Timestamp.now()},{merge:true});
      if(error instanceof HttpsError) throw error;
      console.error("Razorpay booking order failed",error.message);
      throw new HttpsError("internal","Could not create the booking payment.");
    }
  }
);

exports.verifyRazorpayBookingPayment = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    requirePaymentsEnabled();
    const uid=requireAuth(request);
    await verifyFraudDefenseToken(request.data?.recaptchaToken, "booking_payment", request);
    const orderId=String(request.data?.razorpay_order_id||"");
    const paymentId=String(request.data?.razorpay_payment_id||"");
    const signature=String(request.data?.razorpay_signature||"");
    const bookingId=String(request.data?.bookingId||"");
    if(!orderId||!paymentId||!signature||!bookingId)
      throw new HttpsError("invalid-argument","Missing booking payment details.");
    const expected=crypto.createHmac("sha256",RAZORPAY_KEY_SECRET.value()).update(orderId+"|"+paymentId).digest("hex");
    const a=Buffer.from(expected),b=Buffer.from(signature);
    if(a.length!==b.length||!crypto.timingSafeEqual(a,b))
      throw new HttpsError("permission-denied","Payment signature is invalid.");
    const paymentRef=db.doc("bookingPayments/"+bookingId),bookingRef=db.doc("bookings/"+bookingId);
    const [pSnap,bSnap]=await Promise.all([paymentRef.get(),bookingRef.get()]);
    if(!pSnap.exists||!bSnap.exists) throw new HttpsError("not-found","Booking payment record not found.");
    const p=pSnap.data(),booking=bSnap.data();
    if(p.uid!==uid||p.bookingId!==bookingId||p.razorpayOrderId!==orderId||p.purpose!=="booking"||
       booking.requesterId!==uid||booking.status!=="accepted")
      throw new HttpsError("permission-denied","Payment does not match this accepted booking.");
    if(p.status==="paid") return {paid:true,alreadyPaid:true};
    const payment=await razorpayRequest("/payments/"+encodeURIComponent(paymentId));
    if(payment.order_id!==orderId||payment.status!=="captured"||payment.amount!==p.amount||
       String(payment.currency).toUpperCase()!==String(p.currency).toUpperCase())
      throw new HttpsError("failed-precondition","Razorpay has not confirmed a captured payment matching this booking.");
    await db.runTransaction(async tx=>{
      const [freshP,freshB]=await Promise.all([tx.get(paymentRef),tx.get(bookingRef)]);
      if(!freshP.exists||!freshB.exists) throw new HttpsError("not-found","Booking payment record not found.");
      const fp=freshP.data(),fb=freshB.data();
      if(fp.status==="paid") return;
      if(fp.razorpayOrderId!==orderId||fp.attemptId!==p.attemptId||fb.requesterId!==uid||fb.status!=="accepted")
        throw new HttpsError("aborted","Booking or payment attempt changed. Contact support before retrying.");
      tx.set(paymentRef,{status:"paid",razorpayPaymentId:paymentId,paidAt:Timestamp.now(),updatedAt:Timestamp.now()},{merge:true});
      tx.set(bookingRef,{paymentStatus:"paid",paymentProvider:"razorpay",paymentCurrency:fp.currency,
        paymentAmount:fp.amount,paymentTier:fp.tier,paidAt:Timestamp.now(),updatedAt:FieldValue.serverTimestamp()},{merge:true});
    });
    return {paid:true,alreadyPaid:false};
  }
);


// -----------------------------------------------------------------------------
// Booking completion, refunds and Razorpay Route settlement controls.
// Route is a regulated marketplace feature, not an escrow account. The payout
// amount and linked-account mapping must be provisioned by trusted finance/admin
// operations; this code never guesses a commission or recipient bank account.
// -----------------------------------------------------------------------------
function requireTempoyaFinanceAdmin(request) {
  const uid = requireAuth(request);
  const claims = request.auth?.token || {};
  if (claims.admin !== true && claims.role !== "admin") {
    throw new HttpsError("permission-denied", "Finance administrator access is required.");
  }
  return uid;
}

exports.getTempoyaBookingFinancialStatus = onCall(
  { region:"asia-south1", invoker:"public", enforceAppCheck:true },
  async request => {
    const uid = requireAuth(request);
    const bookingId = String(request.data?.bookingId || "").trim();
    if (!bookingId || bookingId.length > 150) throw new HttpsError("invalid-argument","A valid booking is required.");
    const bookingRef = db.doc("bookings/" + bookingId);
    const [bookingSnap, sessionSnap, paymentSnap, refundSnap, payoutSnap] = await Promise.all([
      bookingRef.get(), db.doc("meetingSessions/" + bookingId).get(),
      db.doc("bookingPayments/" + bookingId).get(), db.doc("bookingRefunds/" + bookingId).get(),
      db.doc("bookingPayouts/" + bookingId).get()
    ]);
    if (!bookingSnap.exists) throw new HttpsError("not-found","Booking not found.");
    const booking = bookingSnap.data();
    if (!Array.isArray(booking.members) || !booking.members.includes(uid)) {
      throw new HttpsError("permission-denied","Only booking participants can view its financial status.");
    }
    const session = sessionSnap.exists ? sessionSnap.data() : {};
    const payment = paymentSnap.exists ? paymentSnap.data() : {};
    const refund = refundSnap.exists ? refundSnap.data() : {};
    const payout = payoutSnap.exists ? payoutSnap.data() : {};
    return {
      bookingId,
      meetingStatus: session.status || booking.meetingStatus || "not_started",
      completionConfirmations: Object.keys(session.completionConfirmations || {}).filter(id => session.completionConfirmations[id] === true).length,
      paymentStatus: payment.status || "not_paid",
      currency: payment.currency || null,
      amount: payment.amount ?? null,
      refundStatus: refund.status || "none",
      refundAmount: refund.amount ?? null,
      payoutStatus: payout.status || "not_configured",
      payoutCurrency: payout.currency || null
    };
  }
);

exports.createTempoyaBookingRefund = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    const adminUid = requireTempoyaFinanceAdmin(request);
    const bookingId = String(request.data?.bookingId || "").trim();
    const reason = String(request.data?.reason || "").trim().slice(0,300);
    if (!bookingId || bookingId.length > 150 || !reason) {
      throw new HttpsError("invalid-argument","Booking ID and refund reason are required.");
    }
    const bookingRef = db.doc("bookings/" + bookingId);
    const paymentRef = db.doc("bookingPayments/" + bookingId);
    const refundRef = db.doc("bookingRefunds/" + bookingId);
    const payoutRef = db.doc("bookingPayouts/" + bookingId);
    const financialLockRef = db.doc("bookingFinancialLocks/" + bookingId);
    const [bookingSnap,paymentSnap] = await Promise.all([bookingRef.get(),paymentRef.get()]);
    if (!bookingSnap.exists || !paymentSnap.exists) throw new HttpsError("not-found","Booking or payment record not found.");
    const booking = bookingSnap.data(), payment = paymentSnap.data();
    if (payment.status !== "paid" || !payment.razorpayPaymentId || !Number.isInteger(payment.amount) || payment.amount <= 0) {
      throw new HttpsError("failed-precondition","Only a confirmed captured booking payment can be refunded.");
    }
    const refundAttemptId = crypto.randomUUID();
    await db.runTransaction(async tx => {
      const [existing,payout,lock] = await Promise.all([
        tx.get(refundRef),tx.get(payoutRef),tx.get(financialLockRef)
      ]);
      if (!canStartRefund({refund:existing.exists ? existing.data() : null,
        payout:payout.exists ? payout.data() : null,lock:lock.exists ? lock.data() : null})) {
        throw new HttpsError("failed-precondition","A refund or payout already exists, is pending, or requires provider reconciliation.");
      }
      tx.set(financialLockRef,{bookingId,state:"refund_in_progress",attemptId:refundAttemptId,
        updatedAt:Timestamp.now(),updatedBy:adminUid},{merge:true});
      tx.set(refundRef,{
        bookingId, paymentId:payment.razorpayPaymentId, amount:payment.amount,
        currency:payment.currency, reason, status:"initiating", provider:"razorpay",
        attemptId:refundAttemptId, requestedBy:adminUid, requestedAt:Timestamp.now()
      });
    });
    let providerOutcomeUnknown = false;
    try {
      const refund = await razorpayRequest("/payments/" + encodeURIComponent(payment.razorpayPaymentId) + "/refund", {
        method:"POST",
        headers:{"X-Refund-Idempotency":refundAttemptId},
        body:JSON.stringify({amount:payment.amount,receipt:"tempoya_" + bookingId.slice(0,24),notes:{bookingId,reason}})
      });
      if (!refund.id) {
        providerOutcomeUnknown = true;
        await refundRef.set({status:"unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
        await financialLockRef.set({state:"refund_unknown",updatedAt:Timestamp.now()},{merge:true});
        throw new HttpsError("unavailable","Razorpay response did not include a refund ID. Reconcile in the provider dashboard before retrying.");
      }
      const refundStatus = String(refund.status || "pending");
      await refundRef.set({status:refundStatus,razorpayRefundId:refund.id,
        providerCreatedAt:refund.created_at || null,updatedAt:Timestamp.now()},{merge:true});
      await financialLockRef.set({state:refundStatus === "processed" ? "refund_processed" :
        refundStatus === "failed" ? "refund_failed" : "refund_in_progress",
        providerStatus:refundStatus,updatedAt:Timestamp.now()},{merge:true});
      await bookingRef.set({refundStatus,updatedAt:FieldValue.serverTimestamp()},{merge:true});
      await db.collection("adminAuditLogs").add({adminUid,action:"booking_refund_initiated",
        bookingId,refundId:refund.id,amount:payment.amount,currency:payment.currency,createdAt:Timestamp.now()});
      return {initiated:true,refundId:refund.id,status:refund.status || "pending",amount:payment.amount,currency:payment.currency};
    } catch (error) {
      const definiteRejection = error instanceof HttpsError && !providerOutcomeUnknown;
      await refundRef.set({status:definiteRejection ? "provider_rejected" : "unknown",
        reconciliationRequired:!definiteRejection,failureCode:error.code || "unknown",updatedAt:Timestamp.now()},{merge:true});
      await financialLockRef.set({state:definiteRejection ? "refund_failed" : "refund_unknown",
        reconciliationRequired:!definiteRejection,updatedAt:Timestamp.now()},{merge:true});
      if (definiteRejection) throw error;
      console.error("TEMPOYA refund initiation outcome is unknown",error.message);
      throw new HttpsError("unavailable","Razorpay did not confirm the refund outcome. Reconcile in the provider dashboard before retrying.");
    }
  }
);

exports.refreshTempoyaBookingRefund = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    const adminUid = requireTempoyaFinanceAdmin(request);
    const bookingId = String(request.data?.bookingId || "").trim();
    if (!bookingId || bookingId.length > 150) throw new HttpsError("invalid-argument","A valid booking is required.");
    const refundRef = db.doc("bookingRefunds/" + bookingId);
    const snap = await refundRef.get();
    if (!snap.exists || !snap.data().razorpayRefundId) throw new HttpsError("not-found","Razorpay refund record not found.");
    const providerRefund = await razorpayRequest("/refunds/" + encodeURIComponent(snap.data().razorpayRefundId));
    const status = String(providerRefund.status || "pending");
    await refundRef.set({status,providerStatus:status,refreshedAt:Timestamp.now()},{merge:true});
    const lockState = status === "processed" ? "refund_processed" : status === "failed" ? "refund_failed" : "refund_in_progress";
    await db.doc("bookingFinancialLocks/" + bookingId).set({state:lockState,providerStatus:status,
      reconciliationRequired:false,updatedAt:Timestamp.now()},{merge:true});
    await db.doc("bookings/" + bookingId).set({refundStatus:status,updatedAt:FieldValue.serverTimestamp()},{merge:true});
    await db.collection("adminAuditLogs").add({adminUid,action:"booking_refund_status_refreshed",
      bookingId,refundId:providerRefund.id,status,createdAt:Timestamp.now()});
    return {bookingId,refundId:providerRefund.id,status,amount:providerRefund.amount,currency:providerRefund.currency};
  }
);

exports.createTempoyaBookingPayoutHold = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    const adminUid = requireTempoyaFinanceAdmin(request);
    const bookingId = String(request.data?.bookingId || "").trim();
    if (!bookingId || bookingId.length > 150) throw new HttpsError("invalid-argument","A valid booking is required.");
    const bookingRef = db.doc("bookings/" + bookingId);
    const paymentRef = db.doc("bookingPayments/" + bookingId);
    const payoutRef = db.doc("bookingPayouts/" + bookingId);
    const refundRef = db.doc("bookingRefunds/" + bookingId);
    const financialLockRef = db.doc("bookingFinancialLocks/" + bookingId);
    const [bookingSnap,paymentSnap,sessionSnap] = await Promise.all([
      bookingRef.get(),paymentRef.get(),db.doc("meetingSessions/" + bookingId).get()
    ]);
    if (!bookingSnap.exists || !paymentSnap.exists || !sessionSnap.exists) throw new HttpsError("not-found","Booking, payment or meeting session not found.");
    const booking = bookingSnap.data(), payment = paymentSnap.data(), session = sessionSnap.data();
    if (payment.status !== "paid" || !payment.razorpayPaymentId) throw new HttpsError("failed-precondition","A captured booking payment is required.");
    if (!isMeetingFullyConfirmed(session)) {
      throw new HttpsError("failed-precondition","Both participants must confirm meeting completion before payout.");
    }
    if (payment.currency !== "INR") throw new HttpsError("failed-precondition","Razorpay Route transfers are currently configured here for INR only.");
    if (booking.refundStatus && !["none","failed","initiation_failed"].includes(booking.refundStatus)) {
      throw new HttpsError("failed-precondition","A booking with a pending or completed refund cannot be paid out.");
    }
    const recipientUid = booking.targetUserId;
    if (typeof recipientUid !== "string" || !recipientUid || !booking.members.includes(recipientUid)) {
      throw new HttpsError("failed-precondition","The payout recipient is not configured on this booking.");
    }
    const recipientSnap = await db.doc("users/" + recipientUid).get();
    const recipient = recipientSnap.exists ? recipientSnap.data() : {};
    const linkedAccountId = recipient.razorpayLinkedAccountId;
    const payoutAmount = Number(booking.payoutAmount);
    if (recipient.razorpayLinkedAccountStatus !== "activated" ||
        typeof linkedAccountId !== "string" || !/^acc_[A-Za-z0-9]+$/.test(linkedAccountId) ||
        !Number.isSafeInteger(payoutAmount) || payoutAmount < 10000 || payoutAmount > payment.amount) {
      throw new HttpsError("failed-precondition","A verified Razorpay Route linked account and finance-approved payoutAmount (minimum INR 100, in minor units) must be configured by trusted staff first.");
    }
    const transferAttemptId = crypto.randomUUID();
    await db.runTransaction(async tx => {
      const [current,refund,lock] = await Promise.all([
        tx.get(payoutRef),tx.get(refundRef),tx.get(financialLockRef)
      ]);
      if (!canStartPayout({payout:current.exists ? current.data() : null,
        refund:refund.exists ? refund.data() : null,lock:lock.exists ? lock.data() : null})) {
        throw new HttpsError("failed-precondition","A refund or payout already exists, is pending, or requires provider reconciliation.");
      }
      tx.set(financialLockRef,{bookingId,state:"payout_in_progress",attemptId:transferAttemptId,
        updatedAt:Timestamp.now(),updatedBy:adminUid},{merge:true});
      tx.set(payoutRef,{bookingId,recipientUid,linkedAccountId,paymentId:payment.razorpayPaymentId,
        amount:payoutAmount,currency:"INR",status:"creating",attemptId:transferAttemptId,
        createdBy:adminUid,createdAt:Timestamp.now(),provider:"razorpay_route"},{merge:false});
    });
    let transferResponse;
    try {
      transferResponse = await razorpayRequest("/payments/" + encodeURIComponent(payment.razorpayPaymentId) + "/transfers", {
        method:"POST",
        body:JSON.stringify({transfers:[{account:linkedAccountId,amount:payoutAmount,currency:"INR",on_hold:true,
          notes:{bookingId,recipientUid,purpose:"tempoya_meeting_payout",attemptId:transferAttemptId}}]})
      });
    } catch (error) {
      await payoutRef.set({status:"unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      await financialLockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      throw error;
    }
    const transfer = transferResponse.items?.[0] || transferResponse.transfers?.[0] || transferResponse;
    if (!transfer.id) {
      await payoutRef.set({status:"unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      await financialLockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      throw new HttpsError("unavailable","Razorpay did not return a transfer ID; payout status needs manual reconciliation.");
    }
    if (!isTransferHeld(transfer)) {
      await payoutRef.set({transferId:transfer.id,status:"unknown",reconciliationRequired:true,
        providerSettlementStatus:transfer.settlement_status || null,providerOnHold:transfer.on_hold ?? null,
        updatedAt:Timestamp.now()},{merge:true});
      await financialLockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      throw new HttpsError("failed-precondition","Razorpay did not confirm that the transfer settlement is on hold. Manual reconciliation is required.");
    }
    await payoutRef.set({transferId:transfer.id,status:"hold_created",
      settlementStatus:transfer.settlement_status,onHold:true,updatedAt:Timestamp.now()},{merge:true});
    await financialLockRef.set({state:"payout_hold_created",updatedAt:Timestamp.now()},{merge:true});
    await db.collection("adminAuditLogs").add({adminUid,action:"booking_payout_hold_created",
      bookingId,transferId:transfer.id,recipientUid,amount:payoutAmount,currency:"INR",createdAt:Timestamp.now()});
    return {created:true,transferId:transfer.id,status:"hold_created",onHold:transfer.on_hold !== false,amount:payoutAmount,currency:"INR"};
  }
);


exports.refreshTempoyaBookingPayout = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    const adminUid = requireTempoyaFinanceAdmin(request);
    const bookingId = String(request.data?.bookingId || "").trim();
    if (!bookingId || bookingId.length > 150) throw new HttpsError("invalid-argument","A valid booking is required.");
    const bookingRef = db.doc("bookings/" + bookingId);
    const payoutRef = db.doc("bookingPayouts/" + bookingId);
    const lockRef = db.doc("bookingFinancialLocks/" + bookingId);
    const [bookingSnap,payoutSnap] = await Promise.all([bookingRef.get(),payoutRef.get()]);
    if (!bookingSnap.exists || !payoutSnap.exists) throw new HttpsError("not-found","Booking or payout record not found.");
    const booking = bookingSnap.data(), payout = payoutSnap.data();
    if (!payout.paymentId || !payout.attemptId) throw new HttpsError("failed-precondition","Payout lacks its original payment or attempt reference.");
    let transfer = null;
    if (payout.transferId) {
      transfer = await razorpayRequest("/transfers/" + encodeURIComponent(payout.transferId));
    } else {
      const collection = await razorpayRequest("/payments/" + encodeURIComponent(payout.paymentId) + "/transfers");
      const candidates = (collection.items || []).filter(item =>
        item.notes?.bookingId === bookingId && item.notes?.attemptId === payout.attemptId);
      if (candidates.length > 1) {
        await payoutRef.set({status:"unknown",reconciliationRequired:true,lastReconciliationAt:Timestamp.now()},{merge:true});
        await lockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
        throw new HttpsError("failed-precondition","Multiple provider transfers match this attempt. Manual reconciliation is required.");
      }
      transfer = candidates[0] || null;
    }
    if (!transfer) {
      await payoutRef.set({status:"unknown",reconciliationRequired:true,lastReconciliationAt:Timestamp.now()},{merge:true});
      await lockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      return {bookingId,reconciled:false,status:"unknown",message:"No matching provider transfer found. No duplicate transfer was created."};
    }
    const expectedRecipient = payout.linkedAccountId;
    if (transfer.source !== payout.paymentId || transfer.recipient !== expectedRecipient ||
        transfer.amount !== payout.amount || transfer.currency !== payout.currency ||
        transfer.notes?.bookingId !== bookingId || transfer.notes?.attemptId !== payout.attemptId) {
      await payoutRef.set({transferId:transfer.id,status:"unknown",reconciliationRequired:true,lastReconciliationAt:Timestamp.now()},{merge:true});
      await lockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      throw new HttpsError("failed-precondition","Provider transfer details do not match the stored payout. Manual review is required.");
    }
    const state = classifyTransfer(transfer);
    if (state === "unknown") {
      await payoutRef.set({transferId:transfer.id,status:"unknown",reconciliationRequired:true,
        providerOnHold:transfer.on_hold ?? null,providerSettlementStatus:transfer.settlement_status || null,
        providerTransferStatus:transfer.status || null,lastReconciliationAt:Timestamp.now()},{merge:true});
      await lockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      return {bookingId,transferId:transfer.id,reconciled:false,status:"unknown"};
    }
    const nextLock = state === "hold_created" ? "payout_hold_created" :
      state === "released" ? "payout_released" :
      state === "failed" ? "payout_failed" : "payout_reversed";
    await db.runTransaction(async tx => {
      const current = await tx.get(payoutRef);
      const lock = await tx.get(lockRef);
      if (!current.exists || current.data().attemptId !== payout.attemptId ||
          (lock.exists && lock.data().attemptId && lock.data().attemptId !== payout.attemptId)) {
        throw new HttpsError("aborted","Payout attempt changed during reconciliation.");
      }
      tx.set(payoutRef,{transferId:transfer.id,status:state,onHold:transfer.on_hold,
        settlementStatus:transfer.settlement_status,providerTransferStatus:transfer.status,
        reconciliationRequired:false,lastReconciliationAt:Timestamp.now(),updatedAt:Timestamp.now()},{merge:true});
      tx.set(lockRef,{bookingId,state:nextLock,reconciliationRequired:false,updatedAt:Timestamp.now()},{merge:true});
    });
    await db.collection("adminAuditLogs").add({adminUid,action:"booking_payout_reconciled",
      bookingId,transferId:transfer.id,status:state,createdAt:Timestamp.now()});
    return {bookingId,transferId:transfer.id,reconciled:true,status:state,onHold:transfer.on_hold,
      settlementStatus:transfer.settlement_status,providerTransferStatus:transfer.status};
  }
);

exports.releaseTempoyaBookingPayoutHold = onCall(
  { region:"asia-south1", invoker:"public", secrets:[RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET], enforceAppCheck:true },
  async request => {
    const adminUid = requireTempoyaFinanceAdmin(request);
    const bookingId = String(request.data?.bookingId || "").trim();
    if (!bookingId || bookingId.length > 150) throw new HttpsError("invalid-argument","A valid booking is required.");
    const bookingRef = db.doc("bookings/" + bookingId);
    const payoutRef = db.doc("bookingPayouts/" + bookingId);
    const financialLockRef = db.doc("bookingFinancialLocks/" + bookingId);
    const [bookingSnap,payoutSnap,sessionSnap,refundSnap] = await Promise.all([
      bookingRef.get(),payoutRef.get(),db.doc("meetingSessions/" + bookingId).get(),db.doc("bookingRefunds/" + bookingId).get()
    ]);
    if (!bookingSnap.exists || !payoutSnap.exists || !sessionSnap.exists) throw new HttpsError("not-found","Booking, payout or meeting session not found.");
    const payout = payoutSnap.data(), session = sessionSnap.data();
    if (payout.status !== "hold_created" || !payout.transferId) throw new HttpsError("failed-precondition","Only a payout transfer currently on hold can be released.");
    if (!isMeetingFullyConfirmed(session)) {
      throw new HttpsError("failed-precondition","Both participants must have confirmed meeting completion.");
    }
    if (refundSnap.exists && !["failed","initiation_failed"].includes(refundSnap.data().status)) {
      throw new HttpsError("failed-precondition","A refund request exists; payout release is blocked.");
    }
    await db.runTransaction(async tx => {
      const current = await tx.get(payoutRef);
      const lock = await tx.get(financialLockRef);
      if (!current.exists || current.data().status !== "hold_created" || current.data().transferId !== payout.transferId ||
          !lock.exists || lock.data().state !== "payout_hold_created") {
        throw new HttpsError("aborted","Payout status changed; reconcile before attempting release.");
      }
      tx.update(payoutRef,{status:"releasing",releaseAttemptedBy:adminUid,releaseAttemptedAt:Timestamp.now()});
      tx.update(financialLockRef,{state:"payout_releasing",updatedAt:Timestamp.now()});
    });
    let released;
    try {
      released = await razorpayRequest("/transfers/" + encodeURIComponent(payout.transferId), {
        method:"PATCH",body:JSON.stringify({on_hold:false})
      });
    } catch (error) {
      await payoutRef.set({status:"unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      await financialLockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      throw error;
    }
    if (!isTransferReleased(released)) {
      await payoutRef.set({status:"unknown",reconciliationRequired:true,
        providerSettlementStatus:released.settlement_status || null,updatedAt:Timestamp.now()},{merge:true});
      await financialLockRef.set({state:"payout_unknown",reconciliationRequired:true,updatedAt:Timestamp.now()},{merge:true});
      throw new HttpsError("failed-precondition","Razorpay did not confirm release of the settlement hold. Manual reconciliation is required.");
    }
    await payoutRef.set({status:"released",onHold:false,settlementStatus:released.settlement_status || "pending",
      releasedBy:adminUid,releasedAt:Timestamp.now(),updatedAt:Timestamp.now()},{merge:true});
    await financialLockRef.set({state:"payout_released",updatedAt:Timestamp.now()},{merge:true});
    await db.collection("adminAuditLogs").add({adminUid,action:"booking_payout_hold_released",
      bookingId,transferId:payout.transferId,createdAt:Timestamp.now()});
    return {released:true,transferId:payout.transferId,status:"released",onHold:false,
      settlementStatus:released.settlement_status || "pending"};
  }
);

// Register additional authenticated TEMPOYA production workflows.
Object.assign(exports, require("./production"));
