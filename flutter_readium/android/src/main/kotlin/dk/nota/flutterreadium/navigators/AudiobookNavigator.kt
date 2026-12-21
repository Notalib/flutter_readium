package dk.nota.flutterreadium.navigators

import android.os.Bundle
import android.os.SystemClock
import androidx.media3.common.Player
import dk.nota.flutterreadium.ControlPanelInfoType
import dk.nota.flutterreadium.FlutterAudioPreferences
import dk.nota.flutterreadium.PluginLog
import dk.nota.flutterreadium.PluginMediaServiceFacade
import dk.nota.flutterreadium.PublicationError
import dk.nota.flutterreadium.PublicationErrorException
import dk.nota.flutterreadium.ReadiumReader
import dk.nota.flutterreadium.cleanHref
import dk.nota.flutterreadium.copyWithTimeFragment
import dk.nota.flutterreadium.copyWithTocHref
import dk.nota.flutterreadium.events.ReadiumError
import dk.nota.flutterreadium.events.ReadiumErrorDetails
import dk.nota.flutterreadium.flattenChildren
import dk.nota.flutterreadium.throttleLatest
import dk.nota.flutterreadium.time
import dk.nota.flutterreadium.timeWithDuration
import dk.nota.flutterreadium.withMainContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import org.readium.adapter.exoplayer.audio.ExoPlayerEngine
import org.readium.adapter.exoplayer.audio.ExoPlayerEngineProvider
import org.readium.adapter.exoplayer.audio.ExoPlayerNavigatorFactory
import org.readium.adapter.exoplayer.audio.ExoPlayerPreferences
import org.readium.adapter.exoplayer.audio.ExoPlayerSettings
import org.readium.navigator.media.audio.AudioNavigator
import org.readium.r2.navigator.extensions.normalizeLocator
import org.readium.r2.navigator.extensions.time
import org.readium.r2.shared.DelicateReadiumApi
import org.readium.r2.shared.ExperimentalReadiumApi
import org.readium.r2.shared.InternalReadiumApi
import org.readium.r2.shared.publication.Link
import org.readium.r2.shared.publication.Locator
import org.readium.r2.shared.publication.Publication
import org.readium.r2.shared.util.DebugError
import org.readium.r2.shared.util.Error
import org.readium.r2.shared.util.getOrElse
import org.readium.r2.shared.util.units.Hz
import org.readium.r2.shared.util.units.hz
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

private const val TAG = "AudioNavigator"

/** Same default as iOS and web. */
private const val DEFAULT_UPDATE_INTERVAL_SECS = 0.2

/** Max time [goToLocator] waits for ExoPlayer to reflect a seek before giving up. */
private val SEEK_SETTLE_TIMEOUT = 5.seconds

/**
 * Offset tolerance when matching playback position against the seek target. ExoPlayer
 * rarely lands exactly on the requested offset, so treat "close enough" as arrived.
 */
private val SEEK_MATCH_TOLERANCE = 1500.milliseconds

internal fun shouldWatchForResourceLoading(
    playWhenReady: Boolean,
    ended: Boolean,
    suppressed: Boolean,
): Boolean = playWhenReady && !ended && !suppressed

/**
 * Whether recovery plays the rebuilt player: as the failed player was, unless a play or pause
 * from the app, lock screen or notification came since the failure.
 */
internal fun shouldResumeAfterRecovery(
    playWhenReadyAtFailure: Boolean,
    intentSinceFailure: Boolean?,
): Boolean = intentSinceFailure ?: playWhenReadyAtFailure

internal enum class RecoveryOutcome { PLAYING, PAUSED, FAILED }

/**
 * How a recovery attempt ended, or null while it is undecided. A paused player never advances,
 * so a pause ends the attempt instead of counting as a failure.
 */
internal fun recoveryOutcome(
    failed: Boolean,
    playWhenReady: Boolean,
    advanced: Boolean,
): RecoveryOutcome? =
    when {
        failed -> RecoveryOutcome.FAILED
        !playWhenReady -> RecoveryOutcome.PAUSED
        advanced -> RecoveryOutcome.PLAYING
        else -> null
    }

internal class AudioResourceLoadingWatchdog(
    private val timeoutMillis: Long,
) {
    private var resourceIndex: Int? = null
    private var startOffset: Duration? = null
    var deadlineMillis: Long? = null
        private set
    private var reported = false

    fun arm(
        resourceIndex: Int,
        offset: Duration,
        nowMillis: Long,
    ) {
        this.resourceIndex = resourceIndex
        startOffset = offset
        deadlineMillis = nowMillis + timeoutMillis
        reported = false
    }

    fun observe(
        playbackRequested: Boolean,
        resourceIndex: Int,
        offset: Duration,
        nowMillis: Long,
    ): Boolean {
        if (!playbackRequested) {
            reset()
            return false
        }

        if (this.resourceIndex != resourceIndex) {
            arm(resourceIndex, offset, nowMillis)
            return false
        }

        if (startOffset?.let { offset > it + 100.milliseconds } == true) {
            reset(resourceIndex)
            return false
        }

        val deadline = deadlineMillis ?: return false
        if (reported || nowMillis < deadline) return false
        deadlineMillis = null
        reported = true
        return true
    }

    fun reset(resourceIndex: Int? = null) {
        this.resourceIndex = resourceIndex
        startOffset = null
        deadlineMillis = null
        reported = false
    }
}

