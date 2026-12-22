package com.ironpath.watch.walk

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.wear.ongoing.OngoingActivity
import androidx.wear.ongoing.Status
import com.ironpath.watch.DebugTrace
import com.ironpath.watch.Haptics
import com.ironpath.watch.R
import com.ironpath.watch.RestRuntime
import com.ironpath.watch.state.Format
import com.ironpath.watch.state.HeartRateStats
import com.ironpath.watch.state.IntervalPosition
import com.ironpath.watch.state.WalkSession
import com.ironpath.wearlink.Clock
import com.ironpath.wearlink.WorkClient
import com.ironpath.wearlink.WorkStore
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Foreground service for one interval walk: wakes at every segment boundary to buzz (auto-transitions), keeps an
 * Ongoing Activity with the segment countdown, reads heart rate from the wrist sensor and streams it to the phone
 * every 5 s, and logs the walk (duration, avg/max HR) when the timeline ends. Runs with the screen off.
 */
class IntervalWalkService : Service(), HeartRateMonitor.Listener {
    private val handler = Handler(Looper.getMainLooper())
    private var wakeLock: PowerManager.WakeLock? = null
    private var monitor: HeartRateMonitor? = null
    private var lastStream = 0L
    private var lastSave = 0L
    /** Running with the health type, so the heart-rate sensor works with the screen off. */
    private var health = false

    override fun onCreate() {
        super.onCreate()
        RestRuntime.channels(this)
        DebugTrace.record(this, "debug.service", "service" to "walk", "event" to "create")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val hadHealth = health
        if (!startInForeground()) { askToOpen(this); stopSelf(); return START_NOT_STICKY }
        running = true
        getSystemService(NotificationManager::class.java).cancel(ASK_OPEN)
        when (intent?.action) {
            ACTION_PAUSE -> WalkStore.update(this) { it.pause(SystemClock.elapsedRealtime()) }?.also { monitor?.pause() }
            ACTION_RESUME -> WalkStore.update(this) { it.resume(SystemClock.elapsedRealtime()) }?.also { monitor?.resume() }
            ACTION_FINISH -> { finishWalk(); return START_NOT_STICKY }
            // The phone completed the walk: its log is the record, so end here without logging.
            ACTION_STOP -> { WalkStore.clear(this); stopWalk(); return START_NOT_STICKY }
        }
        var walk = WalkStore.load(this)
        if (walk == null || walk.ended) { stopWalk(); return START_NOT_STICKY }
        // The sensor was refused while this ran without the health type; try again now that it has it.
        if (health && !hadHealth && walk.sensor != "ok") {
            monitor?.stop(); monitor = null
            walk = WalkStore.update(this) { it.copy(sensor = "ok") } ?: walk
        }
        if (monitor == null && walk.sensor != "denied") monitor = HeartRateMonitor(this, this).also { it.start() }
        else if (walk.sensor == "denied" && !HeartRatePermission.granted(this)) onSensor("denied")
        tick()
        return START_STICKY
    }

    /**
     * Health FGS type when heart rate is allowed (required for the sensor with the screen off), else special use.
     * Android refuses the health type from the background, so it falls back. False when every type is refused.
     */
    private fun startInForeground(): Boolean {
        val types = when {
            Build.VERSION.SDK_INT < 34 -> listOf(0)
            HeartRatePermission.granted(this) -> listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            else -> listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        }
        for (type in types) {
            try {
                ServiceCompat.startForeground(this, NOTIFICATION, notification(WalkStore.load(this)), type)
                health = type == ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH
                return true
            } catch (error: Exception) { android.util.Log.w(TAG, "Foreground type $type refused", error) }
        }
        return false
    }

    /** Announces the current segment once, refreshes the notification and sleeps until the next boundary. */
    private fun tick() {
        handler.removeCallbacksAndMessages(null)
        val clock = Clock.now(this)
        var walk = WalkStore.load(this) ?: run { stopWalk(); return }
        val position = walk.position(clock.elapsed, clock.wall, clock.boot)
        if (position.finished) { finishWalk(); return }
        if (position.pieceIndex != walk.announcedPiece) {
            // The first piece starts on the user's tap: no buzz for it, only for automatic transitions.
            if (walk.announcedPiece >= 0) Haptics.walkTransition(this, position.piece?.kind?.wire)
            walk = WalkStore.update(this) { it.copy(announcedPiece = position.pieceIndex) } ?: walk
        }
        update(walk, position)
        if (walk.paused) { releaseWake(); return }
        holdWake(position.totalRemainingMs + 10_000)
        handler.postDelayed({ tick() }, position.pieceRemainingMs.coerceIn(50, 60_000))
    }

