package dk.nota.flutterreadium.navigators

import org.junit.Assert.assertFalse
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
}
