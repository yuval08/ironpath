package com.ironpath.watch.walk

import android.content.Context
import com.ironpath.watch.DebugTrace
import com.ironpath.watch.state.Step
import com.ironpath.watch.state.WalkSession
import com.ironpath.watch.state.WatchSnapshot
import com.ironpath.wearlink.Clock
import com.ironpath.wearlink.WorkStore

/**
 * Protocol 4: keeps the watch's interval walk on the phone's clock. The phone's `intervalLog` is the one clock;
 * every stored snapshot carries it as `intervals.clock`. A tap on the watch goes to the phone as a walk op
 * ([WorkStore.logWalk]) and the watch ignores the snapshot's clock until the phone has answered it and published
 * a snapshot at least as new as that answer, so an older snapshot never undoes the tap.
 */
object WalkSync {
    /** Applies the snapshot's walk clock to the local walk: start, pause, resume, re-anchor or stop. */
    @Synchronized fun reconcile(context: Context, snapshot: WatchSnapshot) {
        val workout = snapshot.workout ?: return
        val local = WalkStore.load(context)?.takeIf { it.sessionId == workout.sessionId }
        val step = if (local != null) snapshot.step(local.setId) ?: return
            else workout.steps.firstOrNull { it.walk && !it.completed && it.walkClock?.running == true } ?: return
        if (local?.ended == true) return
        val sync = WorkStore(context).use { it.walkSync(step.setId) }
        if (sync.optBoolean("pending") || workout.revision < sync.optLong("revision")) return
        if (step.completed) {
            // Finished on the phone: its log is the record. Stop the watch's timer without logging a second time.
            if (local != null) {
                DebugTrace.record(context, "debug.walk", "event" to "stop", "reason" to "phoneCompleted")
                IntervalWalkService.start(context, IntervalWalkService.ACTION_STOP)
            }
            return
        }
        val clock = step.walkClock ?: return // No clock (not started on the phone): never stop a running watch walk.
        val now = Clock.now(context)
        if (local == null) {
            val plan = step.intervals ?: return
            if (clock.activeAt(now.wall, plan.totalSeconds * 1000L) >= plan.totalSeconds * 1000L) return
            start(context, workout.sessionId, step, now)
                .alignTo(clock, now.elapsed, now.wall, now.boot)
                .also { WalkStore.save(context, it) }
            DebugTrace.record(context, "debug.walk", "event" to "follow", "action" to "start")
            IntervalWalkService.start(context, if (clock.running) null else IntervalWalkService.ACTION_PAUSE)
            return
        }
        // Read-modify-write under the store lock, so a heart-rate save in between is kept.
        var before: WalkSession? = null
        val aligned = WalkStore.update(context) { current ->
            before = current
            current.alignTo(clock, now.elapsed, now.wall, now.boot)
        } ?: return
        val previous = before ?: return
        if (aligned === previous) return
        val action = when {
            aligned.paused && !previous.paused -> IntervalWalkService.ACTION_PAUSE
            !aligned.paused && previous.paused -> IntervalWalkService.ACTION_RESUME
            else -> null
        }
        DebugTrace.record(context, "debug.walk", "event" to "follow", "action" to (action?.substringAfterLast('_')?.lowercase() ?: "reanchor"))
        IntervalWalkService.start(context, action)
    }

    private fun start(context: Context, sessionId: String, step: Step, now: Clock) =
        WalkSession(sessionId, step.setId, step.name, step.intervals!!, now.elapsed, now.wall, now.boot,
            sensor = if (HeartRatePermission.granted(context)) "ok" else "denied")
}
