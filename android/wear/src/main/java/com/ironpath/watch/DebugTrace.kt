package com.ironpath.watch

import android.content.Context
import com.ironpath.wearlink.Diagnostics
import java.util.concurrent.Executors
import org.json.JSONObject

/** Records debug.* events off the main thread (they write to the diagnostics database). */
object DebugTrace {
    private val worker = Executors.newSingleThreadExecutor()

    fun record(context: Context, type: String, vararg fields: Pair<String, Any>) {
        val app = context.applicationContext
        worker.execute {
            try { Diagnostics.debug(app, type, JSONObject().apply { fields.forEach { (key, value) -> put(key, value) } }) }
            catch (error: Exception) { android.util.Log.w("IronpathWatch", "Debug event dropped", error) }
        }
    }
}
