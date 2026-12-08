# TEMPOYA remaining launch workstreams

This branch tracks the six launch workstreams previously marked red. A checklist item is not complete merely because a screen, callable, or CI job exists. Move an item to complete only after implementation, automated tests, integration tests, and production evidence are attached.

## 1. Identity / photo / ID verification
- [ ] Define supported document types, data minimization, retention/deletion, consent, and manual-review policy.
- [ ] Implement authenticated, App Check-protected submission flow using private Storage paths.
- [ ] Validate ownership, file size/type, upload state, and prevent client writes to verification decisions.
- [ ] Implement admin review/approve/reject with immutable audit events and user notifications.
- [ ] Add emulator rules tests, callable contract tests, and two-account/device E2E tests.
- [ ] Verify that discovery is gated on server-controlled verification state.

## 2. Venue selection and maps
- [ ] Add venue search/selection with country-aware location permissions and clear consent.
- [ ] Persist the agreed venue server-side against an active booking; validate both participants.
- [ ] Add safe-place guidance and prevent exposing precise location before the agreed flow permits it.
- [ ] Test permission denial, stale location, changed venue, blocked users, and booking cancellation.

## 3. Meeting pass and timer
- [ ] Generate an unguessable booking pass only for confirmed, eligible bookings.
- [ ] Enforce server-authoritative start/end times and allowed extensions.
- [ ] Prevent replay, unauthorized reads, duplicate starts, and client clock manipulation.
- [ ] Test both participants, expiry, cancellation, extension, and offline/reconnect behavior.

## 4. Completion, refunds and payouts
- [ ] Specify two-party completion, dispute, cancellation, refund, and payout state machines.
- [ ] Select and verify a compliant payment/marketplace settlement design; do not describe ordinary capture as escrow.
- [ ] Implement idempotent, signature-verified provider webhooks and immutable ledger entries.
- [ ] Add reconciliation, failure recovery, dispute/admin controls, and audit logs.
- [ ] Keep all live payment endpoints behind the existing disabled launch gate until security and E2E approval.

## 5. Admin dashboard
- [ ] Implement role-based admin authorization using server-verified claims, never client profile flags.
- [ ] Add least-privilege queues for verification, reports/blocks, bookings, disputes/refunds, and safety events.
- [ ] Require reason codes and immutable audit records for sensitive actions.
- [ ] Add access-control tests, admin MFA/process requirements, and audit review.

## 6. Android production release
- [ ] Complete native Android screens and Firebase integrations for authentication, profile/verification, matching, chat, booking, safety, and notifications.
- [ ] Add secure release signing through protected CI secrets; never commit signing keys.
- [ ] Run release build, dependency/security checks, and real-device E2E tests.
- [ ] Verify app permissions, privacy disclosures, crash-free startup, and store listing assets.
- [ ] Produce and verify signed AAB, signing certificate fingerprint, versioning, and Play Console release evidence.

## Release gates
- [ ] All six workstreams have implementation and test evidence.
- [ ] Firestore and Storage emulator rules tests pass.
- [ ] Backend integration and two-account E2E tests pass.
- [ ] Website production deployment and Android signed release are verified.
- [ ] Payment security review is approved before changing the live-payment gate. Until then, live payments remain disabled.

## Status discipline
- 🟢 Complete: implementation + tests + production evidence verified.
- 🟡 In progress: implementation work has started, but acceptance criteria remain open.
- 🔴 Not started: no implementation work has begun.
