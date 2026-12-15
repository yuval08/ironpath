package com.ironpath.watch.walk

import android.app.Notification
import android.app.NotificationManager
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

    override fun onCreate() {
        super.onCreate()
        RestRuntime.channels(this)
        DebugTrace.record(this, "debug.service", "service" to "walk", "event" to "create")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startInForeground()
        when (intent?.action) {
            ACTION_PAUSE -> WalkStore.update(this) { it.pause(SystemClock.elapsedRealtime()) }?.also { monitor?.pause() }
            ACTION_RESUME -> WalkStore.update(this) { it.resume(SystemClock.elapsedRealtime()) }?.also { monitor?.resume() }
            ACTION_FINISH -> { finishWalk(); return START_NOT_STICKY }
            // The phone completed the walk: its log is the record, so end here without logging.
            ACTION_STOP -> { WalkStore.clear(this); stopWalk(); return START_NOT_STICKY }
        }
        val walk = WalkStore.load(this)
        if (walk == null || walk.ended) { stopWalk(); return START_NOT_STICKY }
        if (monitor == null && walk.sensor != "denied") monitor = HeartRateMonitor(this, this).also { it.start() }
        else if (walk.sensor == "denied" && !HeartRatePermission.granted(this)) onSensor("denied")
        tick()
        return START_STICKY
    }

    /** Health FGS type when heart rate is allowed (required for the sensor with the screen off), else special use. */
    private fun startInForeground() {
        val type = when {
            Build.VERSION.SDK_INT < 29 -> 0
            Build.VERSION.SDK_INT >= 34 && HeartRatePermission.granted(this) -> ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH
            Build.VERSION.SDK_INT >= 34 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            else -> 0
        }
        try { ServiceCompat.startForeground(this, NOTIFICATION, notification(WalkStore.load(this)), type) }
        catch (error: Exception) {
            android.util.Log.w(TAG, "Health foreground type refused; continuing as special use", error)
            if (Build.VERSION.SDK_INT >= 34) ServiceCompat.startForeground(this, NOTIFICATION, notification(WalkStore.load(this)),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        }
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
        DebugTrace.record(this, "debug.service", "service" to "walk", "event" to "destroy")
        handler.removeCallbacksAndMessages(null)
        monitor?.stop()
        releaseWake()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?) = null

    companion object {
        const val NOTIFICATION = 203
        const val ACTION_PAUSE = "com.ironpath.app.WALK_PAUSE"
        const val ACTION_RESUME = "com.ironpath.app.WALK_RESUME"
        const val ACTION_FINISH = "com.ironpath.app.WALK_FINISH"
        const val ACTION_STOP = "com.ironpath.app.WALK_STOP"
        private const val TAG = "IronpathWalk"
        private const val STREAM_MS = 5_000L
        private const val SAVE_MS = 5_000L
        private val io = Executors.newSingleThreadExecutor()

        fun start(context: Context, action: String? = null) {
            ContextCompat.startForegroundService(context, Intent(context, IntervalWalkService::class.java).setAction(action))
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
