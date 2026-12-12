package com.tempoya.app

import android.Manifest
import android.content.pm.PackageManager
import android.content.Intent
import android.location.Location
import android.location.LocationManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.playintegrity.PlayIntegrityAppCheckProviderFactory
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.FirebaseException
import com.google.firebase.auth.PhoneAuthOptions
import com.google.firebase.auth.PhoneAuthProvider
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.functions.FirebaseFunctions
import com.google.android.gms.location.LocationServices
import java.util.concurrent.TimeUnit

private const val PROJECT_ID = "tempoya"
private const val API_KEY = "AIzaSyDlPJIgpByxIXChVbM-gP6Fold0gXHt5TE"

private const val SENDER_ID = "703187177651"
private const val STORAGE_BUCKET = "tempoya.firebasestorage.app"

class MainActivity : ComponentActivity() {
    private lateinit var auth: FirebaseAuth
    private lateinit var db: FirebaseFirestore
    private lateinit var functions: FirebaseFunctions
    private var verificationId by mutableStateOf<String?>(null)
    private var resendToken: PhoneAuthProvider.ForceResendingToken? = null
    private var authMessage by mutableStateOf("")
    private var busy by mutableStateOf(false)
    private var activeShareId: String? = null
    private var pendingBookingId: String = ""

