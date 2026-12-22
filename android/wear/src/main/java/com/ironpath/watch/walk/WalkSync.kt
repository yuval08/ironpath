package com.ironpath.watch.walk

import android.content.Context
import com.ironpath.watch.DebugTrace
import com.ironpath.watch.RestRuntime
import com.ironpath.watch.state.Step
import com.ironpath.watch.state.WalkSession
import com.ironpath.watch.state.WatchSnapshot
import com.ironpath.wearlink.Clock
import com.ironpath.wearlink.WorkStore

/**
 * Protocol 4: keeps the watch's interval walk on the phone's clock. The phone's `intervalLog` is the one clock;
 * every stored snapshot carries it as `intervals.clock`. A tap on the watch goes to the phone as a walk op
 * ([WorkStore.logWalk]); the store marks the step `walkPending` until a snapshot covers that op, and the watch
 * ignores the clock meanwhile, so an older snapshot never undoes the tap.
 */
object WalkSync {
    /**
     * A start/pause/resume tap: queues the op for the phone, then changes the local walk. Under the same lock as
     * [reconcile], which would otherwise see the changed walk without its op and put the phone's old clock back.
     * An older phone or a refused op (e.g. a full queue) leaves the watch on its own timer.
     */
    @Synchronized fun tap(context: Context, setId: String, action: String, atWall: Long, local: () -> WalkSession?): WalkSession? {
        try { WorkStore(context).use { it.logWalk(setId, action, atWall) } }
        catch (error: Exception) { android.util.Log.i("IronpathWatch", "Walk $action not sent to the phone", error) }
        return local()
    }

    /** Applies the phone's walk clock to the local walk: start, pause, resume, re-anchor or stop. */
    fun reconcile(context: Context, seen: WatchSnapshot) {
        // Runs on every poll: skip the lock and a second read while no walk is involved.
        if (WalkStore.load(context) == null && seen.workout?.steps?.none { it.walkClock?.running == true } != false) return
        follow(context)
    }

    /** Restarts the service for a walk in progress, e.g. to regain the heart-rate sensor once the app is open. */
    @Synchronized fun refreshService(context: Context) {
        if (WalkStore.load(context)?.ended == false) IntervalWalkService.start(context)
    }

    @Synchronized private fun follow(context: Context) {
        // Read under the lock: a snapshot taken before a tap would undo it.
        val snapshot = RestRuntime.read(context)
        val stored = WalkStore.load(context)
        val obsolete = stored?.obsolete(snapshot.workout) == true
        if (stored != null && obsolete) {
            DebugTrace.record(context, "debug.walk", "event" to "drop", "ended" to stored.ended, "activeMs" to (stored.endedActiveMs ?: "none"),
                "avgHeartRate" to (stored.heartRate.average ?: "none"), "maxHeartRate" to (stored.heartRate.maxRounded ?: "none"))
            // An ended walk's service is stopping by itself (it may be saving right now).
            if (stored.ended) WalkStore.clear(context) else stop(context, "workoutGone")
        }
        val workout = snapshot.workout ?: return
        val local = stored?.takeIf { !obsolete }
        if (local?.ended == true) return
        val step = if (local != null) snapshot.step(local.setId) ?: return
            else workout.steps.firstOrNull { it.walk && !it.completed && it.walkClock?.running == true } ?: return
        val clock = step.walkClock
        if (step.walkPending || (clock == null && !step.completed)) {
            // Our tap is newer than this clock, or the phone has none: never move the local walk.
            if (local != null) ensureService(context)
            return
        }
        if (step.completed) {
            // Finished on the phone: its log is the record. Stop the watch's timer without logging a second time.
            if (local != null) stop(context, "phoneCompleted")
            return
        }
        clock ?: return
        val now = Clock.now(context)
        if (local == null) {
            val plan = step.intervals ?: return
            if (clock.activeAt(now.wall, plan.totalSeconds * 1000L) >= plan.totalSeconds * 1000L) return
            WalkStore.save(context, start(context, workout.sessionId, step, now).alignTo(clock, now.elapsed, now.wall, now.boot))
            DebugTrace.record(context, "debug.walk", "event" to "follow", "action" to "start")
            IntervalWalkService.start(context)
            return
        }
        // Read-modify-write under the store lock, so a heart-rate save in between is kept.
        var before: WalkSession? = null
        val aligned = WalkStore.update(context) { current ->
            before = current
            current.alignTo(clock, now.elapsed, now.wall, now.boot)
        } ?: return
        val previous = before ?: return
        if (aligned === previous) { ensureService(context); return }
        val action = when {
            aligned.paused && !previous.paused -> IntervalWalkService.ACTION_PAUSE
            !aligned.paused && previous.paused -> IntervalWalkService.ACTION_RESUME
            else -> null
        }
        DebugTrace.record(context, "debug.walk", "event" to "follow", "action" to (action?.substringAfterLast('_')?.lowercase() ?: "reanchor"))
        IntervalWalkService.start(context, action)
    }

    /** An in-step walk whose service never started (refused) or died: start it again. */
    private fun ensureService(context: Context) {
        if (!IntervalWalkService.running) IntervalWalkService.start(context)
    }

    private fun stop(context: Context, reason: String) {
        DebugTrace.record(context, "debug.walk", "event" to "stop", "reason" to reason)
        IntervalWalkService.stop(context)
    }

    private fun start(context: Context, sessionId: String, step: Step, now: Clock) =
        WalkSession(sessionId, step.setId, step.name, step.intervals!!, now.elapsed, now.wall, now.boot,
            sensor = if (HeartRatePermission.granted(context)) "ok" else "denied")
}
