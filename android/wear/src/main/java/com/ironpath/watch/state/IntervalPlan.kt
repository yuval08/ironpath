package com.ironpath.watch.state

/**
 * Interval walk structure (protocol 3 step `intervals`): warm-up, [cycles] × (work + recover), cool-down.
 * With [slowFirst] (protocol 5) each cycle runs recover before work.
 * Total seconds = warmUpSeconds + cycles × (work + recover) + coolDownSeconds, as `intervalTotalSeconds` on the phone.
 */
data class IntervalPlan(
    val warmUpSeconds: Int,
    val cycles: Int,
    val work: Segment,
    val recover: Segment,
    val coolDownSeconds: Int,
    val slowFirst: Boolean = false,
) {
    data class Segment(val seconds: Int, val label: String, val rpeLow: Double, val rpeHigh: Double)

    enum class Kind(val wire: String) { WarmUp("warmUp"), Work("work"), Recover("recover"), CoolDown("coolDown") }

    /** One timed piece of the walk. [index] is 0 for warm-up/cool-down and 1..cycles for work/recover. */
    data class Piece(val kind: Kind, val index: Int, val seconds: Int, val label: String, val rpe: String?) {
        /** "Warm-up", "Fast 2 of 5", "Recovery 2 of 5", "Cool-down". */
        fun title(cycles: Int): String = when (kind) {
            Kind.WarmUp -> "Warm-up"
            Kind.CoolDown -> "Cool-down"
            else -> "$label $index of $cycles"
        }
    }

    /** Pieces in order; zero-length warm-up/cool-down are left out. */
    val pieces: List<Piece> by lazy {
        buildList {
            if (warmUpSeconds > 0) add(Piece(Kind.WarmUp, 0, warmUpSeconds, "Warm-up", null))
            for (i in 1..cycles) {
                val fast = Piece(Kind.Work, i, work.seconds, work.label, rpe(work))
                val slow = Piece(Kind.Recover, i, recover.seconds, recover.label, rpe(recover))
                addAll(if (slowFirst) listOf(slow, fast) else listOf(fast, slow))
            }
            if (coolDownSeconds > 0) add(Piece(Kind.CoolDown, 0, coolDownSeconds, "Cool-down", null))
        }
    }

    val totalSeconds: Int get() = warmUpSeconds + cycles * (work.seconds + recover.seconds) + coolDownSeconds

    private fun rpe(segment: Segment): String? {
        if (segment.rpeLow <= 0 && segment.rpeHigh <= 0) return null
        val low = Format.number(segment.rpeLow)
        val high = Format.number(segment.rpeHigh)
        return if (low == high) "RPE $low" else "RPE $low–$high"
    }
}

/**
 * The phone's walk clock (protocol 4 `intervals.clock`): [activeMs] of closed spans plus, while it runs, the time
 * since [runningSinceWall]. The phone's `intervalLog` is the one clock; the watch lines its walk up with this.
 */
data class WalkClock(val activeMs: Long, val runningSinceWall: Long?) {
    val running get() = runningSinceWall != null
    /** Active ms at wall time [nowWall], capped at [totalMs]. */
    fun activeAt(nowWall: Long, totalMs: Long): Long =
        (activeMs + (runningSinceWall?.let { (nowWall - it).coerceAtLeast(0) } ?: 0)).coerceIn(0, totalMs)
}

/** Where the walk is after [activeMs] of running (not paused) time. Pure, so the service and screen agree. */
data class IntervalPosition(
    val pieceIndex: Int,
    val piece: IntervalPlan.Piece?,
    /** Milliseconds left in the current piece (0 when finished). */
    val pieceRemainingMs: Long,
    val totalRemainingMs: Long,
    val next: IntervalPlan.Piece?,
    val finished: Boolean,
)

object IntervalTimeline {
    fun position(plan: IntervalPlan, activeMs: Long): IntervalPosition {
        val pieces = plan.pieces
        val total = plan.totalSeconds * 1000L
        val at = activeMs.coerceAtLeast(0)
        var start = 0L
        for ((i, piece) in pieces.withIndex()) {
            val end = start + piece.seconds * 1000L
            if (at < end) return IntervalPosition(i, piece, end - at, total - at, pieces.getOrNull(i + 1), false)
            start = end
        }
        return IntervalPosition(pieces.size, null, 0, 0, null, true)
    }

    /** Active milliseconds at which the next transition after [activeMs] happens, or null when finished. */
    fun nextBoundary(plan: IntervalPlan, activeMs: Long): Long? {
        var end = 0L
        for (piece in plan.pieces) {
            end += piece.seconds * 1000L
            if (activeMs < end) return end
        }
        return null
    }
}
