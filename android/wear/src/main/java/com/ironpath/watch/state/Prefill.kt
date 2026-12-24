package com.ironpath.watch.state

/** Pre-fill rules from UI spec §5.1. The values shown are exactly what Done set logs. */
object Prefill {
    private val leadingInt = Regex("\\d+")

    /** First integer of a target such as "8-12" or "8 per side"; null when there is none. */
    fun targetReps(target: String): Double? = leadingInt.find(target)?.value?.toDoubleOrNull()

    /** Latest completed set of the same prescription and kind (ramp or working) that precedes [step] in snapshot order. */
    private fun previous(step: Step, steps: List<Step>): Step? = steps.takeWhile { it.setId != step.setId }
        .lastOrNull { it.prescriptionId == step.prescriptionId && it.isWarmUp == step.isWarmUp && it.completed }

    /**
     * What the set shows until the user changes it: its own value, then its own plan (ramp), then the same set last
     * time, and only then what was just lifted. A set never inherits the load of a set of another kind.
     */
    fun value(field: Field, step: Step, steps: List<Step>): Double? {
        step.actual[field]?.let { return it }
        val hint = step.hint?.get(field)
        val previous = previous(step, steps)?.actual?.get(field)
        return when (field) {
            Field.Weight -> step.ramp?.weight ?: hint ?: previous ?: step.recommendedWeight
            Field.Duration, Field.DurationLeft, Field.DurationRight -> hint ?: step.timed?.low?.toDouble() ?: previous
            Field.DropReps -> step.drop?.repsLow?.toDouble()
            Field.DropWeight -> dropWeight(step)
            // Effort is only ever what the user reports.
            Field.Rir -> null
            Field.Reps, Field.RepsLeft, Field.RepsRight ->
                step.ramp?.reps?.toDouble() ?: hint ?: targetReps(step.target) ?: previous
        }
    }

    fun values(step: Step, steps: List<Step>): Map<Field, Double?> = step.fields.associateWith { value(it, step, steps) }

    /** The drop editor's two values. */
    val DROP_FIELDS = listOf(Field.DropReps, Field.DropWeight)
    fun dropValues(step: Step, steps: List<Step>): Map<Field, Double?> = DROP_FIELDS.associateWith { value(it, step, steps) }

    /**
     * Logged working weight reduced by the drop's percentage, rounded to the rotary weight step; the phone's
     * suggestion when nothing is logged yet.
     */
    fun dropWeight(step: Step): Double? {
        val drop = step.drop ?: return null
        val base = step.actual.weight ?: return drop.weight
        val stepSize = LoadSteps.weightStep(step.loadType, step.unit)
        val reduced = base * (1 - drop.reductionPercent / 100.0)
        return Math.round(reduced / stepSize) * stepSize
    }
}
