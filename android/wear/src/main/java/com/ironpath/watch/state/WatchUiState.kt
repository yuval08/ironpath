package com.ironpath.watch.state

/** Immutable view of `WorkStore.inspect()` plus the UI-local state the ViewModel owns. */

enum class Phase { Idle, Active, Finishing, PhoneControl, Closed, UpdateNeeded, Error }

/** Ordered by display priority (UI spec §6): the first entry wins. */
enum class SyncState { UpdateNeeded, NeedsReview, WaitingForPhone, SavedOnWatch, Synced }

/** Editable set fields, keyed by their wire names. */
enum class Field(val key: String) {
    Reps("reps"), RepsLeft("repsLeft"), RepsRight("repsRight"), Weight("weight"),
    /** Protocol 3: timePerSide holds, seconds. */
    DurationLeft("durationLeft"), DurationRight("durationRight"),
    /** Protocol 5: `time` holds, seconds. */
    Duration("durationSeconds"),
    /** Reps in reserve; optional, never pre-filled. */
    Rir("rir"),
    /** Protocol 3: the drop segment after a working set (SetResult.drops[0] on the phone). */
    DropReps("dropReps"), DropWeight("dropWeight");
    val isWeight get() = this == Weight || this == DropWeight
    val isDuration get() = this == Duration || this == DurationLeft || this == DurationRight
    companion object { fun of(key: String): Field? = entries.firstOrNull { it.key == key } }
}

data class SetValues(
    val completed: Boolean = false,
    val reps: Double? = null,
    val repsLeft: Double? = null,
    val repsRight: Double? = null,
    val weight: Double? = null,
    val durationLeft: Double? = null,
    val durationRight: Double? = null,
    val dropReps: Double? = null,
    val dropWeight: Double? = null,
    val dropCompleted: Boolean = false,
    val durationSeconds: Double? = null,
    val avgHeartRate: Double? = null,
    val maxHeartRate: Double? = null,
    val rir: Double? = null,
) {
    operator fun get(field: Field): Double? = when (field) {
        Field.Reps -> reps
        Field.RepsLeft -> repsLeft
        Field.RepsRight -> repsRight
        Field.Weight -> weight
        Field.DurationLeft -> durationLeft
        Field.DurationRight -> durationRight
        Field.DropReps -> dropReps
        Field.DropWeight -> dropWeight
        Field.Duration -> durationSeconds
        Field.Rir -> rir
    }
}

/** Protocol 3 ramp prescription: "12 reps @ 40% ≈ 25 kg". */
data class RampPlan(val reps: Int?, val percent: Double?, val note: String?, val weight: Double?)

/** Protocol 3 drop segment that follows this working set; rest waits for it. */
data class DropPlan(
    val drops: Int,
    val reductionPercent: Double,
    val repsLow: Int,
    val repsHigh: Int,
    val targetRir: Double,
    /** The phone's suggested drop weight (from the planned load); the watch prefers the logged weight. */
    val weight: Double?,
)

data class TimedPlan(val low: Int?, val high: Int?)

