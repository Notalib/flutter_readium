package dk.nota.flutterreadium.navigators

import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import dk.nota.flutterreadium.PluginLog
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.readium.navigator.media.tts.TtsEngine
import org.readium.navigator.media.tts.TtsEngineProvider
import org.readium.navigator.media.tts.android.AndroidTtsEngine
import org.readium.navigator.media.tts.android.AndroidTtsEngineProvider
import org.readium.navigator.media.tts.android.AndroidTtsPreferences
import org.readium.navigator.media.tts.android.AndroidTtsPreferencesEditor
import org.readium.navigator.media.tts.android.AndroidTtsSettings
import org.readium.r2.shared.ExperimentalReadiumApi
import org.readium.r2.shared.publication.Publication
import org.readium.r2.shared.util.Error
import org.readium.r2.shared.util.Language
import org.readium.r2.shared.util.Try
import java.util.Locale

private const val TAG = "ExternalTtsEngine"

/** Produces the audio file of an utterance and reports it, or the failure, on the main thread. */
typealias ExternalTtsSynthesizer = (text: String, language: String?, callback: (Result<String>) -> Unit) -> Unit

/** Asks Dart for the audio of an utterance over the `tts-engine` channel. */
object ExternalTtsBridge {
    /** Set by `ttsSetExternalEngine`; read when a TTS navigator is created. */
    var enabled = false

    private var channel: MethodChannel? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    fun attach(messenger: BinaryMessenger) {
        channel = MethodChannel(messenger, "dk.nota.flutter_readium/tts-engine")
    }

    fun detach() {
        channel = null
        enabled = false
    }

    fun synthesize(
        text: String,
        language: String?,
        callback: (Result<String>) -> Unit,
    ) {
        mainHandler.post {
            val channel =
                channel ?: run {
                    callback(Result.failure(IllegalStateException("The tts-engine channel is not attached")))
                    return@post
                }
            channel.invokeMethod(
                "synthesize",
                mapOf("text" to text, "language" to language),
                object : MethodChannel.Result {
                    override fun success(result: Any?) {
                        val path = result as? String
                        callback(
                            if (path != null) {
                                Result.success(path)
                            } else {
                                Result.failure(IllegalStateException("No audio file returned"))
                            },
                        )
                    }

                    override fun error(
                        errorCode: String,
                        errorMessage: String?,
                        errorDetails: Any?,
                    ) {
                        callback(Result.failure(IllegalStateException(errorMessage ?: errorCode)))
                    }

                    override fun notImplemented() {
                        callback(Result.failure(IllegalStateException("No external TTS synthesizer is set")))
                    }
                },
            )
        }
    }
}

/**
 * Creates [ExternalTtsEngine]s and delegates everything else to the platform provider, so the navigator keeps the
 * Android TTS settings, preferences editor and voice types.
 */
@OptIn(ExperimentalReadiumApi::class)
class ExternalTtsEngineProvider(
    private val delegate: AndroidTtsEngineProvider,
) : TtsEngineProvider<
        AndroidTtsSettings,
        AndroidTtsPreferences,
        AndroidTtsPreferencesEditor,
        AndroidTtsEngine.Error,
        AndroidTtsEngine.Voice,
    > by delegate {
    override suspend fun createEngine(
        publication: Publication,
        initialPreferences: AndroidTtsPreferences,
    ): Try<TtsEngine<AndroidTtsSettings, AndroidTtsPreferences, AndroidTtsEngine.Error, AndroidTtsEngine.Voice>, Error> {
        val resolver = { preferences: AndroidTtsPreferences ->
            AndroidTtsSettings(
                language = preferences.language ?: publication.metadata.language ?: Language(Locale.getDefault()),
                overrideContentLanguage = preferences.language != null,
                pitch = preferences.pitch ?: 1.0,
                speed = preferences.speed ?: 1.0,
                voices = preferences.voices ?: emptyMap(),
            )
        }
        return Try.success(ExternalTtsEngine(resolver, initialPreferences))
    }
}

