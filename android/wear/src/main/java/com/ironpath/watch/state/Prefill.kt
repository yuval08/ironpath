package com.ironpath.watch.state

/** Pre-fill rules from UI spec §5.1. The values shown are exactly what Done set logs. */
object Prefill {
    private val leadingInt = Regex("\\d+")

    /** First integer of a target such as "8-12" or "8 per side"; null when there is none. */
    fun targetReps(target: String): Double? = leadingInt.find(target)?.value?.toDoubleOrNull()

    /** Latest completed set of the same prescription that precedes [step] in snapshot order. */
    private fun previous(step: Step, steps: List<Step>): Step? =
        steps.takeWhile { it.setId != step.setId }.lastOrNull { it.prescriptionId == step.prescriptionId && it.completed }

    fun value(field: Field, step: Step, steps: List<Step>): Double? {
        step.actual[field]?.let { return it }
        val previous = previous(step, steps)
        return when (field) {
            Field.Weight -> previous?.actual?.weight ?: step.ramp?.weight ?: step.recommendedWeight
            Field.DurationLeft, Field.DurationRight -> step.timed?.low?.toDouble() ?: previous?.actual?.get(field)
            Field.DropReps -> step.drop?.repsLow?.toDouble()
            Field.DropWeight -> dropWeight(step)
            Field.Reps -> step.ramp?.reps?.toDouble() ?: targetReps(step.target) ?: previous?.actual?.get(field)
            else -> targetReps(step.target) ?: previous?.actual?.get(field)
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
