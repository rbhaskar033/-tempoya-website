# TEMPOYA Android — native implementation work package

## Brand asset
`app/src/main/res/drawable/tempoya_welcome_final.png` is the supplied original pink-heart + handshake TEMPOYA artwork. It is used as-is; do not replace or redesign it.

## Current source state
- Native Kotlin + Jetpack Compose screens (no WebView) for the welcome artwork, Firebase Phone OTP, profile fields, emergency contact form and SOS callable request.
- Firebase Auth, Firestore, Functions and Play Integrity App Check SDK dependencies are included.
- SOS and emergency-contact actions call the `asia-south1` Firebase callable functions.
- The current location button is only a permission/location diagnostic. It does NOT yet start a continuous live-location session.
- Matching, chat, booking payment, ID-document verification, push notification registration, background location updates, and full admin screens are NOT complete in this Android source.
- The Android Firebase app ID is intentionally not fabricated. Supply the real Android Firebase app ID through Gradle property `TEMPOYA_FIREBASE_ANDROID_APP_ID` after registering package `com.tempoya.app` in Firebase.

## Required Firebase Android setup
1. Firebase Console → Project `tempoya` → Add app → Android package `com.tempoya.app`.
2. Add the app's actual SHA-1 and SHA-256 signing fingerprints in Firebase Authentication and App Check.
3. Set Gradle property `TEMPOYA_FIREBASE_ANDROID_APP_ID` to the exact Android App ID from Firebase (format `1:703187177651:android:...`). Do not use the web App ID.
4. Enable Phone sign-in; verify SMS region policy and billing.
5. Register the Play Integrity provider for this app in Firebase App Check.
6. Deploy reviewed Cloud Functions and Firestore rules only after emulator tests pass.

## Build
Open this directory in Android Studio and sync Gradle. The environment that generated this source package did not contain Android SDK/build tools or the real Android Firebase App ID, so no APK/AAB is represented as built or production-signed.

For a release build, configure a private release signing key in local Gradle properties/CI secrets. Never commit keystore files or passwords. Build `bundleRelease` only after Firebase app registration, signing, device tests and the production release checklist pass.
