package dk.nota.flutterreadium

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

internal class FlutterAudioPreferencesTest {
    @Test
    fun `fromMap reads updateIntervalSecs, also when Dart sends an int`() {
        assertEquals(0.5, FlutterAudioPreferences.fromMap(mapOf("updateIntervalSecs" to 0.5)).updateIntervalSecs)
        assertEquals(1.0, FlutterAudioPreferences.fromMap(mapOf("updateIntervalSecs" to 1)).updateIntervalSecs)
    }

    @Test
    fun `a missing updateIntervalSecs stays null so the default applies`() {
        assertNull(FlutterAudioPreferences.fromMap(emptyMap<String, Any>()).updateIntervalSecs)
    }

    @Test
    fun `plus keeps the current interval when the update has none`() {
        val prefs = FlutterAudioPreferences(updateIntervalSecs = 0.3) + FlutterAudioPreferences()
        assertEquals(0.3, prefs.updateIntervalSecs)
    }
}
