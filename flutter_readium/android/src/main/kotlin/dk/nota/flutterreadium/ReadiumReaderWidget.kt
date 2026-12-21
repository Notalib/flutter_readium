package dk.nota.flutterreadium

import android.content.Context
import android.graphics.Color
import android.util.AttributeSet
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.LinearLayout.generateViewId
import androidx.fragment.app.FragmentActivity
import androidx.fragment.app.commitNow
import dk.nota.flutterreadium.events.ReadiumError
import dk.nota.flutterreadium.events.ReadiumReaderStatus
import dk.nota.flutterreadium.fragments.EpubReaderFragment
import dk.nota.flutterreadium.fragments.PdfReaderFragment
import dk.nota.flutterreadium.models.PageInformation
import dk.nota.flutterreadium.navigators.EpubNavigator
import io.flutter.FlutterInjector
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.platform.PlatformView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import org.readium.r2.shared.ExperimentalReadiumApi
import org.readium.r2.shared.publication.Link
import org.readium.r2.shared.publication.Locator
import org.readium.r2.shared.util.AbsoluteUrl

private const val TAG = "ReadiumReaderView"
internal const val VIEW_TYPE_CHANNEL_NAME = "dk.nota.flutter_readium/ReadiumReaderWidget"

// How long locator enrichment (JS page-info + ToC lookup) may take before the raw locator
// is emitted instead. Mirrors `locatorEnrichmentTimeoutSeconds` on iOS.
private const val LOCATOR_ENRICHMENT_TIMEOUT_MS = 5000L

/**
 * Root view of the reader. It decides whether screen readers can reach the publication content.
 *
 * By default the content is hidden, so a screen reader user is not trapped in a long text
 * (NOTA-9828). The `allowScreenReaderNavigation` creation param exposes it, which a braille
 * display needs.
 *
 * Flutter links this view into its accessibility tree and sets `importantForAccessibility` to AUTO
 * whenever it does so. A plain container is not important under AUTO, and TalkBack cannot follow a
 * link to an unimportant view, so swipe navigation would skip the content. The setter therefore
 * stores YES in place of AUTO when exposed, and always stores NO_HIDE_DESCENDANTS when hidden.
 * Upstream issue: https://github.com/flutter/flutter/issues/196560 (fix: flutter/flutter#196567).
 */
internal class ReaderLayout(
    context: Context,
    attrs: AttributeSet?,
    private val exposeToAccessibility: Boolean,
) : LinearLayout(context, attrs) {
    init {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_AUTO
    }

    override fun setImportantForAccessibility(mode: Int) =
        super.setImportantForAccessibility(
            when {
                !exposeToAccessibility -> IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                mode == IMPORTANT_FOR_ACCESSIBILITY_AUTO -> IMPORTANT_FOR_ACCESSIBILITY_YES
                else -> mode
            },
        )
}