const val CURRENT_TIMEBASE_LOCATOR_KEY = "currentTimebaseLocator"

const val AUDIO_PREFERENCES_KEY = "audioPreferencesKey"

/**
 * Navigator for pure Audiobook publications using Readium's AudioNavigator.
 */
@ExperimentalCoroutinesApi
@OptIn(ExperimentalReadiumApi::class)
open class AudiobookNavigator(
    publication: Publication,
    timebasedListener: TimebasedListener,
    initialLocator: Locator?,
    private var preferences: FlutterAudioPreferences,
) : TimebasedNavigator<AudioNavigator.Playback>(publication, timebasedListener, initialLocator) {
    /**
     * The AudioNavigator provided by Readium..
     */
    protected var audioNavigator: AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>? = null

    /**
     * The MediaServiceFacade to manage MediaSession interactions, notifications, etc.
     */
    protected var mediaServiceFacade: PluginMediaServiceFacade? = null

    /**
     * Recovery loop for retryable audio streaming failures. Non-null while a recovery
     * attempt sequence is in flight.
     */
    private var recoveryJob: Job? = null

    /** Whether the failed player was set to play when recovery started. */
    @Volatile
    private var playWhenReadyAtFailure: Boolean = false

    /**
     * The last play or pause since recovery started, from the app or the media session, or
     * null if none. Recovery reads it so a pause made during a retry holds.
     */
    @Volatile
    private var intentSinceFailure: Boolean? = null

    /**
     * Snapshotted at construction time from [ReadiumReader.audioRecoveryPolicy] — per the
     * plugin's "no mid-stream reconfiguration" contract, a policy change via
     * `setAudioRecoveryPolicy` only takes effect for the next-opened publication.
     */
    private val recoveryPolicy = ReadiumReader.audioRecoveryPolicy

    private val resourceLoadingWatchdog =
        AudioResourceLoadingWatchdog(
            timeoutMillis = (recoveryPolicy.stallTimeoutSeconds * 1000).toLong(),
        )
    private var resourceLoadingWatchdogJob: Job? = null

    /**
     * Explicit terminal-failure latch. Must not be inferred from the last emitted
     * TimebasedState: state churn during a rebuild can otherwise cause a stale
     * "not failed" read right after a terminal failure was emitted.
     */
    private var isTerminallyFailed: Boolean = false

    /**
     * Set once in [dispose]. Recovery/rebuild are cooperatively cancellable, so a rebuild
     * already past its last suspension point could otherwise install a fresh player after
     * the publication was closed. This latch makes dispose authoritative: no recovery
     * starts and no rebuilt navigator is retained once it is set.
     */
    private var disposed: Boolean = false

    /**
     * While a recovery attempt is in flight, the rebuilt navigator's own Buffering/Ready
     * state churn is suppressed - only the pinned Loading state (already emitted when the
     * attempt started) is visible to clients.
     */
    private var isRecovering: Boolean = false

    /**
     * Monotonically increasing counter identifying the latest [createNavigatorBounded]
     * call; bumped again when a create is abandoned on timeout. See [isAbandoned].
     */
    private var rebuildEpoch = 0

    /**
     * Cover art bytes, shared across every [DatabaseMediaMetadataFactory] this navigator
     * constructs. A rebuild creates a fresh factory each time, so without a shared cache a
     * retry after a network failure would re-fetch the cover over the same broken network.
     */
    private val coverImageCache = AtomicReference<ByteArray?>()

    private fun buildNavigatorFactory(): ExoPlayerNavigatorFactory? =
        ExoPlayerNavigatorFactory(
            publication,
            ExoPlayerEngineProvider(ReadiumReader.application, metadataProvider = { pub ->
                DatabaseMediaMetadataFactory(
                    publication = publication,
                    trackCount = pub.readingOrder.size,
                    controlPanelInfoType =
                        preferences.controlPanelInfoType
                            ?: ControlPanelInfoType.STANDARD,
                    coverCache = coverImageCache,
                )
            }, configuration = ExoPlayerEngine.Configuration(positionRefreshRate = positionRefreshRate())),
        )

    /** Upstream polls the position at 2 Hz unless told otherwise; match the other platforms. */
    private fun positionRefreshRate(): Hz {
        val intervalSecs = (preferences.updateIntervalSecs ?: DEFAULT_UPDATE_INTERVAL_SECS).coerceAtLeast(0.05)
        return (1.0 / intervalSecs).hz
    }

    /**
     * Runs [create] on the main context in a detached coroutine and waits at most
     * [AudioRecoveryPolicy.connectionTimeoutSeconds] for it, returning null on timeout.
     *
     * The detachment is deliberate: under a dead network, upstream `createNavigator` can sit
     * in a blocking socket read that cooperative cancellation cannot interrupt, so a plain
     * `withTimeoutOrNull { withMainContext { ... } }` would wait forever for the block to
     * finish cancelling. Here the wait is simply abandoned - never joined - and the epoch is
     * bumped so the stuck create discards itself instead of resolving later (once
     * connectivity returns) as a zombie: [create] must check [isAbandoned] with the epoch it
     * receives after any suspension and before installing or returning a navigator.
     */
    private suspend fun createNavigatorBounded(
        create: suspend (epoch: Int) -> AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>?,
    ): AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>? {
        val epoch = ++rebuildEpoch
        val timeoutMs = (recoveryPolicy.connectionTimeoutSeconds * 1000).toLong()
        val deferred = async { withMainContext { create(epoch) } }

        return withTimeoutOrNull(timeoutMs) { deferred.await() } ?: run {
            rebuildEpoch++ // the abandoned create must fail its own isAbandoned check
            deferred.cancel() // cooperative only; may be ignored while blocked on I/O
            null
        }
    }

    /** True when [dispose] ran or [epoch]'s create was superseded/abandoned - discard its result. */
    private fun isAbandoned(epoch: Int): Boolean = disposed || epoch != rebuildEpoch

    override suspend fun initNavigator() {
        if (!publication.conformsTo(Publication.Profile.AUDIOBOOK)) {
            PluginLog.e(
                TAG,
                "::initNavigator - doesn't conform to audiobook profile - ${publication.metadata.conformsTo}",
            )
            throw Exception("Publication doesn't conform to audiobook profile")
        }

        if (publication.readingOrder.isEmpty()) {
            PluginLog.e(TAG, "::initNavigator - missing reading order")
            throw Exception("Publication is missing its reading order, cannot be opened as an audiobook")
        }

        if (publication.readingOrder.any { it.duration == 0.0 }) {
            PluginLog.e(
                TAG,
                "::initNavigator - has at least one readium order item with duration = 0",
            )
            throw Exception("Publication has at least one readium order item with duration = 0")
        }

        // Create AudioNavigatorFactory
        val navigatorFactory = buildNavigatorFactory()

        if (navigatorFactory == null) {
            // TODO: Better Error handling, if the book isn't an audiobook the factory is null.
            PluginLog.e(TAG, "::initNavigator - Couldn't create AudioNavigatorFactory")
            throw Exception("Couldn't create AudioNavigatorFactory")
        }

        // Bound the initial create the same way the recovery rebuild is bounded: with no
        // navigator yet the resource-loading watchdog can't help, so opening a remote audiobook with no
        // connectivity would otherwise suspend here forever (silent, no error). On timeout,
        // surface a terminal error event and throw - consistent with the create-error path.
        val newNavigator =
            createNavigatorBounded { epoch ->
                val nav =
                    navigatorFactory
                        .createNavigator(
                            this@AudiobookNavigator.initialLocator,
                            preferences.toExoPlayerPreferences(),
                        ).getOrElse { error ->
                            PluginLog.e(TAG, "::initNavigator - $error")
                            throw PublicationErrorException(PublicationError.invoke(error))
                        }
                if (isAbandoned(epoch)) {
                    nav.close() // close instead of leaking a live player nobody will install
                    throw CancellationException("::initNavigator - create abandoned")
                }
                nav
            } ?: run {
                val href = this@AudiobookNavigator.initialLocator?.href?.toString()
                PluginLog.e(
                    TAG,
                    "::initNavigator - createNavigator timed out after ${recoveryPolicy.connectionTimeoutSeconds}s",
                )
                ReadiumReader.emitError(
                    ReadiumError(
                        message = "Timed out preparing audio playback",
                        code = "AudioStreamNetworkError",
                        data = ReadiumErrorDetails(href = href),
                    ),
                )
                throw Exception("Timed out preparing audio playback")
            }

        withMainContext {
            if (disposed) {
                newNavigator.close()
                throw Exception("Publication disposed while preparing audio playback")
            }

            audioNavigator = newNavigator
            applyVolume(newNavigator)
            setupNavigatorListeners()
        }
    }

    /**
     * Tears down and rebuilds the underlying [AudioNavigator] at [locator]. Required for
     * recovery: upstream never replaces a failed player item for the same resource index
     * (`AudioEngine`/`AudioNavigator` expose no re-prepare API, only `close()`), so the only
     * way to retry playback is a fresh navigator instance, per `AudioNavigatorFactory`.
     *
     * Returns the new navigator, or null if the factory / rebuild step failed.
     */
    private suspend fun rebuildNavigator(locator: Locator?): AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>? {
        if (disposed) return null
        val navigatorFactory =
            buildNavigatorFactory() ?: run {
                PluginLog.e(TAG, "::rebuildNavigator - Couldn't create AudioNavigatorFactory")
                return null
            }

        // Bound the rebuild so a create stuck on a dead network can never block the recovery
        // loop from proceeding to the next attempt. A null result (timeout or create failure)
        // is treated as a failed attempt by the caller.
        return createNavigatorBounded { epoch ->
            audioNavigator?.close()
            mediaServiceFacade?.closeSession()

            val newNavigator =
                navigatorFactory
                    .createNavigator(locator, preferences.toExoPlayerPreferences())
                    .getOrElse { error ->
                        PluginLog.e(TAG, "::rebuildNavigator - $error")
                        null
                    } ?: return@createNavigatorBounded null

            if (isAbandoned(epoch)) {
                newNavigator.close() // close instead of installing a zombie navigator
                return@createNavigatorBounded null
            }

            audioNavigator = newNavigator
            applyVolume(newNavigator)
            setupNavigatorListeners()

            try {
                val mediaSession =
                    mediaServiceFacade ?: PluginMediaServiceFacade(ReadiumReader.application).also { mediaServiceFacade = it }
                mediaSession.openSession(newNavigator) { isPlaying -> onIsPlayingFromPlayer(isPlaying) }
            } catch (e: Exception) {
                PluginLog.e(TAG, "::rebuildNavigator - failed to reopen MediaSession: ${e.message}")
            }

            newNavigator
        } ?: run {
            PluginLog.e(
                TAG,
                "::rebuildNavigator - no navigator within ${recoveryPolicy.connectionTimeoutSeconds}s (timeout or create failure); attempt failed",
            )
            null
        }
    }

    private fun initMediaServiceFacade() {
        mediaServiceFacade =
            PluginMediaServiceFacade(ReadiumReader.application).apply {
                session
                    .flatMapLatest { it?.navigator?.playback ?: MutableStateFlow(null) }
                    .mapNotNull { playback -> playback?.state as? AudioNavigator.State }
                    .distinctUntilChanged()
                    .onEach { state ->
                        when (state) {
                            AudioNavigator.State.Ready, AudioNavigator.State.Buffering -> {
                                // Do nothing
                            }

                            is AudioNavigator.State.Ended -> {
                                PluginLog.d(
                                    TAG,
                                    "::initNavigator - playback ended, stopping navigator.",
                                )
                                stopMediaServiceFacade()
                            }

                            is AudioNavigator.State.Failure<*> -> {
                                PluginLog.e(TAG, "::initNavigator - failure: ${state.error}")
                                // onPlaybackError(state.error)
                            }
                        }
                    }.launchIn(this@AudiobookNavigator)
            }
    }

    override suspend fun play(fromLocator: Locator?) {
        intentSinceFailure = true
        // A client-initiated retry after terminal failure: the failed player is never
        // reusable (no re-prepare API), so rebuild fresh at the requested/last locator.
        if (isTerminallyFailed) {
            PluginLog.d(TAG, "::play - retrying after terminal failure")
            isTerminallyFailed = false
            recoveryJob?.cancel()
            recoveryJob = null

            val resumeLocator = fromLocator ?: state[CURRENT_TIMEBASE_LOCATOR_KEY] as? Locator
            val navigator =
                rebuildNavigator(resumeLocator) ?: run {
                    PluginLog.e(TAG, "::play - rebuild failed, cannot retry")
                    return
                }
            withMainContext { navigator.play() }
            armResourceLoadingWatchdog(navigator)
            return
        }

        withMainContext {
            if (fromLocator != null) {
                goToLocator(fromLocator)
            }

            try {
                val navigator = ensureNavigatorWithOpenMediaSession()
                navigator.play()
                armResourceLoadingWatchdog(navigator)
            } catch (e: Exception) {
                PluginLog.e(TAG, "::play - error opening MediaSession: ${e.message}")
                return@withMainContext
            }
        }
    }

    override suspend fun pause() {
        intentSinceFailure = false
        val navigator = ensureNavigator()
        resetResourceLoadingWatchdog(navigator.playback.value.index)

        withMainContext {
            navigator.pause()
        }
    }

    override suspend fun resume() {
        intentSinceFailure = true
        val navigator = ensureNavigatorWithOpenMediaSession()

        withMainContext {
            // TODO: Do we need to check if already playing?
            navigator.play()
            armResourceLoadingWatchdog(navigator)
        }
    }

    /** A play or pause from the lock screen or notification, which bypasses [play] and [pause]. */
    fun onMediaSessionPlayWhenReady(playWhenReady: Boolean) {
        intentSinceFailure = playWhenReady
    }

    override suspend fun goBackward() {
        val navigator = ensureNavigator()

        withMainContext {
            navigator.skip((-preferences.seekInterval).seconds)
        }
    }

    override suspend fun goForward() {
        val navigator = ensureNavigator()

        withMainContext {
            navigator.skip((preferences.seekInterval).seconds)
        }
    }

    override suspend fun goToLocator(locator: Locator) {
        skipToLocator(locator)
    }

    /**
     * Seeks like [goToLocator], then returns upstream's locator at the landed position, or null
     * if the seek did not land. Upstream derives `currentLocator` from playback asynchronously,
     * so it is awaited, with an extra second because its `t=` is in whole seconds.
     */
    @OptIn(InternalReadiumApi::class)
    suspend fun goToLocatorAndAwaitLocator(locator: Locator): Locator? {
        val (itemIndex, offset) = skipToLocator(locator) ?: return null
        val navigator = ensureNavigator()
        val href = navigator.readingOrder.items[itemIndex].href

        return withTimeoutOrNull(SEEK_SETTLE_TIMEOUT) {
            navigator.currentLocator.first { current ->
                val time = current.locations.time ?: return@first false
                current.href == href && abs((time - offset).inWholeMilliseconds) <= (SEEK_MATCH_TOLERANCE + 1.seconds).inWholeMilliseconds
            }
        }
    }

    /** Returns the reading-order index and offset it landed on, or null if the seek did not land. */
    @OptIn(InternalReadiumApi::class)
    private suspend fun skipToLocator(locator: Locator): Pair<Int, Duration>? {
        val navigator = ensureNavigator()

        val targetSeek =
            withMainContext {
                val itemIndex =
                    navigator.readingOrder.items
                        .indexOfFirst { it.href == locator.href }
                        .takeIf { it > -1 }

                if (itemIndex == null) {
                    PluginLog.e(
                        TAG,
                        "::skipToLocator - ${locator.href} not found in navigator's readingOrder",
                    )
                    return@withMainContext null
                }

                val item = navigator.readingOrder.items[itemIndex]
                val timeOffset = locator.locations.timeWithDuration(item.duration)
                if (timeOffset == null) {
                    PluginLog.w(
                        TAG,
                        "::skipToLocator - couldn't find timeOffset from starting file over.",
                    )
                }

                val resolvedOffset = timeOffset ?: Duration.ZERO
                navigator.skipTo(itemIndex, resolvedOffset)
                itemIndex to resolvedOffset
            } ?: return null

        val (targetItemIndex, targetOffset) = targetSeek

        // skipTo() is fire-and-forget: ExoPlayer applies the seek asynchronously, so
        // navigator.playback still reports the old index/offset for a short window. Block
        // until it reflects the target before returning, so an awaited goToLocator followed
        // by play(null) resumes from the seeked position rather than the stale one.
        val didReachTarget =
            withTimeoutOrNull(SEEK_SETTLE_TIMEOUT) {
                navigator.playback.first { playback ->
                    playback.index == targetItemIndex &&
                        abs((playback.offset - targetOffset).inWholeMilliseconds) <= SEEK_MATCH_TOLERANCE.inWholeMilliseconds
                }
            } != null

        if (!didReachTarget) {
            PluginLog.w(
                TAG,
                "::skipToLocator - timed out waiting for playback index=$targetItemIndex @ $targetOffset after skipTo(${locator.href})",
            )
            return null
        }
        return targetSeek
    }

    override suspend fun seekTo(offset: Double) {
        val navigator = ensureNavigator()

        withMainContext {
            navigator.skip(offset.seconds)
        }
    }

    @OptIn(DelicateReadiumApi::class, InternalReadiumApi::class)
    override suspend fun seekToProgression(progression: Double): Boolean {
        if (progression !in 0.0..1.0) {
            PluginLog.d(
                TAG,
                "::seekToProgression - progression $progression is not between 0.0 and 1.0",
            )
            return false
        }

        return withMainContext {
            val navigator = ensureNavigator()
            val player = navigator.asMedia3Player()

            val currentLocator = navigator.currentLocator.value

            // Find duration of the current item.
            // First try to get it from the player, because it is more precise, if that fails, get it from the navigator's reading order.
            val duration =
                player.duration.milliseconds.inWholeSeconds.takeIf {
                    // player.duration is -9223372036854775 when the duration is unknown, so we check if it's a positive number before using
                    it > 0
                }
                    ?: navigator.readingOrder.items
                        .firstOrNull { it.href == currentLocator.href }
                        ?.duration
                        ?.inWholeSeconds
                    ?: 0

            PluginLog.w(TAG, "::seekToProgression - couldn't find duration of current item, defaulting to 0")

            val timeOffset = duration * progression

            val locator =
                publication
                    .normalizeLocator(currentLocator)
                    .copyWithTimeFragment(timeOffset)

            PluginLog.d(
                TAG,
                "::seekToProgression - navigate to ${locator.href} @ ${locator.locations.time}",
            )

            navigator.go(locator)

            return@withMainContext true
        }
    }

    private suspend fun ensureNavigator(): AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences> {
        if (audioNavigator == null) initNavigator()
        return audioNavigator!!
    }

    private suspend fun ensureNavigatorWithOpenMediaSession(): AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences> {
        return withMainContext {
            val navigator = ensureNavigator()
            try {
                if (mediaServiceFacade == null) {
                    PluginLog.d(TAG, "::navigatorWithOpenMediaSession - init MediaServiceFacade")
                    initMediaServiceFacade()
                }

                val mediaSession = mediaServiceFacade!!
                if (mediaSession.session.value == null) {
                    PluginLog.d(TAG, "::navigatorWithOpenMediaSession - open session")
                    mediaSession.openSession(navigator) { isPlaying ->
                        onIsPlayingFromPlayer(isPlaying)
                    }
                }
            } catch (e: Exception) {
                PluginLog.e(
                    TAG,
                    "::navigatorWithOpenMediaSession - failed to open MediaSession: $e",
                )
            }

            return@withMainContext navigator
        }
    }

    /**
     * Stop the current audioNavigator. This is needed because we have to restart it when navigating.
     */
    private suspend fun stopAudioNavigator() {
        withMainContext {
            audioNavigator?.let { navigator ->
                // Save currentLocator.
                initialLocator = navigator.currentLocator.value
            }

            stopMediaServiceFacade()

            audioNavigator?.close()
            audioNavigator = null
        }
    }

    private suspend fun stopMediaServiceFacade() {
        withMainContext {
            mediaServiceFacade?.closeSession()
            mediaServiceFacade = null
        }
    }

    /** Writes [ReadiumReader.audioVolume] to the current player, if there is one. */
    suspend fun applyVolume() {
        val navigator =
            audioNavigator ?: run {
                PluginLog.d(TAG, "::applyVolume - no navigator yet, applied on creation")
                return
            }
        withMainContext { applyVolume(navigator) }
    }

    /** Must run on the main thread, like every Media3 player call. */
    private fun applyVolume(navigator: AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>) {
        navigator.asMedia3Player().volume = ReadiumReader.audioVolume.toFloat()
    }

    /**
     * Updates Audio preferences, does not override current preferences if props are null
     */
    suspend fun updatePreferences(prefs: FlutterAudioPreferences) {
        preferences += prefs

        val navigator =
            audioNavigator ?: run {
                PluginLog.d(TAG, "::updatePreferences - called without navigator")
                return
            }

        withMainContext {
            navigator.submitPreferences(preferences.toExoPlayerPreferences())
        }
    }

    override fun setupNavigatorListeners() {
        val navigator =
            audioNavigator ?: run {
                PluginLog.e(TAG, "::setupNavigatorListeners - navigator is null")
                return
            }

        // Listen to state changes
        navigator.playback
            .throttleLatest(100.milliseconds)
            .distinctUntilChangedBy { pb ->
                "${pb.state}|${pb.playWhenReady}|${pb.index}"
            }.onEach { pb ->
                onPlaybackStateChanged(pb)
            }.launchIn(this)
            .let { jobs.add(it) }

        navigator.playback
            .throttleLatest(100.milliseconds)
            .onEach { pb -> updateResourceLoadingWatchdog(navigator, pb) }
            .launchIn(this)
            .let { jobs.add(it) }

        // Handle buffered changes
        navigator.playback
            .throttleLatest(250.milliseconds)
            .distinctUntilChangedBy { pb -> pb.buffered }
            .onEach { pb ->
                timebaseListener.onTimebasedBufferChanged(pb.buffered)
            }.launchIn(this)
            .let { jobs.add(it) }

        // Handle current locator changes
        navigator.currentLocator
            .throttleLatest(100.milliseconds)
            .distinctUntilChanged()
            .onEach { locator ->
                onCurrentLocatorChanges(locator)
                state[CURRENT_TIMEBASE_LOCATOR_KEY] = locator
            }.launchIn(this)
            .let { jobs.add(it) }

        navigator.settings
            .onEach { s ->
                PluginLog.d(TAG, "::setupNavigatorListeners - AudioNavigator settings changed: $s")
            }.launchIn(this)
            .let { jobs.add(it) }
    }

    @OptIn(InternalReadiumApi::class)
    override fun onCurrentLocatorChanges(locator: Locator) {
        var emittingLocator = locator

        locator.locations.time?.let { time ->
            var matchedTocItem: Link? = null
            val cleanHref = locator.href.cleanHref().path
            for (link in publication.tableOfContents.flattenChildren().filter {
                it.href
                    .resolve()
                    .cleanHref()
                    .path == cleanHref
            }) {
                val tocTime = link.href.time ?: continue
                if (tocTime > time) {
                    break
                }
                matchedTocItem = link
            }

            matchedTocItem?.href?.resolve()?.let {
                emittingLocator = emittingLocator.copyWithTocHref(it)
            }
        }

        super.onCurrentLocatorChanges(emittingLocator)
    }

    override fun onPlaybackStateChanged(pb: AudioNavigator.Playback) {
        when (pb.state) {
            is AudioNavigator.State.Failure<*> -> {
                // Latched terminal failure: once emitted, further failures are noise
                // from the (already torn down) navigator - ignore until play() retries.
                if (isTerminallyFailed) return

                val audioState = pb.state as AudioNavigator.State.Failure<*>
                val error = audioState.error

                PluginLog.e(
                    TAG,
                    "::onPlaybackStateChanged - audio error: Message=${error.message} cause=${error.cause}",
                )

                when (val action = error.audioStreamAction()) {
                    AudioStreamErrorAction.Retry -> {
                        startRecovery(error, terminalCode = "AudioStreamNetworkError", playWhenReady = pb.playWhenReady)
                    }

                    is AudioStreamErrorAction.Fail -> {
                        val href = (state[CURRENT_TIMEBASE_LOCATOR_KEY] as? Locator ?: initialLocator)?.href?.toString()
                        enterTerminalFailure(error, code = action.code, href = href, httpStatus = error.audioStreamHttpStatus())
                    }
                }
            }

            else -> {
                // Suppress the rebuilt navigator's own Buffering/Ready churn while a
                // recovery attempt is in flight, and any churn from a zombie navigator
                // after a terminal failure - only the pinned Loading state (already
                // emitted by startRecovery) should reach clients.
                if (isRecovering || isTerminallyFailed) return
                super.onPlaybackStateChanged(pb)
            }
        }
    }

    /**
     * Bounded exponential-backoff recovery loop for a retryable audio streaming failure.
     * Mirrors iOS's `FlutterAudioNavigator._recoveryTask`: per attempt, emits an
     * informational `AudioStreamRetry` error event and pins the timebased state to Loading,
     * then rebuilds the navigator at the last known locator and verifies playback time
     * actually advances (state alone is not a reliable recovery signal). Exhausting all
     * attempts enters the terminal failure state.
     *
     * @param terminalCode Code to use if recovery exhausts its attempts, carried through
     * from how [error] was originally classified (e.g. `AudioStreamNetworkError` for a
     * classified network error, or a stall-specific code) - not a generic
     * `AudioStreamError` fallback.
     */
    private fun startRecovery(
        error: Error,
        terminalCode: String,
        playWhenReady: Boolean,
    ) {
        if (disposed) return // publication closed - do not start recovering
        if (recoveryJob != null) return // recovery already in progress
        resetResourceLoadingWatchdog()
        playWhenReadyAtFailure = playWhenReady
        intentSinceFailure = null

        val resumeLocator = state[CURRENT_TIMEBASE_LOCATOR_KEY] as? Locator ?: initialLocator
        val href = resumeLocator?.href?.toString() ?: "unknown"

        recoveryJob =
            launch {
                isRecovering = true
                try {
                    for (attempt in 1..recoveryPolicy.maxAttempts) {
                        ReadiumReader.emitError(
                            ReadiumError(
                                message = error.message,
                                code = "AudioStreamRetry",
                                data =
                                    ReadiumErrorDetails(
                                        href = href,
                                        attempt = attempt,
                                        maxAttempts = recoveryPolicy.maxAttempts,
                                    ),
                            ),
                        )
                        timebaseListener.onTimebasedPlaybackStateChanged(TimebasedState.Loading)

                        delay(recoveryPolicy.delayMillis(forAttempt = attempt))
                        if (!isActive) return@launch

                        val navigator = rebuildNavigator(resumeLocator)
                        if (navigator != null) {
                            // Paused before the failure or while recovering: keep the fresh player paused
                            // at the resume point.
                            if (!shouldResumeAfterRecovery(playWhenReadyAtFailure, intentSinceFailure)) {
                                timebaseListener.onTimebasedPlaybackStateChanged(TimebasedState.Paused)
                                return@launch
                            }
                            withMainContext { navigator.play() }

                            val verifyTimeoutMs = (recoveryPolicy.connectionTimeoutSeconds * 1000).toLong()
                            when (awaitRecoveryOutcome(navigator, withinMillis = verifyTimeoutMs)) {
                                // Regular state emissions resume.
                                RecoveryOutcome.PLAYING -> {
                                    return@launch
                                }

                                RecoveryOutcome.PAUSED -> {
                                    timebaseListener.onTimebasedPlaybackStateChanged(TimebasedState.Paused)
                                    return@launch
                                }

                                RecoveryOutcome.FAILED -> {}
                            }
                        }
                    }

                    enterTerminalFailure(error, code = terminalCode, href = href)
                } finally {
                    isRecovering = false
                    recoveryJob = null
                }
            }
    }

    /**
     * Waits for [recoveryOutcome], or fails after [withinMillis]. Being in a Ready/playing
     * state alone is not a reliable recovery signal.
     */
    private suspend fun awaitRecoveryOutcome(
        navigator: AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>,
        withinMillis: Long,
    ): RecoveryOutcome {
        val startOffset = navigator.playback.value.offset
        val deadline = SystemClock.elapsedRealtime() + withinMillis

        while (SystemClock.elapsedRealtime() < deadline && isActive) {
            delay(500)
            recoveryOutcome(
                failed = navigator.playback.value.state is AudioNavigator.State.Failure<*>,
                // From the player: the playback flow can still lag behind the play() just sent.
                playWhenReady = withMainContext { navigator.asMedia3Player().playWhenReady },
                advanced = offsetAdvanced(navigator, startOffset),
            )?.let { return it }
        }
        return RecoveryOutcome.FAILED
    }

    /**
     * True when [navigator] is `Ready`, playback is intended (`playWhenReady`), and its
     * offset has moved forward by more than 100ms. Recovery verification is deliberately
     * stricter than stall liveness: a rebuilt player must prove forward playback.
     */
    private fun offsetAdvanced(
        navigator: AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>,
        sinceOffset: Duration,
    ): Boolean {
        val playback = navigator.playback.value
        return playback.state is AudioNavigator.State.Ready &&
            playback.playWhenReady &&
            playback.offset > sinceOffset + 100.milliseconds
    }

    private fun armResourceLoadingWatchdog(navigator: AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>) {
        val playback = navigator.playback.value
        resourceLoadingWatchdogJob?.cancel()
        resourceLoadingWatchdogJob = null
        resourceLoadingWatchdog.arm(playback.index, playback.offset, SystemClock.elapsedRealtime())
        scheduleResourceLoadingWatchdog(navigator)
    }

    private fun updateResourceLoadingWatchdog(
        navigator: AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>,
        playback: AudioNavigator.Playback,
    ) {
        val playbackRequested =
            !isRecovering &&
                !isTerminallyFailed &&
                !disposed &&
                shouldWatchForResourceLoading(
                    playWhenReady = playback.playWhenReady,
                    ended = playback.state is AudioNavigator.State.Ended,
                    suppressed =
                        navigator.asMedia3Player().playbackSuppressionReason !=
                            Player.PLAYBACK_SUPPRESSION_REASON_NONE,
                )

        if (!playbackRequested) {
            resetResourceLoadingWatchdog()
            return
        }

        val timedOut =
            resourceLoadingWatchdog.observe(
                playbackRequested = true,
                resourceIndex = playback.index,
                offset = playback.offset,
                nowMillis = SystemClock.elapsedRealtime(),
            )

        if (timedOut) {
            resourceLoadingWatchdogJob?.cancel()
            resourceLoadingWatchdogJob = null
            PluginLog.w(
                TAG,
                "::updateResourceLoadingWatchdog - resource loading did not advance playback within ${recoveryPolicy.stallTimeoutSeconds}s",
            )
            if (recoveryPolicy.recoverOnResourceLoadingTimeout) {
                startRecovery(
                    DebugError("Resource loading did not advance playback within ${recoveryPolicy.stallTimeoutSeconds}s"),
                    terminalCode = "AudioStreamNetworkError",
                    // The watchdog only runs while playback is requested.
                    playWhenReady = true,
                )
            } else {
                timebaseListener.onTimebasedPlaybackStateChanged(TimebasedState.Loading)
            }
            return
        }

        if (resourceLoadingWatchdog.deadlineMillis == null) {
            resourceLoadingWatchdogJob?.cancel()
            resourceLoadingWatchdogJob = null
        } else {
            scheduleResourceLoadingWatchdog(navigator)
        }
    }

    private fun scheduleResourceLoadingWatchdog(navigator: AudioNavigator<ExoPlayerSettings, ExoPlayerPreferences>) {
        if (resourceLoadingWatchdogJob != null) return
        val deadline = resourceLoadingWatchdog.deadlineMillis ?: return
        resourceLoadingWatchdogJob =
            launch {
                delay(maxOf(0, deadline - SystemClock.elapsedRealtime()))
                resourceLoadingWatchdogJob = null
                updateResourceLoadingWatchdog(navigator, navigator.playback.value)
            }
    }

    private fun resetResourceLoadingWatchdog(resourceIndex: Int? = null) {
        resourceLoadingWatchdogJob?.cancel()
        resourceLoadingWatchdogJob = null
        resourceLoadingWatchdog.reset(resourceIndex)
    }

    /**
     * Terminal failure: stop playback, emit the terminal error event + Failure state once,
     * then latch. `isTerminallyFailed` is an explicit flag (not inferred from the last
     * emitted state) so that state churn from a torn-down navigator can't un-latch it.
     */
    private fun enterTerminalFailure(
        error: Error,
        code: String,
        href: String? = null,
        httpStatus: Int? = null,
    ) {
        if (isTerminallyFailed) return
        isTerminallyFailed = true
        resetResourceLoadingWatchdog()

        PluginLog.e(TAG, "::enterTerminalFailure - [$code] ${error.message}")

        launch { withMainContext { audioNavigator?.close() } }

        ReadiumReader.emitError(
            ReadiumError(
                message = error.message,
                code = code,
                data = ReadiumErrorDetails(href = href, httpStatus = httpStatus),
            ),
        )
        timebaseListener.onTimebasedPlaybackStateChanged(TimebasedState.Failure)

        // Stop an in-flight recovery loop last: if this call came from startRecovery's own
        // attempt-exhaustion path, the error + state above are already emitted, so
        // self-cancelling here is harmless (its finally block still runs). If a fresh
        // Failure arrived while a recovery attempt was mid-flight, this stops it rebuilding
        // a zombie navigator after the terminal state was entered.
        recoveryJob?.cancel()
        recoveryJob = null
    }

    override fun storeState(): Bundle =
        Bundle().apply {
            putString(
                CURRENT_TIMEBASE_LOCATOR_KEY,
                (state[CURRENT_TIMEBASE_LOCATOR_KEY] as? Locator)?.toJSON()?.toString(),
            )

            putString(
                AUDIO_PREFERENCES_KEY,
                FlutterAudioPreferences.toJSON(preferences).toString(),
            )
        }

    override fun dispose() {
        disposed = true
        recoveryJob?.cancel()
        recoveryJob = null
        resetResourceLoadingWatchdog()

        super.dispose()

        launch {
            stopAudioNavigator()
        }
    }

    companion object {
        fun restoreState(
            publication: Publication,
            listener: TimebasedListener,
            state: Bundle,
        ): AudiobookNavigator {
            val locator =
                state
                    .getString(CURRENT_TIMEBASE_LOCATOR_KEY)
                    ?.let { json -> Locator.fromJSON(JSONObject(json)) }
            val preferences =
                state
                    .getString(AUDIO_PREFERENCES_KEY)
                    ?.let { json -> FlutterAudioPreferences.fromJSON(json) }
                    ?: FlutterAudioPreferences()

            return AudiobookNavigator(publication, listener, locator, preferences)
        }
    }
}
