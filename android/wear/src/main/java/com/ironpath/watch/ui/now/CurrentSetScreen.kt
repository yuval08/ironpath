package com.ironpath.watch.ui.now

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Phone
import androidx.compose.material.icons.filled.Warning
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text
import com.ironpath.watch.ui.components.primaryEdgeButtonSize
import com.ironpath.watch.WatchViewModel
import com.ironpath.watch.state.Editor
import com.ironpath.watch.state.Field
import com.ironpath.watch.state.Format
import com.ironpath.watch.state.Prefill
import com.ironpath.watch.state.Step
import com.ironpath.watch.state.WatchUiState
import com.ironpath.watch.ui.components.ExerciseTitle
import com.ironpath.watch.ui.components.FixedScreen
import com.ironpath.watch.ui.components.UndoPill
import com.ironpath.watch.ui.components.ValueTile
import com.ironpath.watch.ui.components.rememberNow
import com.ironpath.watch.ui.walk.WalkActions
import com.ironpath.watch.ui.walk.WalkStep

/** Actions S2 can trigger; kept as one bundle so screens stay previewable. */
data class CurrentSetActions(
    val onAdjust: (Field) -> Unit = {},
    val onDone: () -> Unit = {},
    val onNext: () -> Unit = {},
    val onReview: () -> Unit = {},
    val onExercises: () -> Unit = {},
    val onUndo: () -> Unit = {},
    /** Protocol 3: log the pending drop segment (rest starts after it). */
    val onDrop: () -> Unit = {},
    val walk: WalkActions = WalkActions(),
    /** Hold timer: start, the timer's main button (Stop / Start now), cancel. */
    val onStartHold: () -> Unit = {},
    val onTapHold: () -> Unit = {},
    val onCancelHold: () -> Unit = {},
)

/** S2: the logging screen. One tap on Done set logs the pre-filled values. */
@Composable
fun CurrentSetScreen(state: WatchUiState, actions: CurrentSetActions) {
    val steps = state.snapshot.steps
    val step = state.currentStep
    when {
        steps.isEmpty() -> Message("No sets to log on watch", "Use your phone for this workout.")
        step == null -> AllDone(actions.onExercises)
        !step.supported -> Unsupported(step, state, actions)
        step.dropPending -> DropSet(step, state, actions)
        step.walk -> WalkStep(step, state, actions.walk)
        state.hold != null -> HoldScreen(state.hold, step.slot, actions.onTapHold, actions.onCancelHold)
        else -> LogSet(step, state, actions)
    }
}

@Composable
private fun LogSet(step: Step, state: WatchUiState, actions: CurrentSetActions) {
    val prefill = Prefill.values(step, state.snapshot.steps)
    val editor = state.editor?.takeIf { it.setId == step.setId } ?: Editor.open(step)
    val values = editor.values(step, prefill)
    val repsReady = step.measured.all { values[it] != null }
    val enabled = !state.busy && !step.review && repsReady && (!step.completed || editor.dirty(step, prefill))
    // Seconds set by hand (or kept from a refused save) are logged as they are; otherwise time the hold.
    val timeIt = step.hold && !step.completed && step.measured.none { it in editor.touched }
    FixedScreen(edgeButton = {
        // An open review blocks logging this set, so resolving it becomes the one primary action.
        if (step.review) EdgeButton(onClick = actions.onReview, buttonSize = primaryEdgeButtonSize(), colors = reviewColors()) {
            Icon(Icons.Filled.Warning, contentDescription = null, Modifier.size(ButtonDefaults.ExtraSmallIconSize))
            Text("Review")
        } else if (timeIt) EdgeButton(onClick = actions.onStartHold, buttonSize = primaryEdgeButtonSize(), enabled = !state.busy) {
            Text("Start hold")
        } else EdgeButton(onClick = actions.onDone, buttonSize = primaryEdgeButtonSize(), enabled = enabled) {
            Text(if (step.completed) "Update set" else "Done set")
        }
    }) {
        StatusLine(state, actions.onUndo)
        ExerciseTitle(step.name, step.slot)
        if (step.completed) Text("✓ Logged", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
        Text(step.position, style = MaterialTheme.typography.labelMedium,
            color = if (step.isWarmUp) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.onSurfaceVariant)
        Tiles(step, values, editor, actions.onAdjust)
        val hint = when {
            step.ramp != null -> Format.ramp(step.ramp, step.unit)
            step.target.isNotBlank() -> "Target ${Format.target(step.target)}"
            else -> null
        }
        hint?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center) }
        // The drop follows this set at once, so say so before it is logged.
        if (step.drop != null && !step.completed) Text("Then ${Format.drop(step.drop)}", style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.tertiary, textAlign = TextAlign.Center)
    }
}