/** A Readium [TtsEngine] that plays audio files produced by a Dart synthesizer. */
@OptIn(ExperimentalReadiumApi::class)
class ExternalTtsEngine(
    private val settingsResolver: (AndroidTtsPreferences) -> AndroidTtsSettings,
    initialPreferences: AndroidTtsPreferences,
    private val synthesizer: ExternalTtsSynthesizer = ExternalTtsBridge::synthesize,
) : TtsEngine<AndroidTtsSettings, AndroidTtsPreferences, AndroidTtsEngine.Error, AndroidTtsEngine.Voice> {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val mutableSettings = MutableStateFlow(settingsResolver(initialPreferences))
    private var listener: TtsEngine.Listener<AndroidTtsEngine.Error>? = null
    private var currentRequest: TtsEngine.RequestId? = null
    private var player: MediaPlayer? = null

    override val settings: StateFlow<AndroidTtsSettings> = mutableSettings.asStateFlow()

    override val voices: Set<AndroidTtsEngine.Voice> = emptySet()

    override fun submitPreferences(preferences: AndroidTtsPreferences) {
        mutableSettings.value = settingsResolver(preferences)
    }

    override fun setListener(listener: TtsEngine.Listener<AndroidTtsEngine.Error>?) {
        this.listener = listener
    }

    override fun speak(
        requestId: TtsEngine.RequestId,
        text: String,
        language: Language?,
    ) {
        mainHandler.post {
            interruptCurrent()
            currentRequest = requestId
            synthesizer(text, (language ?: settings.value.language).code) { result ->
                if (currentRequest != requestId) return@synthesizer
                result.fold(
                    onSuccess = { play(requestId, it) },
                    onFailure = {
                        PluginLog.w(TAG, "::speak. Synthesis failed: ${it.message}")
                        fail(requestId, AndroidTtsEngine.Error.Synthesis)
                    },
                )
            }
        }
    }

    override fun stop() {
        mainHandler.post { interruptCurrent() }
    }

    override fun close() {
        mainHandler.post {
            interruptCurrent()
            listener = null
        }
    }

    private fun play(
        requestId: TtsEngine.RequestId,
        path: String,
    ) {
        try {
            val mediaPlayer = MediaPlayer()
            player = mediaPlayer
            mediaPlayer.setAudioAttributes(
                AudioAttributes
                    .Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            mediaPlayer.setDataSource(path)
            mediaPlayer.prepare()
            mediaPlayer.setOnCompletionListener {
                if (currentRequest == requestId) {
                    releasePlayer()
                    currentRequest = null
                    listener?.onDone(requestId)
                }
            }
            mediaPlayer.setOnErrorListener { _, what, extra ->
                PluginLog.w(TAG, "::play. MediaPlayer error $what/$extra for $path")
                fail(requestId, AndroidTtsEngine.Error.Output)
                true
            }
            listener?.onStart(requestId)
            mediaPlayer.playbackParams = mediaPlayer.playbackParams.setSpeed(settings.value.speed.toFloat())
            mediaPlayer.start()
        } catch (e: Exception) {
            PluginLog.w(TAG, "::play. Cannot play $path: ${e.message}")
            fail(requestId, AndroidTtsEngine.Error.Output)
        }
    }

    private fun fail(
        requestId: TtsEngine.RequestId,
        error: AndroidTtsEngine.Error,
    ) {
        if (currentRequest != requestId) return
        releasePlayer()
        currentRequest = null
        listener?.onError(requestId, error)
    }

    private fun interruptCurrent() {
        val requestId = currentRequest ?: return
        currentRequest = null
        releasePlayer()
        listener?.onInterrupted(requestId)
    }

    private fun releasePlayer() {
        player?.let {
            it.setOnCompletionListener(null)
            it.setOnErrorListener(null)
            runCatching { it.stop() }
            it.release()
        }
        player = null
    }
}
