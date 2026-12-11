package com.ironpath.app

import android.os.Bundle
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

/**
 * Health Connect's required privacy-policy screen. Opened by Health Connect itself through
 * ACTION_SHOW_PERMISSIONS_RATIONALE (Android 13 and below) or the VIEW_PERMISSION_USAGE
 * alias (Android 14+); see AndroidManifest.xml. Plain text, no network, no web view.
 */
class HealthConnectRationaleActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        title = getString(R.string.health_connect_privacy_title)
        val padding = (20 * resources.displayMetrics.density).toInt()
        val text = TextView(this).apply {
            setText(R.string.health_connect_privacy_body)
            textSize = 16f
            setPadding(padding, padding, padding, padding)
            setTextIsSelectable(true)
        }
        setContentView(ScrollView(this).apply { addView(text) })
    }
}
