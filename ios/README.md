# TEMPOYA Native iOS — Initial Scaffold

This folder starts a native SwiftUI iOS app shell. It is not a release-ready Xcode project.

## Current source
- `TEMPOYA/TEMPOYAApp.swift`: SwiftUI app entry point.
- `TEMPOYA/ContentView.swift`: initial 18+ welcome shell.

## Still required before release
- Create and validate the Xcode project/workspace and bundle signing settings.
- Add the approved final TEMPOYA welcome PNG as an asset; the current source-only repository search did not locate that exact image asset, so this scaffold does not substitute a redesigned logo.
- Add Firebase iOS SDK and configure the correct Firebase iOS app.
- Implement phone OTP, profile, photo/ID verification, matching, chat, booking, venue/maps, payments, meeting timer, live location, SOS and emergency contact flows.
- Add privacy permissions, App Check, secure storage, push notifications and deep links.
- Add unit/UI tests and run on physical iPhone devices.
- Configure Apple Developer signing, provisioning, TestFlight and App Store Connect metadata/review.

Do not treat this scaffold as a working iOS app or a store submission.
