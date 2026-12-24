package com.ironpath.watch.ui.walk

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text
import com.ironpath.watch.state.Format
import com.ironpath.watch.state.IntervalPlan
import com.ironpath.watch.state.Step
import com.ironpath.watch.state.WalkSession
import com.ironpath.watch.state.WatchUiState
import com.ironpath.watch.ui.components.ExerciseTitle
import com.ironpath.watch.ui.components.FixedScreen
import com.ironpath.watch.ui.components.primaryEdgeButtonSize
import com.ironpath.watch.ui.components.rememberNow
import com.ironpath.wearlink.Clock

/** Interval walk actions; the screen stays previewable with the no-op defaults. */
data class WalkActions(
    val onStart: (Step) -> Unit = {},
    val onPause: () -> Unit = {},
    val onResume: () -> Unit = {},
    val onFinish: () -> Unit = {},
    val onSave: () -> Unit = {},
    val onDiscard: () -> Unit = {},
)

/** The walk step: a start card, the live segment screen, or a "save walk" retry after a refused save. */
@Composable
fun WalkStep(step: Step, state: WatchUiState, actions: WalkActions) {
    val walk = state.walk
    when {
        walk != null && walk.setId == step.setId && walk.ended -> Unsaved(walk, state.busy, actions)
        walk != null && walk.setId == step.setId -> Running(walk, actions)
        step.completed -> Logged(step)
        else -> Start(step, state.busy || walk != null, actions)
    }
}

@Composable
private fun Start(step: Step, busy: Boolean, actions: WalkActions) {
    val plan = step.intervals ?: return
    FixedScreen(edgeButton = {
        EdgeButton(onClick = { actions.onStart(step) }, buttonSize = primaryEdgeButtonSize(), enabled = !busy) { Text("Start walk") }
    }) {
        ExerciseTitle(step.name, null)
        Text("${plan.totalSeconds / 60} min · ${plan.cycles} × ${plan.work.label}", style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        val cycle = if (plan.slowFirst) listOf(plan.recover, plan.work) else listOf(plan.work, plan.recover)
        Text(cycle.joinToString(" · ") { "${Format.seconds(it.seconds.toDouble())} ${it.label}" },
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        Text("Buzzes at every change", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** Current segment, its countdown, total remaining, next segment, heart rate; pause/resume and finish. */
@Composable
private fun Running(walk: WalkSession, actions: WalkActions) {
    val now = rememberNow(periodMs = 500)
    val clock = Clock(now, System.currentTimeMillis(), currentBoot())
    val position = walk.position(clock.elapsed, clock.wall, clock.boot)
    val piece = position.piece
    FixedScreen(edgeButton = {
        if (walk.paused) EdgeButton(onClick = actions.onResume, buttonSize = primaryEdgeButtonSize()) { Text("Resume") }
        else EdgeButton(onClick = actions.onPause, buttonSize = primaryEdgeButtonSize(),
            colors = ButtonDefaults.filledTonalButtonColors()) { Text("Pause") }
    }) {
        Text(piece?.title(walk.plan.cycles) ?: "Done", style = MaterialTheme.typography.titleMedium,
            color = when (piece?.kind) {
                IntervalPlan.Kind.Work -> MaterialTheme.colorScheme.primary
                IntervalPlan.Kind.Recover -> MaterialTheme.colorScheme.tertiary
                else -> MaterialTheme.colorScheme.onSurface
            })
        Text(Format.clock(position.pieceRemainingMs), style = MaterialTheme.typography.numeralMedium,
            modifier = Modifier.semantics { contentDescription = "${Format.clock(position.pieceRemainingMs)} left in this segment" })
        Text((if (walk.paused) "Paused · " else "") + "${Format.clock(position.totalRemainingMs)} total left",
            style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        val next = position.next
        val rpe = piece?.rpe
        Text(listOfNotNull(rpe, next?.let { "Next: ${it.title(walk.plan.cycles)}" }).joinToString(" · "),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            HeartRate(walk)
            CompactButton(onClick = actions.onFinish, colors = ButtonDefaults.filledTonalButtonColors(), label = { Text("Finish") })
        }
    }
}

@Composable
private fun HeartRate(walk: WalkSession) {
    val text = when (walk.sensor) {
        "denied" -> "HR off"
        "unavailable" -> "No HR"
        else -> walk.heartRate.latest?.let { Format.number(Math.round(it).toDouble()) } ?: "–"
    }
    Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Filled.Favorite, contentDescription = null, Modifier.size(14.dp), tint = MaterialTheme.colorScheme.error)
        Text(text, style = MaterialTheme.typography.labelMedium)
    }
}

@Composable
private fun Unsaved(walk: WalkSession, busy: Boolean, actions: WalkActions) {
    FixedScreen(edgeButton = {
        EdgeButton(onClick = actions.onSave, buttonSize = primaryEdgeButtonSize(), enabled = !busy) { Text("Save walk") }
    }) {
        ExerciseTitle(walk.name, null)
        Text("Walk finished · ${Format.clock(walk.endedActiveMs ?: 0)}", style = MaterialTheme.typography.labelMedium)
        walk.heartRate.average?.let {
            Text("Avg ${Format.number(it)} · max ${Format.number(walk.heartRate.maxRounded)} bpm", style = MaterialTheme.typography.bodySmall)
        }
        Text("Not saved yet. Open the phone, then save.", style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        CompactButton(onClick = actions.onDiscard, colors = ButtonDefaults.filledTonalButtonColors(), label = { Text("Discard") })
    }
}

@Composable
private fun Logged(step: Step) {
    FixedScreen {
        ExerciseTitle(step.name, null)
        Text("✓ Walk logged", style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
        val actual = step.actual
        actual.durationSeconds?.let { Text("${Format.clock((it * 1000).toLong())} walked", style = MaterialTheme.typography.bodySmall) }
        actual.avgHeartRate?.let {
            Text("Avg ${Format.number(it)} · max ${Format.number(actual.maxHeartRate)} bpm", style = MaterialTheme.typography.bodySmall)
        }
        Text("Add speed and distance on the phone", style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

/** The boot count Clock.now would report; the walk only uses it to compare against its own start. */
@Composable
private fun currentBoot(): Int {
    val context = androidx.compose.ui.platform.LocalContext.current
    return androidx.compose.runtime.remember { Clock.now(context).boot }
}