data class Step(
    val setId: String,
    val prescriptionId: String,
    val exerciseId: String,
    val name: String,
    val setNumber: Int,
    val workingNumber: Int,
    val workingTotal: Int,
    val isWarmUp: Boolean,
    /** 1-based index among this prescription's ramp sets; 0 for working sets. */
    val rampNumber: Int,
    val entryStyle: String,
    val loadType: String,
    val unit: String,
    val target: String,
    val recommendedWeight: Double?,
    val bandLabel: String?,
    val restAfter: Int,
    val supported: Boolean,
    val slot: String?,
    val group: Int,
    val review: Boolean,
    val pending: Boolean,
    val actual: SetValues,
    val ramp: RampPlan? = null,
    val drop: DropPlan? = null,
    val timed: TimedPlan? = null,
    val intervals: IntervalPlan? = null,
    /** Protocol 4: the phone's walk clock; null before the walk starts or from an older phone. */
    val walkClock: WalkClock? = null,
    /** [walkClock] predates a walk tap made on this watch: do not follow it yet. */
    val walkPending: Boolean = false,
    /** Protocol 5: the same set last time, as the phone shows it in grey. */
    val hint: SetValues? = null,
    /** Protocol 5: this exercise is logged in RIR. */
    val rirEffort: Boolean = false,
) {
    val perSide get() = entryStyle == "repsPerSide"
    val timedSides get() = entryStyle == "timePerSide"
    /** A hold measured in seconds, once or per side: the hold timer applies. */
    val hold get() = timedSides || entryStyle == "time"
    val showsRir get() = rirEffort && !isWarmUp && !walk
    val walk get() = entryStyle == "intervals" && intervals != null
    val hasWeight get() = loadType in WEIGHTED_LOADS
    val completed get() = actual.completed
    /** Completed working set whose drop is not logged yet. */
    val dropPending get() = drop != null && completed && !actual.dropCompleted
    /** Fields the watch may edit for this step, in display order. */
    val fields: List<Field>
        get() = when {
            walk -> emptyList()
            else -> measured + (if (hasWeight) listOf(Field.Weight) else emptyList()) + (if (showsRir) listOf(Field.Rir) else emptyList())
        }
    /** The fields that say how much was done: reps or seconds, once or per side. */
    val measured: List<Field>
        get() = when {
            timedSides -> listOf(Field.DurationLeft, Field.DurationRight)
            hold -> listOf(Field.Duration)
            perSide -> listOf(Field.RepsLeft, Field.RepsRight)
            else -> listOf(Field.Reps)
        }
    val position get() = if (isWarmUp) "Ramp $rampNumber" else "Set $workingNumber of $workingTotal"
    val title get() = if (slot != null) "$slot · $name" else name

    companion object { val WEIGHTED_LOADS = setOf("barbell", "dumbbell", "kettlebell", "machine") }
}

data class Workout(
    val epoch: String,
    val sessionId: String,
    val title: String,
    val revision: Long,
    val elapsedSeconds: Double,
    val elapsedRunning: Boolean,
    val elapsedReceivedElapsed: Long,
    val elapsedUncertain: Boolean,
    val vibrate: Boolean,
    val steps: List<Step>,
) {
    /** Elapsed workout seconds at device uptime [nowElapsed] (§1.4 elapsed rule). */
    fun elapsedAt(nowElapsed: Long): Double =
        elapsedSeconds + if (elapsedRunning && elapsedReceivedElapsed > 0)
            maxOf(0L, nowElapsed - elapsedReceivedElapsed) / 1000.0 else 0.0
}

data class Label(val title: String, val text: String)

data class NextUp(
    val setId: String,
    val prescriptionId: String,
    val name: String,
    val slot: String?,
    /** "set" when the next step continues the same prescription, else "exercise". */
    val kind: String,
    val position: String,
    val weight: Double?,
    val unit: String,
    val bandLabel: String?,
    val supported: Boolean,
    val label: Label,
)

data class RestAlert(val destination: String, val armed: Boolean, val reason: String)

data class RestUi(
    val timerId: String,
    val localRev: Long,
    val revision: Long?,
    val state: String,
    val endsElapsed: Long,
    val remainingMs: Long,
    val durationMs: Long,
    val origin: String,
    val sourceOp: String?,
    val next: Label?,
    val pendingSync: Boolean,
    val uncertain: Boolean,
    val recovery: String?,
    val test: Boolean,
    val alert: RestAlert?,
) {
    val running get() = state == "running"
    /** Remaining time measured against this device's uptime clock. */
    fun remainingAt(nowElapsed: Long): Long = if (running) maxOf(0L, endsElapsed - nowElapsed) else 0L
}

data class UndoUi(val opId: String, val setId: String, val label: String)

/** One changed field of the reviewed op; [conflict] marks the ones the user must choose between. */
data class ConflictField(val field: String, val phone: Any?, val watch: Any?, val conflict: Boolean = true)

data class Conflict(
    val id: String,
    val setId: String,
    val exerciseName: String,
    val position: String,
    val origin: String,
    val code: String,
    val reason: String,
    val fields: List<ConflictField>,
    val queuedResolution: String?,
) {
    val conflicting get() = fields.filter { it.conflict }
    /** Non-conflicting changes the op also carries (kept when "Use watch value" is chosen). */
    val alsoChanged get() = fields.filterNot { it.conflict }
}

