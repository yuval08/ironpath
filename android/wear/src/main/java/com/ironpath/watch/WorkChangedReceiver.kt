package com.ironpath.watch

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.ironpath.watch.state.OngoingAction
import com.ironpath.watch.walk.WalkSync
import com.ironpath.wearlink.Diagnostics
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Manifest receiver for the package-scoped `WORK_CHANGED` broadcast (wear-link's listener sends it after
 * every stored snapshot, control or rest change). It keeps the Ongoing Activity in step with stored state
 * while the watch app is closed: a new workout posts it, a switch replaces it, a phone Finish clears it. It also
 * keeps the interval walk on the phone's clock ([WalkSync]).
 */
class WorkChangedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != RestRuntime.CHANGED) return
        val pending = goAsync()
        val app = context.applicationContext
        // One worker: refreshes run in arrival order, so the last broadcast leaves the newest state posted.
        worker.execute {
            try {
                val action = Ongoing.refresh(app)
                // Protocol 4: a start/pause/resume on the phone reaches the walk even with the app closed.
                try { WalkSync.reconcile(app, RestRuntime.read(app)) }
                catch (error: Exception) { android.util.Log.w("IronpathWatch", "Walk not synced", error) }
                if (action != OngoingAction.Update) Diagnostics.debug(app, "debug.app", JSONObject()
                    .put("event", "ongoing").put("action", action.name.lowercase()))
            } catch (error: Exception) {
                android.util.Log.w("IronpathWatch", "Ongoing activity not refreshed", error)
            } finally { pending.finish() }
        }
    }

    private companion object { val worker = Executors.newSingleThreadExecutor() }
}
