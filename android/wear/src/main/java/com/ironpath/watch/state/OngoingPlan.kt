package com.ironpath.watch.state

/** What a stored-state change does to the workout's Ongoing Activity (watch-face icon + notification). */
enum class OngoingAction { Post, Replace, Update, Clear }

object OngoingPlan {
    /** A workout is on the watch and not finished, closed or idle. */
    fun shows(snapshot: WatchSnapshot): Boolean =
        snapshot.workout != null && snapshot.phase !in setOf(Phase.Idle, Phase.Closed)

    /**
     * [shownSessionId] is the session the posted Ongoing Activity belongs to (null when none). A new
     * workout posts it, a switch replaces it, a phone Finish (`closed`) clears it.
     */
    fun decide(shownSessionId: String?, snapshot: WatchSnapshot): OngoingAction {
        val session = snapshot.workout?.sessionId?.takeIf { shows(snapshot) }
        return when {
            session == null -> OngoingAction.Clear
            shownSessionId == null -> OngoingAction.Post
            shownSessionId != session -> OngoingAction.Replace
            else -> OngoingAction.Update
        }
    }
}
