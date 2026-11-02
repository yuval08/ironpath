package com.ironpath.watch

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.wear.ongoing.OngoingActivity
import androidx.wear.ongoing.Status
import com.ironpath.watch.state.Format
import com.ironpath.watch.state.OngoingAction
import com.ironpath.watch.state.OngoingPlan
import com.ironpath.watch.state.WatchSnapshot

/**
 * Workout-long ongoing notification + OngoingActivity (UI spec §5.7). It shows a TimerPart while
 * rest runs and "Bench · Set 2/4" between sets. The foreground service reuses [build] during rest.
 */
object Ongoing {
    fun build(context: Context, snapshot: WatchSnapshot): Notification? {
        if (!OngoingPlan.shows(snapshot)) return null
        val rest = snapshot.runningRest
        val step = snapshot.step(snapshot.next?.setId)
        val between = step?.let { "${it.name} · ${it.position.replace(" of ", "/")}" } ?: "All sets done"
        val builder = NotificationCompat.Builder(context, RestRuntime.RUNNING_CHANNEL)
            .setSmallIcon(R.drawable.ic_timer).setContentTitle("Ironpath")
            .setCategory(if (rest != null) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_WORKOUT)
            .setContentIntent(RestRuntime.open(context)).setLocalOnly(true).setOngoing(true).setOnlyAlertOnce(true)
            .setSilent(true)
        val status = if (rest != null) {
            val left = rest.remainingAt(SystemClock.elapsedRealtime())
            builder.setContentText("Rest ${Format.clock(left)}").setWhen(System.currentTimeMillis() + left)
                .setUsesChronometer(true).setChronometerCountDown(true)
            Status.Builder().addTemplate("Rest #time#").addPart("time", Status.TimerPart(rest.endsElapsed)).build()
        } else {
            builder.setContentText(between)
            Status.Builder().addTemplate(between).build()
        }
        OngoingActivity.Builder(context, RestRuntime.ONGOING, builder)
            .setStaticIcon(R.drawable.ic_timer).setTouchIntent(RestRuntime.open(context)).setStatus(status)
            .build().apply(context)
        return builder.build()
    }

    /** Session the posted Ongoing Activity belongs to, in this process (null: none, or not known yet). */
    private var shownSessionId: String? = null

    /** Posts, replaces or clears the notification to match [snapshot]. Never throws. */
    @Synchronized fun update(context: Context, snapshot: WatchSnapshot): OngoingAction {
        val action = OngoingPlan.decide(shownSessionId, snapshot)
        val manager = context.getSystemService(NotificationManager::class.java)
        try {
            RestRuntime.channels(context)
            val notification = build(context, snapshot)
            if (notification == null) manager.cancel(RestRuntime.ONGOING) else manager.notify(RestRuntime.ONGOING, notification)
        } catch (error: SecurityException) {
            android.util.Log.w("IronpathTimer", "Ongoing notification not allowed", error)
        }
        shownSessionId = snapshot.workout?.sessionId?.takeIf { action != OngoingAction.Clear }
        return action
    }

    /**
     * Re-reads stored state and updates the notification under one lock, so concurrent changes settle on
     * the newest state. Runs from [WorkChangedReceiver] even while the watch app is closed.
     */
    @Synchronized fun refresh(context: Context): OngoingAction = update(context, RestRuntime.read(context))
}