    private val locationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startLiveLocationShare(pendingBookingId) else authMessage = "Location permission denied."
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.rgb(4, 12, 29)
        window.navigationBarColor = android.graphics.Color.rgb(4, 12, 29)
        val androidAppId = BuildConfig.FIREBASE_ANDROID_APP_ID
        if (!androidAppId.startsWith("1:$SENDER_ID:android:")) {
            setContent {
                MaterialTheme(colorScheme = darkColorScheme(primary = androidx.compose.ui.graphics.Color(0xFFEF3F9E))) {
                    Surface(Modifier.fillMaxSize(), color = androidx.compose.ui.graphics.Color(0xFF040C1D)) {
                        Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center) {
                            Image(painterResource(R.drawable.tempoya_welcome_final), contentDescription = "TEMPOYA approved artwork", modifier = Modifier.fillMaxWidth(), contentScale = ContentScale.Fit)
                            Text("Firebase Android registration required", color = androidx.compose.ui.graphics.Color.White)
                            Text("Register com.tempoya.app in Firebase, then set Gradle property TEMPOYA_FIREBASE_ANDROID_APP_ID to its Android App ID.", color = androidx.compose.ui.graphics.Color.White)
                        }
                    }
                }
            }
            return
        }
        val options = FirebaseOptions.Builder()
            .setApiKey(API_KEY)
            .setApplicationId(androidAppId)
            .setProjectId(PROJECT_ID)
            .setGcmSenderId(SENDER_ID)
            .setStorageBucket(STORAGE_BUCKET)
            .build()
        if (FirebaseApp.getApps(this).isEmpty()) FirebaseApp.initializeApp(this, options)
        FirebaseAppCheck.getInstance().installAppCheckProviderFactory(PlayIntegrityAppCheckProviderFactory.getInstance())
        auth = FirebaseAuth.getInstance()
        db = FirebaseFirestore.getInstance()
        functions = FirebaseFunctions.getInstance("asia-south1")
        setContent {
            MaterialTheme(colorScheme = darkColorScheme(primary = androidx.compose.ui.graphics.Color(0xFFEF3F9E), background = androidx.compose.ui.graphics.Color(0xFF040C1D))) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    if (auth.currentUser == null) NativeOtpScreen() else NativeDashboard()
                }
            }
        }
    }

    @Composable
    private fun NativeOtpScreen() {
        var phone by remember { mutableStateOf("+91") }
        var code by remember { mutableStateOf("") }
        var adultConsent by remember { mutableStateOf(false) }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Image(painterResource(R.drawable.tempoya_welcome_final), contentDescription = "TEMPOYA approved welcome artwork", modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp), contentScale = ContentScale.Fit)
            Text("Your Time. Your Choice.")
            Text("Phone number")
            OutlinedTextField(phone, { phone = it }, modifier = Modifier.fillMaxWidth(), placeholder = { Text("+91XXXXXXXXXX") })
            Row { Checkbox(checked = adultConsent, onCheckedChange = { adultConsent = it }); Text("I confirm I am 18 years or older and agree to TEMPOYA's consent and safety rules.") }
            Button(onClick = { if (adultConsent) sendOtp(phone) else authMessage = "Confirm that you are 18+ first." }, enabled = !busy && verificationId == null, modifier = Modifier.fillMaxWidth()) { Text("Send OTP") }
            if (verificationId != null) {
                OutlinedTextField(code, { code = it }, modifier = Modifier.fillMaxWidth(), label = { Text("6-digit OTP") })
                Button(onClick = { verifyOtp(code) }, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("Verify & Continue") }
            }
            if (busy) CircularProgressIndicator()
            Text(authMessage)
            Text("18+ adults only. Mutual consent is required.", style = MaterialTheme.typography.bodySmall)
        }
    }

    private fun sendOtp(phone: String) {
        if (!phone.matches(Regex("^\\+[1-9]\\d{7,14}$"))) { authMessage = "Enter a valid international phone number."; return }
        busy = true; authMessage = "Sending SMS OTP…"
        val callbacks = object : PhoneAuthProvider.OnVerificationStateChangedCallbacks() {
            override fun onVerificationCompleted(credential: com.google.firebase.auth.PhoneAuthCredential) {
                auth.signInWithCredential(credential).addOnCompleteListener { busy = false; authMessage = if (it.isSuccessful) "Phone verified." else "Verification failed." }
            }
            override fun onVerificationFailed(e: FirebaseException) { busy = false; authMessage = e.message ?: "OTP could not be sent." }
            override fun onCodeSent(id: String, token: PhoneAuthProvider.ForceResendingToken) { busy = false; verificationId = id; resendToken = token; authMessage = "OTP sent. Enter the code." }
        }
        PhoneAuthProvider.verifyPhoneNumber(PhoneAuthOptions.newBuilder(auth).setPhoneNumber(phone).setTimeout(60, TimeUnit.SECONDS).setActivity(this).setCallbacks(callbacks).build())
    }

    private fun verifyOtp(code: String) {
        val id = verificationId ?: return
        if (!code.matches(Regex("^\\d{6}$"))) { authMessage = "Enter the 6-digit OTP."; return }
        busy = true
        auth.signInWithCredential(PhoneAuthProvider.getCredential(id, code)).addOnCompleteListener {
            busy = false; authMessage = if (it.isSuccessful) "Phone verified." else (it.exception?.message ?: "OTP verification failed.")
            if (it.isSuccessful) setContent { MaterialTheme(colorScheme = darkColorScheme(primary = androidx.compose.ui.graphics.Color(0xFFEF3F9E))) { NativeDashboard() } }
        }
    }

    @Composable
    private fun NativeDashboard() {
        var name by remember { mutableStateOf("") }
        var age by remember { mutableStateOf("") }
        var country by remember { mutableStateOf("India") }
        var language by remember { mutableStateOf("English") }
        var gender by remember { mutableStateOf("man") }
        var contactName by remember { mutableStateOf("") }
        var contactPhone by remember { mutableStateOf("") }
        var relationship by remember { mutableStateOf("") }
        var emergencyContactConsent by remember { mutableStateOf(false) }
        var bookingId by remember { mutableStateOf("") }
        var locationConsent by remember { mutableStateOf(false) }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("TEMPOYA", style = MaterialTheme.typography.headlineLarge, color = MaterialTheme.colorScheme.primary)
            Text("Signed in: ${auth.currentUser?.phoneNumber ?: ""}")
            Text("Profile", style = MaterialTheme.typography.titleLarge)
            OutlinedTextField(name, { name = it }, label = { Text("Display name") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(age, { age = it.filter(Char::isDigit) }, label = { Text("Age (18+) ") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(country, { country = it }, label = { Text("Country") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(language, { language = it }, label = { Text("Preferred language") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(gender, { gender = it }, label = { Text("Gender (woman/man/non_binary/self_described)") }, modifier = Modifier.fillMaxWidth())
            Button(onClick = { saveProfile(name, age, country, language, gender) }, modifier = Modifier.fillMaxWidth()) { Text("Save Profile") }
            HorizontalDivider()
            Text("Emergency contact", style = MaterialTheme.typography.titleLarge)
            OutlinedTextField(contactName, { contactName = it }, label = { Text("Contact name") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(contactPhone, { contactPhone = it }, label = { Text("Phone (+country code)") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(relationship, { relationship = it }, label = { Text("Relationship") }, modifier = Modifier.fillMaxWidth())
            Row { Checkbox(checked = emergencyContactConsent, onCheckedChange = { emergencyContactConsent = it }); Text("I confirm this person has agreed to be my emergency contact.") }
            Button(onClick = { saveEmergencyContact(contactName, contactPhone, relationship, emergencyContactConsent) }, enabled = emergencyContactConsent, modifier = Modifier.fillMaxWidth()) { Text("Save Emergency Contact") }
            Button(onClick = { requestSOS() }, colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error), modifier = Modifier.fillMaxWidth()) { Text("SOS") }
            HorizontalDivider()
            Text("Live location — active booking only", style = MaterialTheme.typography.titleLarge)
            OutlinedTextField(bookingId, { bookingId = it }, label = { Text("Accepted booking ID") }, modifier = Modifier.fillMaxWidth())
            Row { Checkbox(checked = locationConsent, onCheckedChange = { locationConsent = it }); Text("I consent to share my live location with the other participant for this booking.") }
            Button(onClick = { pendingBookingId = bookingId.trim(); if (!locationConsent) authMessage = "Confirm location-sharing consent first." else beginLocationPermission() }, modifier = Modifier.fillMaxWidth()) { Text("Start Location Sharing") }
            OutlinedButton(onClick = { stopLiveLocationShare() }, modifier = Modifier.fillMaxWidth(), enabled = activeShareId != null) { Text("Stop Location Sharing") }
            Text("When you start sharing, TEMPOYA uses an ongoing location foreground service with a visible notification and periodic updates for this accepted booking. Stop sharing anytime; sharing also expires after two hours.", style = MaterialTheme.typography.bodySmall)
            Text(authMessage)
            OutlinedButton(onClick = { auth.signOut(); setContent { MaterialTheme(colorScheme = darkColorScheme(primary = androidx.compose.ui.graphics.Color(0xFFEF3F9E))) { NativeOtpScreen() } } }, modifier = Modifier.fillMaxWidth()) { Text("Sign Out") }
        }
    }

    private fun saveProfile(name: String, ageText: String, country: String, language: String, gender: String) {
        val age = ageText.toIntOrNull()
        val uid = auth.currentUser?.uid ?: return
        if (name.trim().length < 2 || age == null || age !in 18..120 || country.isBlank() || language.isBlank() || gender !in setOf("woman", "man", "non_binary", "self_described")) { authMessage = "Enter a valid name, age 18+, country, language and gender."; return }
        functions.getHttpsCallable("saveTempoyaProfile").call(mapOf(
            "displayName" to name.trim(), "age" to age, "country" to country.trim(),
            "preferredLanguage" to language.trim(), "gender" to gender, "discoverable" to true
        )).addOnSuccessListener { authMessage = "Profile saved securely." }
            .addOnFailureListener { authMessage = it.message ?: "Profile save failed." }
    }

    private fun saveEmergencyContact(name: String, phone: String, relationship: String, consent: Boolean) {
        if (name.isBlank() || relationship.isBlank() || !consent || !phone.matches(Regex("^\\+[1-9]\\d{7,14}$"))) { authMessage = "Enter valid emergency contact details and confirm consent."; return }
        functions.getHttpsCallable("saveTempoyaEmergencyContact").call(mapOf("name" to name, "phone" to phone, "relationship" to relationship, "consentConfirmed" to consent))
            .addOnSuccessListener { authMessage = "Emergency contact saved." }.addOnFailureListener { authMessage = it.message ?: "Could not save contact." }
    }

    private fun requestSOS() {
        functions.getHttpsCallable("submitTempoyaSOS").call(mapOf("message" to "SOS requested from TEMPOYA Android app"))
            .addOnSuccessListener { result -> authMessage = result.data.toString() }
            .addOnFailureListener { authMessage = it.message ?: "SOS request failed. Call local emergency services." }
    }

    private fun beginLocationPermission() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) startLiveLocationShare(pendingBookingId)
        else locationPermission.launch(Manifest.permission.ACCESS_FINE_LOCATION)
    }

    @Suppress("MissingPermission")
    private fun startLiveLocationShare(bookingId: String) {
        if (bookingId.isBlank()) { authMessage = "Enter an accepted booking ID."; return }
        authMessage = "Checking device location…"
        LocationServices.getFusedLocationProviderClient(this).lastLocation
            .addOnSuccessListener { location ->
                if (location == null) { authMessage = "No recent location available. Enable device location and retry."; return@addOnSuccessListener }
                functions.getHttpsCallable("startTempoyaLiveLocationShare").call(mapOf("bookingId" to bookingId, "consent" to true))
                    .addOnSuccessListener { result ->
                        val data = result.data as? Map<*, *>
                        val shareId = data?.get("shareId") as? String
                        if (shareId.isNullOrBlank()) { authMessage = "Location share could not be started."; return@addOnSuccessListener }
                        activeShareId = shareId
                        val serviceIntent = Intent(this, TempoyaLocationService::class.java)
                            .putExtra(TempoyaLocationService.EXTRA_SHARE_ID, shareId)
                        try {
                            ContextCompat.startForegroundService(this, serviceIntent)
                            authMessage = "Live location sharing started. A visible notification will remain active; stop sharing anytime."
                        } catch (error: Exception) {
                            functions.getHttpsCallable("stopTempoyaLiveLocationShare").call(mapOf("shareId" to shareId))
                            activeShareId = null
                            authMessage = error.message ?: "Could not start the secure location service. Sharing was cancelled."
                        }
                    }
                    .addOnFailureListener { authMessage = it.message ?: "Could not start location sharing. Check booking status and consent." }
            }
            .addOnFailureListener { authMessage = it.message ?: "Could not read device location." }
    }

    private fun stopLiveLocationShare() {
        val shareId = activeShareId ?: return
        functions.getHttpsCallable("stopTempoyaLiveLocationShare").call(mapOf("shareId" to shareId))
            .addOnSuccessListener {
                stopService(Intent(this, TempoyaLocationService::class.java))
                activeShareId = null
                authMessage = "Location sharing stopped and coordinates cleared."
            }
            .addOnFailureListener { authMessage = it.message ?: "Could not stop location sharing." }
    }
}
