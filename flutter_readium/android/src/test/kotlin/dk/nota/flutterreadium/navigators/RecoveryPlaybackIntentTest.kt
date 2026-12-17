package dk.nota.flutterreadium.navigators

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

internal class RecoveryPlaybackIntentTest {
    @Test
    fun `resumes when the player was playing and the app sent nothing since`() {
        // Covers playback started with play(fromLocator) or from the lock screen.
        assertTrue(shouldResumeAfterRecovery(playWhenReadyAtFailure = true, appIntentSinceFailure = null))
    }

    @Test
    fun `stays paused when the player was paused at the failure`() {
        assertFalse(shouldResumeAfterRecovery(playWhenReadyAtFailure = false, appIntentSinceFailure = null))
    }

    @Test
    fun `an app pause during recovery holds`() {
        assertFalse(shouldResumeAfterRecovery(playWhenReadyAtFailure = true, appIntentSinceFailure = false))
    }

    @Test
    fun `an app play during recovery resumes`() {
        assertTrue(shouldResumeAfterRecovery(playWhenReadyAtFailure = false, appIntentSinceFailure = true))
    }

    @Test
    fun `a pause while the rebuilt player is checked is not a failed attempt`() {
        assertEquals(RecoveryOutcome.PAUSED, recoveryOutcome(failed = false, playWhenReady = false, advanced = false))
    }

    @Test
    fun `a failed player is rebuilt even when paused`() {
        assertEquals(RecoveryOutcome.FAILED, recoveryOutcome(failed = true, playWhenReady = false, advanced = false))
    }

    @Test
    fun `recovery waits until playback advances`() {
        assertNull(recoveryOutcome(failed = false, playWhenReady = true, advanced = false))
        assertEquals(RecoveryOutcome.PLAYING, recoveryOutcome(failed = false, playWhenReady = true, advanced = true))
    }
}
