package com.tempoya.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.functions.FirebaseFunctions
import java.util.concurrent.TimeUnit

/**
 * Consent-gated foreground location publisher for one accepted TEMPOYA booking.
 * It is started only from the visible app after the user confirms consent and
 * the server creates a participant-bound, expiring share.
 */
class TempoyaLocationService : Service() {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val fused by lazy { LocationServices.getFusedLocationProviderClient(this) }
    private val functions by lazy { FirebaseFunctions.getInstance("asia-south1") }
    private var callback: LocationCallback? = null
    private var shareId: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val requestedShareId = intent?.getStringExtra(EXTRA_SHARE_ID)
        if (requestedShareId.isNullOrBlank() || FirebaseAuth.getInstance().currentUser == null) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            stopSelf(startId)
            return START_NOT_STICKY
        }

        shareId = requestedShareId
        createNotificationChannel()
        startForeground(NOTIFICATION_ID, buildNotification())
        beginUpdates(requestedShareId)
        // Backend share expiry is two hours; stop local collection at the same limit.
        mainHandler.postDelayed({ stopSelf() }, TimeUnit.HOURS.toMillis(2))
        return START_NOT_STICKY
    }

    @Suppress("MissingPermission")
    private fun beginUpdates(id: String) {
        val request = LocationRequest.Builder(Priority.PRIORITY_BALANCED_POWER_ACCURACY, UPDATE_INTERVAL_MS)
            .setMinUpdateIntervalMillis(MIN_UPDATE_INTERVAL_MS)
            .setWaitForAccurateLocation(false)
            .build()
        val locationCallback = object : LocationCallback() {
            override fun onLocationResult(result: LocationResult) {
                val location = result.lastLocation ?: return
                functions.getHttpsCallable("updateTempoyaLiveLocationShare").call(
                    mapOf(
                        "shareId" to id,
                        "latitude" to location.latitude,
                        "longitude" to location.longitude,
                        "accuracyMeters" to location.accuracy.toDouble()
                    )
                ).addOnFailureListener {
                    // Do not expose coordinates in notifications/logs. The next location
                    // callback retries; the user can always stop sharing from the app.
                }
            }
        }
        callback = locationCallback
        fused.requestLocationUpdates(request, locationCallback, Looper.getMainLooper())
            .addOnFailureListener { stopSelf() }
    }

    private fun buildNotification(): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("TEMPOYA location sharing is active")
            .setContentText("Your booking partner can view your shared location. Stop anytime in TEMPOYA.")
            .setOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL_ID, "TEMPOYA live location", NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    override fun onDestroy() {
        callback?.let { fused.removeLocationUpdates(it) }
        callback = null
        shareId = null
        mainHandler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    companion object {
        const val EXTRA_SHARE_ID = "com.tempoya.app.extra.SHARE_ID"
        private const val CHANNEL_ID = "tempoya_live_location"
        private const val NOTIFICATION_ID = 7314
        private const val UPDATE_INTERVAL_MS = 15_000L
        private const val MIN_UPDATE_INTERVAL_MS = 10_000L
    }
}