    private fun update(walk: WalkSession, position: IntervalPosition) {
        try { getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification(walk, position)) }
        catch (error: SecurityException) { android.util.Log.w(TAG, "Walk notification not allowed", error) }
    }

    private fun notification(walk: WalkSession?, position: IntervalPosition? = null): Notification {
        val title = position?.piece?.title(walk!!.plan.cycles) ?: "Interval walk"
        val builder = NotificationCompat.Builder(this, RestRuntime.RUNNING_CHANNEL)
            .setSmallIcon(R.drawable.ic_timer).setContentTitle(title)
            .setCategory(NotificationCompat.CATEGORY_WORKOUT).setContentIntent(RestRuntime.open(this))
            .setLocalOnly(true).setOngoing(true).setOnlyAlertOnce(true).setSilent(true)
        if (walk == null || position == null) return builder.setContentText("Starting").build()
        val left = position.pieceRemainingMs
        val status = if (walk.paused) {
            builder.setContentText("Paused · ${Format.clock(left)} left")
            Status.Builder().addTemplate("Paused · $title").build()
        } else {
            builder.setContentText("${Format.clock(left)} left").setWhen(System.currentTimeMillis() + left)
                .setUsesChronometer(true).setChronometerCountDown(true)
            Status.Builder().addTemplate("$title #time#").addPart("time", Status.TimerPart(SystemClock.elapsedRealtime() + left)).build()
        }
        OngoingActivity.Builder(this, NOTIFICATION, builder).setStaticIcon(R.drawable.ic_timer)
            .setTouchIntent(RestRuntime.open(this)).setStatus(status).build().apply(this)
        return builder.build()
    }

    /** Samples since the last save; the persisted walk is updated every 5 s and at the end. */
    private var stats: HeartRateStats? = null

    override fun onHeartRate(bpm: Double) {
        val walk = WalkStore.load(this) ?: return
        if (walk.paused || walk.ended) return
        val next = (stats ?: walk.heartRate).add(bpm)
        stats = next
        val now = SystemClock.elapsedRealtime()
        if (now - lastSave >= SAVE_MS) { lastSave = now; persistStats() }
        if (now - lastStream >= STREAM_MS) { lastStream = now; stream(walk.copy(heartRate = next, sensor = "ok")) }
    }

    private fun persistStats() {
        val pending = stats ?: return
        WalkStore.update(this) { it.copy(heartRate = pending, sensor = "ok") }
    }

    override fun onSensor(state: String) {
        WalkStore.update(this) { it.copy(sensor = state) }
        if (state != "ok") stream(WalkStore.load(this) ?: return)
    }

    private fun stream(walk: WalkSession) {
        val sample = JSONObject().put("sessionId", walk.sessionId).put("setId", walk.setId)
            .put("bpm", walk.heartRate.latest ?: JSONObject.NULL).put("avg", walk.heartRate.average ?: JSONObject.NULL)
            .put("max", walk.heartRate.maxRounded ?: JSONObject.NULL).put("samples", walk.heartRate.samples)
            .put("measuredAtWall", System.currentTimeMillis().coerceAtLeast(0)).put("sensor", walk.sensor)
        val app = applicationContext
        io.execute { WorkClient.sendHeartRate(app, sample) }
    }

    /** Ends the walk and logs it as the step's completion; a refused save keeps the walk for a retry from the screen. */
    private fun finishWalk() {
        handler.removeCallbacksAndMessages(null)
        val clock = Clock.now(this)
        persistStats()
        val walk = WalkStore.update(this) { it.end(clock.elapsed, clock.wall, clock.boot) }
        monitor?.stop(); monitor = null
        if (walk != null) {
            Haptics.walkTransition(this, null)
            val app = applicationContext
            io.execute {
                save(app, walk)
                handler.post { stopWalk() }
            }
        } else stopWalk()
    }

    private fun stopWalk() {
        handler.removeCallbacksAndMessages(null)
        val running = monitor
        monitor = null
        // No monitor (finished already, or a restart that never created one): end any exercise we still own.
        if (running != null) running.stop() else HeartRateMonitor.endOwnedExercise(this)
        releaseWake()
        getSystemService(NotificationManager::class.java).cancel(NOTIFICATION)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun holdWake(ms: Long) {
        releaseWake()
        wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Ironpath:walk")
            .apply { acquire(ms.coerceIn(5_000, 3 * 60 * 60 * 1000L)) }
    }
    private fun releaseWake() { wakeLock?.let { if (it.isHeld) it.release() }; wakeLock = null }

    override fun onDestroy() {
        running = false
        DebugTrace.record(this, "debug.service", "service" to "walk", "event" to "destroy")
        handler.removeCallbacksAndMessages(null)
        monitor?.stop()
        releaseWake()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?) = null

    companion object {
        const val NOTIFICATION = 203
        private const val ASK_OPEN = 204
        private const val RETRY_MS = 500L
        const val ACTION_PAUSE = "com.ironpath.app.WALK_PAUSE"
        const val ACTION_RESUME = "com.ironpath.app.WALK_RESUME"
        const val ACTION_FINISH = "com.ironpath.app.WALK_FINISH"
        const val ACTION_STOP = "com.ironpath.app.WALK_STOP"
        private const val TAG = "IronpathWalk"
        private const val STREAM_MS = 5_000L
        private const val SAVE_MS = 5_000L

        /** The service is up in this process (a killed process resets it, like the service itself). */
        @Volatile var running = false
            private set
        private val io = Executors.newSingleThreadExecutor()

        /**
         * Starts the service (or sends it [action]) for the stored walk. Android refuses a foreground service started
         * from the background, which is how a phone-started walk arrives with the watch app closed; an exact alarm is
         * allowed to start one, so a refusal goes through an alarm. Without exact alarms it asks the user to open the
         * app. The stored walk is already up to date, so the retry needs no action. Never throws.
         */
        fun start(context: Context, action: String? = null) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, IntervalWalkService::class.java).setAction(action))
            } catch (error: IllegalStateException) {
                val exact = RestRuntime.precise(context)
                android.util.Log.i(TAG, "Walk service refused in the background; exact alarm: $exact")
                DebugTrace.record(context, "debug.walk", "event" to "serviceRefused", "exact" to exact)
                if (exact) context.getSystemService(AlarmManager::class.java).setExactAndAllowWhileIdle(
                    AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + RETRY_MS, retry(context))
                else askToOpen(context)
            }
        }

        /** Drops the walk without logging it: the phone completed it or closed its workout. */
        fun stop(context: Context) {
            WalkStore.clear(context)
            context.getSystemService(AlarmManager::class.java).cancel(retry(context))
            context.getSystemService(NotificationManager::class.java).cancel(ASK_OPEN)
            if (running) start(context, ACTION_STOP) else HeartRateMonitor.endOwnedExercise(context)
        }

        private fun retry(context: Context): PendingIntent = PendingIntent.getForegroundService(context, 0,
            Intent(context, IntervalWalkService::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

        private fun askToOpen(context: Context) {
            RestRuntime.channels(context)
            try {
                context.getSystemService(NotificationManager::class.java).notify(ASK_OPEN,
                    NotificationCompat.Builder(context, RestRuntime.ALERT_CHANNEL).setSmallIcon(R.drawable.ic_timer)
                        .setContentTitle("Interval walk running").setContentText("Open Ironpath to get the segment buzzes")
                        .setCategory(NotificationCompat.CATEGORY_WORKOUT).setContentIntent(RestRuntime.open(context))
                        .setAutoCancel(true).setLocalOnly(true).setOnlyAlertOnce(true).build())
            } catch (error: SecurityException) { android.util.Log.w(TAG, "Walk notification not allowed", error) }
        }

        /**
         * Logs an ended walk as the completion of its step (durationSeconds, avgHeartRate, maxHeartRate) and clears
         * it. Returns false (walk kept) when the store refuses, e.g. while the phone is finishing the workout.
         */
        fun save(context: Context, walk: WalkSession): Boolean = try {
            WorkStore(context).use { store ->
                val clock = Clock.now(context)
                store.logSet(walk.setId, JSONObject(), walk.changes(), clock.elapsed, clock.wall, clock.boot)
            }
            WalkStore.clear(context)
            runCatching { WorkClient.flush(context) }
            context.sendBroadcast(Intent(RestRuntime.CHANGED).setPackage(context.packageName))
            true
        } catch (error: Exception) {
            android.util.Log.w(TAG, "Walk not saved yet", error)
            false
        }
    }
}