@ExperimentalCoroutinesApi
@OptIn(ExperimentalReadiumApi::class)
class ReadiumReaderWidget(
    private val context: Context,
    id: Int,
    creationParams: Map<String?, Any?>,
    messenger: BinaryMessenger,
    attrs: AttributeSet? = null,
) : PlatformView,
    MethodChannel.MethodCallHandler,
    EpubReaderFragment.Listener,
    PdfReaderFragment.Listener,
    EpubNavigator.VisualListener,
    CoroutineScope by CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate) {
    internal val channel: ReadiumReaderChannel

    /** Whether the Dart widget has an `onImageTapped` callback. */
    internal val handlesImageTaps = creationParams["handlesImageTaps"] as? Boolean ?: false

    // Explicit navigation can arrive while publication positions are still being loaded.
    internal val navigatorReady = CompletableDeferred<Unit>()

    /**
     * Make sure we only sent ready status once.
     */
    var hasSentReady = false

    private val layout: ViewGroup

    // Source the host activity from the plugin's ActivityAware binding (via ReadiumReader),
    // not the PlatformView's view context. The view context is the Activity only under
    // Texture-Layer Hybrid Composition; under Hybrid Composition it is a non-Activity context
    // and casting it throws ClassCastException.
    private val activity: FragmentActivity
        get() =
            ReadiumReader.fragmentActivity
                ?: throw IllegalStateException(
                    "::activity. No FragmentActivity available — is the plugin attached to a FragmentActivity host?",
                )
    private val fragmentManager
        get() = activity.supportFragmentManager

    override fun getView(): View {
        // PluginLog.d(TAG, "::getView")
        return layout
    }

    override fun dispose() {
        PluginLog.d(TAG, "::dispose")
        navigatorReady.cancel()
        ReadiumReader.visualClose(this)

        ReadiumReader.emitReaderStatusUpdate(ReadiumReaderStatus.Closed)
        hasSentReady = false

        channel.setMethodCallHandler(null)

        coroutineContext.cancelChildren()
        layout.removeAllViews()
    }

    override fun onFlutterViewAttached(flutterView: View) {
        // Seems to never be called, so can't use this. Flutter bug?
        PluginLog.d(TAG, "::onFlutterViewAttached")
        super.onFlutterViewAttached(flutterView)
    }

    override fun onFlutterViewDetached() {
        // Seems to never be called, so can't use this. Flutter bug?
        PluginLog.d(TAG, "::onFlutterViewDetached")
        super.onFlutterViewDetached()
    }

    init {
        PluginLog.d(TAG, "::init")

        @Suppress("UNCHECKED_CAST")
        val initPrefsMap =
            creationParams["preferences"] as Map<String, String>?

        @Suppress("UNCHECKED_CAST")
        val initialPdfPreferences =
            (creationParams["pdfPreferences"] as? Map<String, Any>)?.let { FlutterPdfPreferences.fromMap(it) }
                ?: FlutterPdfPreferences()
        val publication = ReadiumReader.currentPublication
        val locatorString = creationParams["initialLocator"] as String?
        val allowScreenReaderNavigation = creationParams["allowScreenReaderNavigation"] as Boolean?
        val disablePageTurnsWhileScrolling =
            creationParams["disablePageTurnsWhileScrolling"] as? Boolean ?: false
        val fontFamilyDeclarations =
            ReaderFontFamily.fromList(creationParams["fontFamilyDeclarations"]) { asset ->
                FlutterInjector.instance().flutterLoader().getLookupKeyForAsset(asset)
            }

        // Selection actions must be known BEFORE the navigator fragment is built, because
        // EpubReaderFragment decides `selectionActionModeCallback` from
        // `ReadiumReader.selectionActions` and a null callback means `onTextSelected` never
        // fires. The `configureSelectionActions` method call arrives after this widget is
        // constructed, so relying on it alone leaves selection dead on the first mount —
        // the singleton only happens to be populated from the second reader onwards.
        // iOS already reads the same key straight from the creation params.
        @Suppress("UNCHECKED_CAST")
        val selectionActionsParam =
            creationParams["selectionActions"] as? List<Map<String, String>> ?: emptyList()
        ReadiumReader.selectionActions =
            selectionActionsParam.map { map ->
                SelectionActionConfig(
                    id = map["id"] ?: "",
                    title = map["title"] ?: "",
                )
            }

        // Accepted for API parity with iOS but currently no-op: kotlin-toolkit's
        // EpubNavigatorFragment.Configuration does not expose preload-count fields
        // (preload is governed by an internal R2ViewPager.offscreenPageLimit). Revisit
        // when upstream adds a public knob.
        @Suppress("UNUSED_VARIABLE")
        val preloadPreviousPositionCount = creationParams["preloadPreviousPositionCount"] as Int?

        @Suppress("UNUSED_VARIABLE")
        val preloadNextPositionCount = creationParams["preloadNextPositionCount"] as Int?
        val initialLocator =
            if (locatorString == null) null else Locator.fromJSON(jsonDecode(locatorString) as JSONObject)

        val initialPreferences =
            initPrefsMap?.let { FlutterEpubPreferences.fromMap(it) } ?: FlutterEpubPreferences()

        PluginLog.d(TAG, "publication = $publication")

        layout = ReaderLayout(context, attrs, exposeToAccessibility = allowScreenReaderNavigation == true)
        layout.id = generateViewId()
        layout.setBackgroundColor(Color.TRANSPARENT)
        layout.setPadding(0, 0, 0, 0)

        ReadiumReader.currentReaderWidget = this

        channel = ReadiumReaderChannel(messenger, "$VIEW_TYPE_CHANNEL_NAME:$id")
        channel.setMethodCallHandler(this)

        ReadiumReader.emitReaderStatusUpdate(ReadiumReaderStatus.Loading)

        hasSentReady = false

        // Remove existing fragment if any (this is to avoid crashing on restore).
        // Cast as base Fragment so we strip either reader type cleanly.
        fragmentManager.findFragmentByTag(NAVIGATOR_FRAGMENT_TAG)?.let { fragment ->
            PluginLog.d(TAG, "::init - remove existing fragment")
            fragmentManager.commitNow {
                remove(fragment)
            }
        }

        launch {
            try {
                ReadiumReader.visualEnable(
                    initialLocator,
                    initialPreferences,
                    initialPdfPreferences,
                    fontFamilyDeclarations,
                    disablePageTurnsWhileScrolling,
                    fragmentManager,
                    layout,
                    this@ReadiumReaderWidget,
                )
                navigatorReady.complete(Unit)
            } catch (e: CancellationException) {
                navigatorReady.cancel(e)
                throw e
            } catch (e: Exception) {
                navigatorReady.completeExceptionally(e)
                PluginLog.e(TAG, "::init - visualEnable failed: ${e.message}", e)
                ReadiumReader.emitReaderStatusUpdate(ReadiumReaderStatus.Error)
                // Heterogeneous failure surface (fragment/navigator-creation errors from
                // kotlin-toolkit) with no single vocabulary code that fits - "unknown" is
                // itself a vocabulary member, unlike a raw exception class name.
                ReadiumReader.emitError(ReadiumError(PublicationError.Unknown(e.message ?: e.toString())))
            }
        }
    }

    override fun onPageLoaded() {
        PluginLog.d(TAG, "::onPageLoaded")
    }

    // To avoid duplicate onPageChanged events.
    private var lastPageLoadedKey: String? = null

    // Some navigator transitions update currentLocator without a page-changed callback.
    // Mirror those into the text-locator stream once so Flutter can observe progress.
    private var lastVisualLocationKey: String? = null

    // Each page change enriches its locator with a JS round-trip before emitting. A slow
    // round-trip can finish after a later page change, so only the newest one may emit.
    private var pageChangeGeneration = 0

    override fun onPageChanged(
        pageIndex: Int,
        totalPages: Int,
        locator: Locator,
    ) {
        val currentKey = "${locator.href}@${locator.progression}"
        PluginLog.d(
            TAG,
            "::onPageChanged $pageIndex/$totalPages ${locator.href} ${locator.progression} ${locator.locations}",
        )

        if (lastPageLoadedKey == currentKey) {
            // Sometimes we get duplicate calls to onPageChanged with same locator.
            // Not sure why, but ignore them.
            return
        }

        lastPageLoadedKey = currentKey
        val generation = ++pageChangeGeneration

        launch {
            if (!hasSentReady) {
                hasSentReady = true

                ReadiumReader.emitReaderStatusUpdate(ReadiumReaderStatus.Ready)
            }

            emitOnPageChanged(pageIndex, totalPages, locator, generation)

            // Re-inject MO column-break CSS for each freshly-loaded spine item.
            if (ReadiumReader.shouldInjectMOColumnBreakCssOnPageChange) {
                ReadiumReader.epubEvaluateJavascript("window.flutterReadium.injectMOBreakCSS()")
            }
        }
    }

    override fun onExternalLinkActivated(url: AbsoluteUrl) {
        PluginLog.i(TAG, "::onExternalLinkActivated $url")
        emitOnExternalLinkActivated(url)
    }

    override fun onInternalLinkActivated(
        from: Locator?,
        link: Link,
    ) {
        PluginLog.i(TAG, "::onInternalLinkActivated ${link.href}")
        channel.onInternalLinkActivated(from, link)
    }

    override fun onVisualCurrentLocationChanged(locator: Locator) {
        PluginLog.d(TAG, "::onVisualCurrentLocationChanged $locator")

        val currentKey = "${locator.href}@${locator.progression}@${locator.locations.position}"
        if (lastVisualLocationKey == currentKey) {
            return
        }

        lastVisualLocationKey = currentKey
        ReadiumReader.emitTextLocatorUpdate(locator)
        PluginLog.d(TAG, "::onVisualCurrentLocationChanged emitted text locator update")
    }

    override fun onNativeTap(toggleControls: Boolean) {
        channel.onNativeTap(toggleControls)
    }

    override fun onVisualReaderIsReady() {
        PluginLog.i(TAG, "::onVisualReaderIsReady")
        // Only the EPUB reader reports native taps; Dart keeps classifying raw pointer taps for the rest.
        channel.onReaderReady(nativeTapFeedback = !(ReadiumReader.isPdf || ReadiumReader.isComic))

        if (!hasSentReady) {
            ReadiumReader.emitReaderStatusUpdate(ReadiumReaderStatus.Ready)

            hasSentReady = true
        }
    }

    @Throws(IllegalArgumentException::class)
    private suspend fun setPreferencesFromMap(prefMap: Map<String, Any>) {
        PluginLog.d(TAG, "::setPreferencesFromMap")
        val newPreferences = FlutterEpubPreferences.fromMap(prefMap)
        updatePreferences(newPreferences)
        // Push the comic re-sync policy to the injected helper.
        newPreferences.syncPolicy?.let { policy ->
            ReadiumReader.epubEvaluateJavascript(
                "window.flutterReadium && window.flutterReadium.setComicSyncPolicy(${JSONObject.quote(policy)});",
            )
        }
    }

    private suspend fun emitOnPageChanged(
        pageIndex: Int,
        totalPages: Int,
        locator: Locator,
        generation: Int,
    ) {
        try {
            // Bounded: the EPUB branch evaluates JS, which a stalled webview can leave pending
            // forever — freezing this stream after Ready was already reported.
            val enriched =
                withTimeoutOrNull(LOCATOR_ENRICHMENT_TIMEOUT_MS) {
                    var emittingLocator = locator
                    when {
                        ReadiumReader.isPdf -> {
                            // Enrich PDF locator with the current TOC chapter title/href by
                            // matching "#page=N" fragments from the publication's table of contents.
                            emittingLocator = ReadiumReader.pdfEnrichLocatorWithTocHref(emittingLocator)
                        }

                        ReadiumReader.isComic -> {
                            // Comic (CBZ/DiViNa): no JS webview — just emit the locator as-is.
                            // ImageNavigatorFragment already produces a correct position-bearing locator.
                        }

                        else -> {
                            // EPUB: JS page-info eval + TOC href enrichment.
                            try {
                                evaluateJavascript("window.flutterReadium.getPageInformation()")
                                    ?.let {
                                        PageInformation.fromJson(
                                            it,
                                            locator.href,
                                        )
                                    }?.let { pageInfo ->
                                        emittingLocator =
                                            emittingLocator.copyWithAdditionalLocations(pageInfo.otherLocations)
                                    } ?: run {
                                    PluginLog.d(TAG, "::emitOnPageChanged - no page information")
                                }
                            } catch (e: Error) {
                                PluginLog.d(TAG, "::emitOnPageChanged - pageInformation error: $e")
                            }

                            emittingLocator = emittingLocator.addPageNumber(pageIndex, totalPages)
                            emittingLocator = ReadiumReader.epubEnrichLocatorWithTocHref(emittingLocator)
                        }
                    }
                    emittingLocator
                }

            if (enriched == null) {
                PluginLog.w(
                    TAG,
                    "::emitOnPageChanged - enrichment timed out after ${LOCATOR_ENRICHMENT_TIMEOUT_MS}ms; " +
                        "emitting un-enriched locator",
                )
            }

            if (generation != pageChangeGeneration) {
                PluginLog.d(TAG, "::emitOnPageChanged - dropped stale ${locator.href}, a newer page change arrived")
                return
            }

            val emittingLocator = enriched ?: locator

            channel.onPageChanged(emittingLocator)
            ReadiumReader.emitTextLocatorUpdate(emittingLocator)
            PluginLog.d(TAG, "::emitOnPageChanged: emitted $emittingLocator")
        } catch (e: Exception) {
            PluginLog.e(TAG, "::emitOnPageChanged: failed! $e")
        }
    }

    private fun emitOnExternalLinkActivated(url: AbsoluteUrl) {
        channel.onExternalLinkActivated(url)
    }

    override fun onMethodCall(
        call: MethodCall,
        result: MethodChannel.Result,
    ) {
        // TODO: To be safe we're doing everything on the Main thread right now.
        // Could probably optimize by using .IO and then change to Main
        // when affecting readerView or returning a result.
        launch {
            PluginLog.d(TAG, "::onMethodCall ${call.method}")
            try {
                dispatchMethodCall(call, result)
            } catch (e: Exception) {
                PluginLog.e(TAG, "::onMethodCall - ${call.method} threw: $e")
                // Branches below throw bare exceptions (e.g. malformed args, `!!` on a
                // failed Locator.fromJSON) rather than calling result.error themselves -
                // without this, the exception would escape this SupervisorJob-scoped
                // launch uncaught and crash the app instead of surfacing to Dart.
                val code =
                    when (e) {
                        is ClassCastException, is NullPointerException -> "InvalidArgument"
                        else -> "unknown"
                    }
                result.error(code, "Failed to handle ${call.method}", e.message)
            }
        }
    }

    private suspend fun dispatchMethodCall(
        call: MethodCall,
        result: MethodChannel.Result,
    ) {
        when (call.method) {
            "setPreferences" -> {
                try {
                    @Suppress("UNCHECKED_CAST")
                    val prefsMap =
                        call.arguments as? Map<String, Any> ?: run {
                            result.error(
                                "InvalidArgument",
                                "Failed to set preferences",
                                "Invalid argument",
                            )
                            return
                        }
                    when {
                        ReadiumReader.isPdf -> {
                            ReadiumReader.pdfUpdatePreferences(FlutterPdfPreferences.fromMap(prefsMap))
                        }

                        ReadiumReader.isComic -> {
                            // ImageNavigatorFragment has no user-configurable preferences.
                            PluginLog.d(TAG, "::setPreferences - not supported for comic")
                        }

                        else -> {
                            setPreferencesFromMap(prefsMap)
                        }
                    }
                    result.success(null)
                } catch (ex: Exception) {
                    // Preferences are deserialized from caller-supplied data
                    // (FlutterEpubPreferences.fromMap); treat failures here as
                    // caller-misuse rather than a generic/unmapped code.
                    result.error("InvalidArgument", "Failed to set preferences", ex.message)
                }
            }

            "go" -> {
                val args = call.arguments as List<*>
                val locatorJson = JSONObject(args[0] as String)
                val animated = args[1] as Boolean
                if (locatorJson.optString("type") == "") {
                    locatorJson.put("type", " ")
                    PluginLog.w(
                        TAG,
                        "Got locator with empty type! This shouldn't happen. $locatorJson",
                    )
                }
                val locator = Locator.fromJSON(locatorJson)!!
                ReadiumReader.visualGoToLocator(locator, animated)
                result.success(null)
            }

            "goBackward" -> {
                val animated = call.arguments as Boolean
                goBackward(animated)
                result.success(null)
            }

            "goForward" -> {
                val animated = call.arguments as Boolean
                goForward(animated)
                result.success(null)
            }

            "applyDecorations" -> {
                if (ReadiumReader.isPdf || ReadiumReader.isComic) {
                    // PdfNavigatorFragment and ImageNavigatorFragment do not expose a
                    // DecorableNavigator surface in kotlin-toolkit 3.2.0.
                    PluginLog.d(TAG, "::applyDecorations - not supported for PDF/comic")
                    result.success(null)
                    return
                }
                val args = call.arguments as List<*>
                val groupId = args[0] as String

                @Suppress("UNCHECKED_CAST")
                val decorationListStr =
                    args[1] as List<String>
                val decorations = decorationListStr.mapNotNull { decorationFromJson(it) }

                ReadiumReader.applyDecorations(decorations, groupId)
                result.success(null)
            }

            "configureSelectionActions" -> {
                @Suppress("UNCHECKED_CAST")
                val actions = call.arguments as? List<Map<String, String>> ?: emptyList()
                ReadiumReader.selectionActions =
                    actions.map { map ->
                        SelectionActionConfig(
                            id = map["id"] ?: "",
                            title = map["title"] ?: "",
                        )
                    }
                result.success(null)
            }

            "notifyUserNavigation" -> {
                // User swiped or edge-tapped the reader (detected by the Flutter Listener
                // above the platform view). Enter narration manual mode if narration is
                // currently driving the reader; otherwise a no-op.
                ReadiumReader.enterManualModeIfNarrating("notifyUserNavigation")
                result.success(null)
            }

            "dispose" -> {
                dispose()
                result.success(null)
            }

            else -> {
                PluginLog.w(TAG, "Unhandled call ${call.method}")
                result.notImplemented()
            }
        }
    }

    /**
     * Navigate backward in the active visual navigator.
     */
    private suspend fun goBackward(animated: Boolean) {
        PluginLog.d(TAG, "::goBackward")
        ReadiumReader.visualGoBackward(animated)
    }

    private suspend fun goForward(animated: Boolean) {
        PluginLog.d(TAG, "::goForward")
        ReadiumReader.visualGoForward(animated)
    }

    private suspend fun evaluateJavascript(script: String): String? {
        val ret = ReadiumReader.epubEvaluateJavascript(script)
        if (ret == null || ret == "null" || ret == "undefined") {
            // Hopefully can't happen.
            PluginLog.w(TAG, "::evaluateJavascript($script) returned null $ret")

            return null
        }

        return ret
    }

    private suspend fun updatePreferences(preferences: FlutterEpubPreferences) {
        ReadiumReader.epubUpdatePreferences(preferences)
    }

    companion object {
        const val NAVIGATOR_FRAGMENT_TAG = "NAVIGATOR_READER_FRAGMENT"
    }
}
