package shop.hariomelectronics.driverbridge

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import java.net.URLEncoder

/**
 * Receives geo:/Maps VIEW intents and shared text, then opens the Driver PWA
 * with ?shared=<original url>. The PWA (driver_interface.html) parses the
 * coordinates and lets the driver attach them to a DO.
 *
 * Deliberately no WebView: Chrome owns the web session (camera, service
 * worker, push), and the installed WebAPK picks up in-scope URLs itself.
 */
class MainActivity : Activity() {

    private val appUrl = "https://hariom-delivery-v2.onrender.com/driver_interface.html"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent != null) handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        val raw = extractShared(intent)
        val target = if (raw.isNullOrBlank()) {
            appUrl
        } else {
            "$appUrl?shared=" + URLEncoder.encode(raw, "UTF-8")
        }

        Log.d("DriverBridge", "shared=$raw target=$target")

        try {
            val view = Intent(Intent.ACTION_VIEW, Uri.parse(target))
            view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(view)
        } catch (_: Exception) {
            // No browser / handler installed — nothing else to do.
        }
        finish()
    }

    private fun extractShared(intent: Intent?): String? {
        if (intent == null) return null

        if (intent.action == Intent.ACTION_SEND) {
            val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return null
            val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT) ?: ""
            return if (subject.isBlank()) text else "$text\n$subject"
        }

        return intent.data?.toString()
    }
}
