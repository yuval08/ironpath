package com.ironpath.watch.walk

import android.content.Context
import androidx.core.content.edit
import com.ironpath.watch.state.WalkSession
import org.json.JSONObject

/** The one walk in progress, persisted so the service, the screen and a restarted process agree. */
object WalkStore {
    private const val KEY = "walk"
    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences("ironpath-walk", Context.MODE_PRIVATE)

    @Synchronized fun load(context: Context): WalkSession? =
        prefs(context).getString(KEY, null)?.let { runCatching { WalkSession.fromJson(JSONObject(it)) }.getOrNull() }

    @Synchronized fun save(context: Context, walk: WalkSession) = prefs(context).edit(commit = true) { putString(KEY, walk.toJson().toString()) }

    @Synchronized fun clear(context: Context) = prefs(context).edit(commit = true) { remove(KEY) }

    /** Read-modify-write under the store lock; returns the saved value (null when there was no walk). */
    @Synchronized fun update(context: Context, change: (WalkSession) -> WalkSession): WalkSession? {
        val walk = load(context) ?: return null
        return change(walk).also { save(context, it) }
    }
}
