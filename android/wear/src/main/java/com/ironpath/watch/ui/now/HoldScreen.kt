package com.ironpath.watch.ui.now

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text
import com.ironpath.watch.state.Format
import com.ironpath.watch.state.HoldTimer
import com.ironpath.watch.ui.components.ExerciseTitle
import com.ironpath.watch.ui.components.FixedScreen
import com.ironpath.watch.ui.components.primaryEdgeButtonSize
import com.ironpath.watch.ui.components.rememberNow

/** The hold timer: get ready, hold, switch sides. Finishing logs the set; Stop keeps the seconds really held. */
@Composable
fun HoldScreen(hold: HoldTimer, slot: String?, onTap: () -> Unit, onCancel: () -> Unit) {
    val now = rememberNow(periodMs = 100)
    val view = LocalView.current
    DisposableEffect(view) {
        view.keepScreenOn = true
        onDispose { view.keepScreenOn = false }
    }
    val holding = hold.phase == HoldTimer.Phase.Hold
    FixedScreen(edgeButton = {
        EdgeButton(onClick = onTap, buttonSize = primaryEdgeButtonSize()) { Text(if (holding) "Stop" else "Start now") }
    }) {
        ExerciseTitle(hold.name, slot)
        val side = hold.side
        Text(when (hold.phase) {
            HoldTimer.Phase.Ready -> if (side == null) "Get ready" else "Get ready · $side"
            HoldTimer.Phase.Switch -> "Switch sides · $side"
            else -> side ?: "Hold"
        }, style = MaterialTheme.typography.titleSmall,
            color = if (holding) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.tertiary)
        val clock = Format.clock(hold.remainingMs(now) ?: hold.elapsedMs(now))
        Text(clock, style = MaterialTheme.typography.numeralLarge, modifier = Modifier.semantics { contentDescription = clock })
        val target = listOfNotNull(hold.low, hold.high).distinct().joinToString("–")
        val held = hold.held.firstOrNull()
        Text(when {
            hold.pastLow(now) -> "Target reached, keep going"
            held != null -> "Left ${held}s"
            target.isNotEmpty() -> "Target $target s"
            else -> "Stop when you are done"
        }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        CompactButton(onClick = onCancel, colors = ButtonDefaults.filledTonalButtonColors(), label = { Text("Cancel") })
    }
}
