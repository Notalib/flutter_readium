package dk.nota.flutterreadium.navigators

import android.os.Looper
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.readium.navigator.media.tts.TtsEngine
import org.readium.navigator.media.tts.android.AndroidTtsEngine
import org.readium.navigator.media.tts.android.AndroidTtsPreferences
import org.readium.navigator.media.tts.android.AndroidTtsSettings
import org.readium.r2.shared.ExperimentalReadiumApi
import org.readium.r2.shared.util.Language
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@OptIn(ExperimentalReadiumApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class ExternalTtsEngineTest {
    private class Call(
        val text: String,
        val language: String?,
        val callback: (Result<String>) -> Unit,
    )

    private class RecordingListener : TtsEngine.Listener<AndroidTtsEngine.Error> {
        val events = mutableListOf<String>()

        override fun onStart(requestId: TtsEngine.RequestId) {
            events += "start:${requestId.value}"
        }

        override fun onRange(
            requestId: TtsEngine.RequestId,
            range: IntRange,
        ) {
            events += "range:${requestId.value}"
        }

        override fun onInterrupted(requestId: TtsEngine.RequestId) {
            events += "interrupted:${requestId.value}"
        }

        override fun onFlushed(requestId: TtsEngine.RequestId) {
            events += "flushed:${requestId.value}"
        }

        override fun onDone(requestId: TtsEngine.RequestId) {
            events += "done:${requestId.value}"
        }

        override fun onError(
            requestId: TtsEngine.RequestId,
            error: AndroidTtsEngine.Error,
        ) {
            events += "error:${requestId.value}:${error::class.simpleName}"
        }
    }

    private val calls = mutableListOf<Call>()
    private val listener = RecordingListener()
    private lateinit var engine: ExternalTtsEngine

    @Before
    fun setUp() {
        engine =
            ExternalTtsEngine(
                settingsResolver = { prefs ->
                    AndroidTtsSettings(
                        language = prefs.language ?: Language("fr"),
                        overrideContentLanguage = false,
                        pitch = 1.0,
                        speed = prefs.speed ?: 1.0,
                        voices = emptyMap(),
                    )
                },
                initialPreferences = AndroidTtsPreferences(),
                synthesizer = { text, language, callback -> calls += Call(text, language, callback) },
            )
        engine.setListener(listener)
    }

    private fun idle() = shadowOf(Looper.getMainLooper()).idle()

    @Test
    fun `speak sends the utterance text and language to the synthesizer`() {
        engine.speak(TtsEngine.RequestId("1"), "Bonjour.", Language("fr-FR"))
        idle()

        assertEquals(1, calls.size)
        assertEquals("Bonjour.", calls[0].text)
        assertEquals("fr-FR", calls[0].language)
    }

    @Test
    fun `speak falls back to the settings language`() {
        engine.speak(TtsEngine.RequestId("1"), "Bonjour.", null)
        idle()

        assertEquals("fr", calls[0].language)
    }

    @Test
    fun `a synthesis failure is reported as a synthesis error`() {
        engine.speak(TtsEngine.RequestId("1"), "Bonjour.", null)
        idle()
        calls[0].callback(Result.failure(IllegalStateException("boom")))

        assertEquals(listOf("error:1:Synthesis"), listener.events)
    }

    @Test
    fun `an unreadable audio file is reported as an output error`() {
        engine.speak(TtsEngine.RequestId("1"), "Bonjour.", null)
        idle()
        calls[0].callback(Result.success("/does/not/exist.wav"))

        assertEquals(listOf("error:1:Output"), listener.events)
    }

    @Test
    fun `stop interrupts the pending utterance and ignores its late audio`() {
        engine.speak(TtsEngine.RequestId("1"), "Bonjour.", null)
        idle()
        engine.stop()
        idle()
        calls[0].callback(Result.success("/tmp/late.wav"))

        assertEquals(listOf("interrupted:1"), listener.events)
    }

    @Test
    fun `a new utterance interrupts the previous one`() {
        engine.speak(TtsEngine.RequestId("1"), "Un.", null)
        engine.speak(TtsEngine.RequestId("2"), "Deux.", null)
        idle()
        calls[0].callback(Result.failure(IllegalStateException("late")))

        assertEquals(listOf("interrupted:1"), listener.events)
        assertEquals(2, calls.size)
    }

    @Test
    fun `submitted preferences update the settings`() {
        engine.submitPreferences(AndroidTtsPreferences(speed = 1.5))

        assertEquals(1.5, engine.settings.value.speed, 0.0)
    }
}
