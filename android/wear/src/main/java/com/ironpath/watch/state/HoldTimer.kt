package com.ironpath.watch.state

import kotlin.math.roundToInt

/**
 * A timed hold (plank, carry, hang): get ready → hold → for two sides, switch → hold → done. Mirrors
 * src/utils/holdTimer.ts. Times are device uptime, so a late tick never stretches the hold.
 */
data class HoldTimer(
    val setId: String,
    val name: String,
    /** Target range in seconds; the hold ends by itself at the top. Without one it counts up until Stop. */
    val low: Int?,
    val high: Int?,
    val sides: Int,
    val phase: Phase,
    val phaseStarted: Long,
    /** Seconds held per finished side, left first. */
    val held: List<Int> = emptyList(),
) {
    enum class Phase { Ready, Hold, Switch, Done }

    private val target get() = high ?: low
    /** "Left" / "Right" for the side held now or next; null when the exercise has no sides. */
    val side get() = if (sides < 2) null else if (held.isEmpty()) "Left" else "Right"
    fun elapsedMs(now: Long) = (now - phaseStarted).coerceAtLeast(0)
    /** Milliseconds left in this phase; null for a hold without a target. */
    fun remainingMs(now: Long): Long? = length?.let { (it - elapsedMs(now)).coerceAtLeast(0) }
    private val length: Long? get() = when (phase) {
        Phase.Ready, Phase.Switch -> PREPARE_MS
        Phase.Hold -> target?.let { it * 1000L }
        Phase.Done -> null
    }
    /** The bottom of the target range is reached but the hold goes on. */
    fun pastLow(now: Long): Boolean {
        val floor = low ?: return false
        return phase == Phase.Hold && floor < (target ?: 0) && elapsedMs(now) >= floor * 1000L
    }

    /** Runs every phase change due by [now], each at its own time. */
    fun advance(now: Long): HoldTimer {
        var timer = this
        while (true) {
            val end = timer.phaseStarted + (timer.length ?: return timer)
            if (now < end) return timer
            timer = if (timer.phase == Phase.Hold) timer.record(timer.target!!, end) else timer.copy(phase = Phase.Hold, phaseStarted = end)
        }
    }

    /** The main button: ends this side now with the seconds really held, or skips the get-ready countdown. */
    fun tap(now: Long): HoldTimer {
        val timer = advance(now)
        return when (timer.phase) {
            Phase.Hold -> timer.record((timer.elapsedMs(now) / 1000.0).roundToInt().coerceAtLeast(1), now)
            Phase.Ready, Phase.Switch -> timer.copy(phase = Phase.Hold, phaseStarted = now)
            Phase.Done -> timer
        }
    }

    private fun record(seconds: Int, at: Long): HoldTimer {
        val all = held + seconds
        return copy(held = all, phase = if (all.size < sides) Phase.Switch else Phase.Done, phaseStarted = at)
    }

    /** Uptime of the next cue or phase change; null when only a tap can change anything. */
    fun nextChange(now: Long): Long? {
        val floor = low?.takeIf { phase == Phase.Hold && it < (target ?: 0) && !pastLow(now) }
        return (floor?.let { it * 1000L } ?: length)?.let { phaseStarted + it }
    }

    /** The cue to play when going from this state at [before] to [next] at [now]; null when nothing changed. */
    fun cue(before: Long, next: HoldTimer, now: Long): Cue? = when {
        next.phase == Phase.Switch || next.phase == Phase.Done -> if (next.phase != phase) Cue.End else null
        next.phase == Phase.Hold && (phase != Phase.Hold || next.held.size != held.size) -> Cue.Start
        !pastLow(before) && next.pastLow(now) -> Cue.Low
        else -> null
    }
    enum class Cue { Start, Low, End }

    /** The logged values: one duration, or left and right. */
    fun values(): Map<Field, Double?> =
        (if (sides < 2) listOf(Field.Duration) else listOf(Field.DurationLeft, Field.DurationRight))
            .mapIndexed { i, field -> field to held.getOrNull(i)?.toDouble() }.toMap()

    companion object {
        const val PREPARE_MS = 5000L
        fun start(step: Step, now: Long) = HoldTimer(step.setId, step.name, step.timed?.low, step.timed?.high,
            if (step.timedSides) 2 else 1, Phase.Ready, now)
    }
}