data class Freeze(val id: String, val reason: String, val sinceWall: Long)

data class Closed(
    val sessionId: String,
    val reason: String,
    val done: Int,
    val total: Int,
    val elapsedSeconds: Long,
    val unsynced: Int,
)

data class SyncInfo(
    val pendingMutations: Int = 0,
    val receivedMutations: Int = 0,
    val pendingRestOps: Int = 0,
    val reviewCount: Int = 0,
    val phoneReachable: Boolean = false,
    val lastSyncedWall: Long? = null,
)

data class Peer(
    val protocol: Int? = null,
    /** The phone's hello lists protocol 3 (heart rate streaming, extension fields). */
    val ext: Boolean = false,
    val phoneVersion: String? = null,
    val watchVersion: String? = null,
    val updatePairKey: String? = null,
    val updateTarget: String? = null,
)

data class Alerts(val notifications: Boolean = true, val exact: Boolean = true)

data class Legacy(val blocked: Boolean, val canUndo: Boolean, val controlOwner: String?)

/** Parsed `inspect()` result. */
data class WatchSnapshot(
    val phase: Phase,
    val mode: String,
    val syncState: SyncState,
    val sync: SyncInfo,
    val peer: Peer,
    val workout: Workout?,
    val next: NextUp?,
    val rest: RestUi?,
    val undo: UndoUi?,
    val conflicts: List<Conflict>,
    val freeze: Freeze?,
    val closed: Closed?,
    val alerts: Alerts,
    val legacy: Legacy?,
    /** Protocol 3: set id of a completed working set whose drop comes next. */
    val pendingDrop: String? = null,
) {
    val steps get() = workout?.steps.orEmpty()
    fun step(setId: String?): Step? = setId?.let { id -> steps.firstOrNull { it.setId == id } }
    val runningRest get() = rest?.takeIf { it.running }
    val canUndo get() = undo != null || legacy?.canUndo == true

    companion object {
        val EMPTY = WatchSnapshot(Phase.Idle, "none", SyncState.Synced, SyncInfo(), Peer(), null, null, null,
            null, emptyList(), null, null, Alerts(), null)
    }
}

/** Short-lived flash line ("Next: A2", "Finish cancelled") with an uptime expiry. */
data class Flash(val text: String, val untilElapsed: Long)

/** Everything the composables need; screens receive slices of it plus lambdas. */
data class WatchUiState(
    val snapshot: WatchSnapshot = WatchSnapshot.EMPTY,
    val phase: Phase = Phase.Idle,
    val loaded: Boolean = false,
    val busy: Boolean = false,
    /** Set the user picked from Exercises or the next-up card; null follows `inspect().next`. */
    val selectedSetId: String? = null,
    /** True while the user peeks at the upcoming set during rest. */
    val peekDuringRest: Boolean = false,
    val editor: Editor? = null,
    val undoPillUntil: Long = 0,
    val flash: Flash? = null,
    val saveFailed: Boolean = false,
    val serviceFailed: Boolean = false,
    /** Local alert capability, refreshed on every poll. */
    val notificationsOn: Boolean = true,
    val preciseOn: Boolean = true,
    /** Inline result under the Settings test buttons; cleared after 4 s. */
    val testResult: Pair<String, String>? = null,
    /** The interval walk in progress on this watch (protocol 3), or one that ended but is not saved yet. */
    val walk: WalkSession? = null,
    /** The hold being timed on this watch. */
    val hold: HoldTimer? = null,
) {
    /** The set S2 shows: the hold being timed, else the explicit pick, else a pending drop, else the store's next step. */
    val currentStep: Step? get() = snapshot.step(hold?.setId) ?: snapshot.step(selectedSetId) ?: snapshot.step(snapshot.pendingDrop)
        ?: snapshot.step(snapshot.next?.setId)
    /** A walk in progress owns the first page; one that ended (saved or not) never hides a rest. */
    val showRest get() = snapshot.runningRest != null && !peekDuringRest && hold == null && walk?.ended != false
}