/** Drop segment right after its working set: no rest until it is logged; weight pre-filled at the reduction. */
@Composable
private fun DropSet(step: Step, state: WatchUiState, actions: CurrentSetActions) {
    val drop = step.drop ?: return
    val prefill = Prefill.dropValues(step, state.snapshot.steps)
    val editor = state.editor?.takeIf { it.setId == step.setId } ?: Editor.open(step)
    val values = editor.values(step, prefill, Prefill.DROP_FIELDS)
    val enabled = !state.busy && !step.review && values[Field.DropReps] != null
    FixedScreen(edgeButton = {
        EdgeButton(onClick = actions.onDrop, buttonSize = primaryEdgeButtonSize(), enabled = enabled) { Text("Done drop") }
    }) {
        StatusLine(state, actions.onUndo)
        ExerciseTitle(step.name, step.slot)
        Text("Drop set · now", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.tertiary)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)) {
            val reps = Format.number(values[Field.DropReps])
            ValueTile(reps, "reps", "Drop reps, $reps. Double tap to change.", { actions.onAdjust(Field.DropReps) }, Modifier.weight(1f),
                edited = Field.DropReps in editor.touched, stale = Field.DropReps in editor.stale)
            if (step.hasWeight) {
                val weight = Format.number(values[Field.DropWeight])
                ValueTile(weight, step.unit, "Drop weight, $weight ${unitName(step.unit)}. Double tap to change.",
                    { actions.onAdjust(Field.DropWeight) }, Modifier.weight(1f),
                    edited = Field.DropWeight in editor.touched, stale = Field.DropWeight in editor.stale)
            }
        }
        Text(Format.drop(drop) + " · RIR ${Format.number(drop.targetRir)}", style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

/** Reps or seconds, load, and optional RIR in one row, so all of them stay above the button on a 192 dp screen. */
@Composable
private fun Tiles(step: Step, values: Map<Field, Double?>, editor: Editor, onAdjust: (Field) -> Unit) {
    val measured = step.measured
    val sides = measured.size == 2
    val weighted = step.hasWeight || step.bandLabel != null
    val dense = weighted && step.showsRir
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(if (dense) 4.dp else 8.dp, Alignment.CenterHorizontally)) {
        val text = measured.joinToString(if (step.showsRir) "/" else " / ") { Format.number(values[it]) }
        val unit = (if (sides) "L/R " else "") + if (step.hold) "sec" else "reps"
        val spoken = (if (step.hold) "Hold seconds" else "Reps") + if (sides) " per side" else ""
        ValueTile(text, unit, "$spoken, $text. Double tap to change.", { onAdjust(measured.first()) },
            if (weighted || step.showsRir) Modifier.weight(if (!sides) 1f else if (weighted) 1.3f else 1.6f) else Modifier.fillMaxWidth(0.8f),
            edited = measured.any { it in editor.touched }, stale = measured.any { it in editor.stale }, dense = dense)
        if (step.hasWeight) {
            val load = Format.number(values[Field.Weight])
            ValueTile(load, step.unit, "Weight, $load ${unitName(step.unit)}. Double tap to change.", { onAdjust(Field.Weight) },
                Modifier.weight(1f), edited = Field.Weight in editor.touched, stale = Field.Weight in editor.stale, dense = dense)
        } else if (step.bandLabel != null) {
            // Bands are changed on the phone; the tile is read-only.
            ValueTile(step.bandLabel, "band", "Band, ${step.bandLabel}.", null, Modifier.weight(1f), textValue = true)
        }
        // Optional: "–" until the user sets it, and it never holds up Done set.
        if (step.showsRir) {
            val rir = Format.number(values[Field.Rir])
            ValueTile(rir, "RIR", if (values[Field.Rir] == null) "Reps in reserve, not set. Double tap to set."
                else "Reps in reserve, $rir. Double tap to change.", { onAdjust(Field.Rir) }, Modifier.weight(0.8f),
                edited = Field.Rir in editor.touched, stale = Field.Rir in editor.stale, dense = dense)
        }
    }
}

/** Undo pill for 6 s after Done set, otherwise the short "Next: A2" / "Finish cancelled" flash. */
@Composable
internal fun StatusLine(state: WatchUiState, onUndo: () -> Unit) {
    val now = rememberNow()
    val left = state.undoPillUntil - now
    val undo = state.snapshot.undo
    when {
        left > 0 && state.snapshot.canUndo ->
            UndoPill(undo?.label ?: "Undo set", left / WatchViewModel.UNDO_MS.toFloat(), onUndo, enabled = !state.busy)
        state.flash != null && now < state.flash.untilElapsed ->
            Text(state.flash.text, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
    }
}

@Composable
private fun reviewColors() = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.errorContainer,
    contentColor = MaterialTheme.colorScheme.onErrorContainer, iconColor = MaterialTheme.colorScheme.onErrorContainer)

@Composable
private fun Unsupported(step: Step, state: WatchUiState, actions: CurrentSetActions) {
    val hasNext = state.snapshot.steps.dropWhile { it.setId != step.setId }.drop(1).any { it.supported && !it.completed }
    FixedScreen(edgeButton = if (hasNext) ({
        EdgeButton(onClick = actions.onNext, buttonSize = primaryEdgeButtonSize()) { Text("Next") }
    }) else null) {
        StatusLine(state, actions.onUndo)
        ExerciseTitle(step.name, step.slot)
        Text(step.position, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (step.target.isNotBlank()) Text(step.target, style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.Phone, contentDescription = null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.primary)
            Text("Log on phone", style = MaterialTheme.typography.titleSmall)
        }
    }
}

@Composable
private fun AllDone(onExercises: () -> Unit) {
    FixedScreen(edgeButton = {
        EdgeButton(onClick = onExercises, buttonSize = primaryEdgeButtonSize()) { Text("Exercises") }
    }) {
        Icon(Icons.Filled.Check, contentDescription = null, Modifier.size(32.dp), tint = MaterialTheme.colorScheme.primary)
        Text("All sets done", style = MaterialTheme.typography.titleMedium)
        Text("Finish on your phone", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun Message(title: String, body: String) {
    FixedScreen {
        Text(title, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        Text(body, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

internal fun unitName(unit: String) = if (unit == "lb") "pounds" else "kilograms"
