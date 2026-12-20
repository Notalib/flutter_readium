@file:OptIn(ExperimentalReadiumApi::class, ExperimentalReadiumApi::class)

package dk.nota.flutterreadium

import android.graphics.Color
import android.util.Xml
import androidx.core.graphics.toColorInt
import dk.nota.flutterreadium.models.FlutterMediaOverlay
import dk.nota.flutterreadium.models.FlutterMediaOverlayItem
import dk.nota.flutterreadium.models.GuidedNavigationDocument
import dk.nota.flutterreadium.models.guidedNavigationMediaType
import dk.nota.flutterreadium.models.toMediaOverlays
import io.flutter.FlutterInjector
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONObject
import org.readium.r2.navigator.Decoration
import org.readium.r2.navigator.extensions.time
import org.readium.r2.shared.ExperimentalReadiumApi
import org.readium.r2.shared.InternalReadiumApi
import org.readium.r2.shared.publication.Href
import org.readium.r2.shared.publication.Layout
import org.readium.r2.shared.publication.Link
import org.readium.r2.shared.publication.Locator
import org.readium.r2.shared.publication.Manifest
import org.readium.r2.shared.publication.Publication
import org.readium.r2.shared.publication.epub.pageList
import org.readium.r2.shared.publication.html.cssSelector
import org.readium.r2.shared.publication.services.content.Content
import org.readium.r2.shared.publication.services.content.content
import org.readium.r2.shared.util.Error
import org.readium.r2.shared.util.Try
import org.readium.r2.shared.util.Url
import org.readium.r2.shared.util.http.HttpError
import org.readium.r2.shared.util.mediatype.MediaType
import org.readium.r2.shared.util.resource.Resource
import org.readium.r2.shared.util.resource.TransformingResource
import org.xmlpull.v1.XmlPullParser
import java.io.StringReader
import java.util.Locale
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlin.time.DurationUnit
import org.readium.r2.navigator.preferences.Color as ReadiumColor

private const val TAG = "ReadiumExtensions"

private fun resolvedTemplateLink(
    link: Link,
    parameters: Map<String, String>,
): Link? =
    when (val resolution = LinkTemplateResolver.resolve(link, parameters)) {
        is LinkTemplateResolution.Resolved -> {
            resolution.link
        }

        is LinkTemplateResolution.Unresolved -> {
            if (LinkTemplateResolver.shouldReport(link, resolution)) {
                PluginLog.w(
                    TAG,
                    "::resolvedTemplateLink. URI template could not be resolved for " +
                        "${link.href}: ${resolution.reason}" +
                        resolution.missingVariables
                            .takeIf { it.isNotEmpty() }
                            ?.let {
                                " (${it.joinToString()})"
                            }.orEmpty(),
                )
            }
            null
        }
    }

/**
 * The [HttpError] found by unwrapping this error's cause chain, if any. Readium/ExoPlayer
 * errors often wrap the real [HttpError] at some depth (e.g. `ReadError.Access(HttpError)`),
 * so a simple `is HttpError` check on the top-level error misses it. Shared by audio-stream
 * error classification and opening-error HTTP status mapping.
 */
internal tailrec fun Error.findHttpError(): HttpError? =
    when (this) {
        is HttpError -> this
        else -> cause?.findHttpError()
    }

fun readiumColorFromCSS(cssColor: String): ReadiumColor {
    val color = cssColor.toColorInt()
    return ReadiumColor(color)
}

fun decorationFromJson(jsonString: String): Decoration? =
    try {
        val json = jsonDecode(jsonString) as JSONObject
        val id = json.getString("id")
        val locator =
            Locator.fromJSON(json.getJSONObject("locator"))
                ?: throw Exception("Failed to deserialize locator")
        val styleJson = json.getJSONObject("style")
        val style =
            decorationStyleFromMap(
                mapOf(
                    "style" to styleJson.getString("style"),
                    // `tint` is optional; getString would throw when it is absent.
                    "tint" to if (styleJson.isNull("tint")) null else styleJson.getString("tint"),
                    "isActive" to styleJson.optBoolean("isActive", false),
                    // decorationStyleFromMap expects a Map, as on the TTS path.
                    "marker" to
                        styleJson.optJSONObject("marker")?.let { m ->
                            m.keys().asSequence().associateWith { m.get(it) }
                        },
                ),
            ) ?: throw Exception("Failed to deserialize decoration style")
        Decoration(id, locator, style)
    } catch (ex: Exception) {
        PluginLog.e("ReadiumExtensions", "Error parsing Decoration JSON: $ex")
        null
    }

fun decorationFromMap(decoMap: Map<String, Any>): Decoration? {
    try {
        val id = decoMap["id"] as String

        @Suppress("UNCHECKED_CAST")
        val locatorMap = decoMap["locator"] as Map<String, Any>
        val locator =
            Locator.fromJSON(JSONObject(locatorMap))
                ?: throw Exception("Failed to deserialize locator")

        @Suppress("UNCHECKED_CAST")
        val style =
            decorationStyleFromMap(decoMap["style"] as Map<String, Any>)
                ?: throw Exception("Failed to deserialize decoration")
        return Decoration(id, locator, style)
    } catch (ex: Exception) {
        PluginLog.e("ReadiumExtensions", "Error mapping JSONObject to Decoration.Style: $ex")
        return null
    }
}

fun decorationStyleFromMap(decoMap: Map<*, *>?): Decoration.Style? {
    try {
        if (decoMap == null) return null

        val styleStr = decoMap["style"] as String
        // `tint` is optional — null means no background colour.
        val tintColorStr = decoMap["tint"] as? String
        val isActive = decoMap["isActive"] as? Boolean ?: false
        // Use TRANSPARENT as the no-tint sentinel; templates check alpha == 0.
        val tint = tintColorStr?.let { readiumColorFromCSS(it).int } ?: Color.TRANSPARENT
        val style =
            when (styleStr) {
                "underline" -> {
                    Decoration.Style.Underline(tint, isActive)
                }

                "spotlight" -> {
                    SpotlightStyle(tint)
                }

                "marginMarker" -> {
                    val marker = decoMap["marker"] as? Map<*, *>
                    val label = (marker?.get("label") as? String)?.takeIf { it.isNotEmpty() }
                    val icon = (marker?.get("icon") as? String)?.takeIf { it in MarginMarkerStyle.ICON_PATHS }
                    if (label == null && icon == null) {
                        // Without content the marker would render empty, so skip the decoration.
                        PluginLog.e(
                            "ReadiumExtensions",
                            "::decorationStyleFromMap. marginMarker needs a marker with a label or a known icon",
                        )
                        return null
                    }
                    val side = if (marker?.get("side") == "end") "end" else "start"
                    val anchor = if (marker?.get("anchor") == "page") "page" else "text"
                    MarginMarkerStyle(label, icon, side, anchor, tint, hasTint = tintColorStr != null)
                }

                else -> {
                    Decoration.Style.Highlight(tint, isActive)
                } // "highlight" + unknown
            }
        return style
    } catch (ex: Exception) {
        PluginLog.e("ReadiumExtensions", "Error mapping JSONObject to Decoration.Style: $ex")
        return null
    }
}

private const val READIUM_ASSETS_BASE = "https://readium_assets"

private const val INJECT_START_MARKER = "<!-- flutter_readium:start -->"
private const val INJECT_END_MARKER = "<!-- flutter_readium:end -->"

/** A Flutter asset (JS or CSS) to inject into every EPUB HTML resource. */
data class InjectionAsset(
    val assetPath: String,
    val packageName: String?,
) {
    /** Path relative to the APK assets folder, as listed in the navigator's `servedAssets`. */
    val servedPath: String
        get() {
            val loader = FlutterInjector.instance().flutterLoader()
            return if (packageName != null) {
                loader.getLookupKeyForAsset(assetPath, packageName)
            } else {
                loader.getLookupKeyForAsset(assetPath)
            }
        }

    val assetUrl: String
        get() = "$READIUM_ASSETS_BASE/$servedPath"
}

private val BUILT_IN_INJECTIONS =
    listOf(
        InjectionAsset("assets/helpers/flutterReadiumTools.js", "flutter_readium"),
        InjectionAsset("assets/helpers/flutterReadiumTools.css", "flutter_readium"),
    )

// Helper for injecting extra files into an epub.
// Filename comes from the caller so streamed chapters never pay a properties() HEAD.
fun Resource.injectScriptsAndStyles(
    filename: String,
    tocIds: List<String>,
    epubPreferences: FlutterEpubPreferences?,
    extraInjections: List<InjectionAsset> = emptyList(),
): Resource =
    TransformingResource(this) { bytes ->
        val content = bytes.toString(Charsets.UTF_8).trim()
        val headEndIndex = content.indexOf("</head>", 0, true)
        if (headEndIndex == -1) {
            PluginLog.w(TAG, "No </head> element found, cannot inject scripts in: $filename")
            return@TransformingResource Try.success(bytes)
        }

        val assetLines =
            (BUILT_IN_INJECTIONS + extraInjections).mapNotNull { injection ->
                when {
                    injection.assetPath.endsWith(".js", ignoreCase = true) -> {
                        """<script type="text/javascript" src="${injection.assetUrl}"></script>"""
                    }

                    injection.assetPath.endsWith(".css", ignoreCase = true) -> {
                        """<link rel="stylesheet" type="text/css" href="${injection.assetUrl}"></link>"""
                    }

                    else -> {
                        null
                    }
                }
            }

        val injectStyle = epubPreferences?.toInjectableStyleSheet()
        val platformScript =
            """<script type="text/javascript">
                const isAndroid = true;
                const isIos = false;
                window.readiumTocIDs = ${jsonEncode(tocIds)};
                window.updateNarrationSync = function(v) {
                    if (window.narrationSync) {
                        window.narrationSync.onNarrationSyncChanged(v === true);
                    }
                };
            </script>
            """

        val allLines = assetLines + listOf(platformScript) + listOfNotNull(injectStyle)
        val newBlock = "$INJECT_START_MARKER\n${allLines.joinToString("\n")}\n$INJECT_END_MARKER"

        val startIdx = content.indexOf(INJECT_START_MARKER)
        if (startIdx != -1) {
            val endIdx = content.indexOf(INJECT_END_MARKER, startIdx)
            if (endIdx == -1) {
                PluginLog.w(TAG, "::injectScriptsAndStyles. Injection start marker found without end marker in: $filename")
            } else {
                val existingBlock = content.substring(startIdx, endIdx + INJECT_END_MARKER.length)
                if (existingBlock == newBlock) {
                    PluginLog.d(TAG, "::injectScriptsAndStyles. Skip injecting - no changes for: $filename")
                    return@TransformingResource Try.success(bytes)
                }
                PluginLog.d(TAG, "::injectScriptsAndStyles. Replacing injection block for: $filename")
                val newContent =
                    content.substring(0, startIdx) +
                        newBlock +
                        content.substring(endIdx + INJECT_END_MARKER.length)
                return@TransformingResource Try.success(newContent.toByteArray())
            }
        }

        PluginLog.d(TAG, "::injectScriptsAndStyles. Injecting files into: $filename")
        val newContent =
            StringBuilder(content)
                .insert(headEndIndex, "\n$newBlock\n")
                .toString()
        Try.success(newContent.toByteArray())
    }

val syncNarrationsMediaType = MediaType("application/vnd.syncnarr+json")

/**
 * Check if the publication has any media overlays.
 */
fun Publication.hasMediaOverlays() =
    this.readingOrder.any { r ->
        r.alternates.any { a ->
            a.mediaType == syncNarrationsMediaType
        } || r.properties["media-overlay"] != null
    }

/**
 * Check if the publication has guided navigation and audio to play.
 * A link alone is not enough: Readium's publication server adds a text-only one.
 */
fun Publication.hasGuidedNavigationMediaOverlays() = hasGuidedNavigationLink() && hasAudioResources()

private fun Publication.hasGuidedNavigationLink() =
    links.any { it.mediaType == guidedNavigationMediaType } ||
        readingOrder.any { r -> r.alternates.any { it.mediaType == guidedNavigationMediaType } }

private fun Publication.hasAudioResources(): Boolean {
    fun Link.isAudio() = mediaType?.isAudio == true

    return (readingOrder + resources).any { it.isAudio() || it.alternates.any { alt -> alt.isAudio() } }
}

/**
 * Check if the publication has any audio-text synchronization data,
 * either as syncnarr media overlays or as guided navigation.
 */
fun Publication.hasSyncNarration() = hasMediaOverlays() || hasGuidedNavigationMediaOverlays()

private val mediaOverlayFetchConcurrency =
    BuildConfig.MEDIA_OVERLAY_FETCH_CONCURRENCY.takeIf { it > 0 } ?: run {
        PluginLog.w(
            TAG,
            "::getGuidedNavigationMediaOverlays - invalid MEDIA_OVERLAY_FETCH_CONCURRENCY=" +
                "${BuildConfig.MEDIA_OVERLAY_FETCH_CONCURRENCY}; falling back to 1",
        )
        1
    }

/**
 * Enriches a list of [FlutterMediaOverlay] with title and [FlutterMediaOverlayItem.tocHref] from
 * the publication's table of contents. Uses a sliding-window approach: items that don't match a
 * ToC entry directly can match the structural ToC ref found while parsing sync narration, or
 * inherit the last matched entry when they share the same text file.
 * Null overlay slots are passed through unchanged.
 */
private fun Publication.enrichOverlaysWithToc(overlays: List<FlutterMediaOverlay?>): List<FlutterMediaOverlay?> {
    val toc = tableOfContents.flattenChildren().map { it.href.toString() to it }
    var lastTocMatch: Pair<String, Link>? = null

    fun FlutterMediaOverlayItem.enrich(): FlutterMediaOverlayItem {
        val match =
            toc.find { it.first == text } ?: tocHref?.let { href ->
                toc.find { href.isEquivalent(it.second.href.resolve()) }
            }
        return when {
            match != null -> {
                lastTocMatch = match
                copy(title = match.second.title ?: title, tocHref = match.second.href.resolve())
            }

            lastTocMatch != null && lastTocMatch!!.first.substringBefore("#") == textFile -> {
                copy(
                    title = lastTocMatch!!.second.title ?: title,
                    tocHref = lastTocMatch!!.second.href.resolve(),
                )
            }

            else -> {
                this
            }
        }
    }

    return overlays.map { overlay -> overlay?.let { ov -> ov.copy(items = ov.items.map { it.enrich() }) } }
}

/**
 * Get the media overlays for the publication, if any.
 * Note: If an item in the reading order does not have a media overlay, it will be represented by null
 */
suspend fun Publication.getMediaOverlays(): List<FlutterMediaOverlay?>? {
    if (!hasMediaOverlays()) return null

    val overlayLinks =
        this.readingOrder.withIndex().mapNotNull { (position, resourceLink) ->
            resourceLink.alternates
                .find { alternate -> alternate.mediaType == syncNarrationsMediaType }
                ?.copy(title = resourceLink.title)
                ?.let { overlayLink -> Triple(position, resourceLink, overlayLink) }
        }
    val toc = tableOfContents.flattenChildren()
    val tocHrefs = toc.map { it.href.resolve() }

    // Fetch+parse every overlay JSON in parallel on IO. Cap is configurable so we don't open
    // dozens of sockets to the origin at once.
    val parsed: List<FlutterMediaOverlay?> =
        coroutineScope {
            val gate = Semaphore(permits = mediaOverlayFetchConcurrency)
            overlayLinks
                .map { (position, resourceLink, link) ->
                    async(Dispatchers.IO) {
                        gate.withPermit {
                            val parameters = LinkTemplateResolver.parameters(resourceLink, link)
                            val resolvedLink =
                                resolvedTemplateLink(link, parameters)
                                    ?: return@withPermit null
                            val resource = get(resolvedLink)
                            if (resource == null) {
                                PluginLog.w(TAG, "::getMediaOverlays() - no resource for ${link.href}")
                                return@withPermit null
                            }

                            val jsonString = resource.read().getOrNull()?.let { String(it) }
                            if (jsonString == null) {
                                PluginLog.w(
                                    TAG,
                                    "::getMediaOverlays() - unable to load resource ${link.href}",
                                )
                                return@withPermit null
                            }

                            val duration =
                                link.duration?.takeIf { it > 0.0 } ?: return@withPermit null

                            return@withPermit FlutterMediaOverlay.fromJson(
                                JSONObject(jsonString),
                                position + 1,
                                null,
                                link.title ?: "",
                                duration,
                                tocHrefs,
                            )
                        }
                    }
                }.awaitAll()
        }

    return resolveTocBoundaries(parsed)
}

private suspend fun Publication.resolveTocBoundaries(overlays: List<FlutterMediaOverlay?>): List<FlutterMediaOverlay?> {
    val toc = tableOfContents.flattenChildren()
    val items = overlays.flatMap { it?.items.orEmpty() }
    val trees = mutableMapOf<String, XhtmlIdTree>()
    val represented =
        items.flatMap { listOfNotNull(it.text, it.tocHref?.toString()) }.toSet() +
            overlays.flatMap { it?.narrationContainerTocHrefs.orEmpty() }
    val boundaries = toc.filter { it.href.resolve().toString() !in represented }
    for (href in items.filter { it.tocHref != null }.map { it.textFile }.distinct()) {
        if (boundaries.any {
                it.href
                    .resolve()
                    .removeFragment()
                    .isEquivalent(Url.invoke(href)) && it.href.resolve().fragment != null
            }
        ) {
            Url.invoke(href)?.let { xhtmlIdTree(it) }?.let { trees[href] = it }
        }
    }
    // Correct ownership before initial mapping and owner-based navigation see the items.
    return overlays.map { it?.withTocBoundaries(boundaries, trees)?.withTocTitles(toc) }
}

/**
 * Get the guided navigation media overlays for the publication, if any.
 *
 * Tries a single guided navigation document from [Publication.links] first (preferred, fewer
 * requests), then falls back to per-item alternates in [Publication.readingOrder].
 *
 * Returns null if the publication contains no guided navigation.
 */
suspend fun Publication.getGuidedNavigationMediaOverlays(): List<FlutterMediaOverlay>? {
    if (!hasGuidedNavigationMediaOverlays()) return null

    // Strategy 1: single guided navigation document in publication links (preferred).
    val singleDocLink = links.find { it.mediaType == guidedNavigationMediaType }
    if (singleDocLink != null) {
        val resolvedLink = resolvedTemplateLink(singleDocLink, emptyMap()) ?: return null
        val jsonString =
            get(resolvedLink)?.read()?.getOrNull()?.let { String(it) } ?: run {
                PluginLog.w(
                    TAG,
                    "::getGuidedNavigationMediaOverlays - unable to load ${singleDocLink.href}",
                )
                return null
            }
        val document =
            GuidedNavigationDocument.fromJSON(jsonString) ?: run {
                PluginLog.w(
                    TAG,
                    "::getGuidedNavigationMediaOverlays - failed to parse document from ${singleDocLink.href}",
                )
                return null
            }

        val rawOverlays =
            document.toMediaOverlays().mapNotNull { overlay ->
                val textFile = overlay.items.firstOrNull()?.textFile ?: return@mapNotNull null
                val roEntry =
                    readingOrder.withIndex().firstOrNull { (_, link) ->
                        Url.invoke(textFile)?.let { link.href.resolve().isEquivalent(it) } == true
                    }
                val position = (roEntry?.index ?: -1) + 1
                val duration = roEntry?.value?.duration ?: 0.0
                overlay.copy(
                    items =
                        overlay.items.map { item ->
                            item.copy(position = position, readingOrderItemDuration = duration)
                        },
                )
            }
        return resolveTocBoundaries(enrichOverlaysWithToc(rawOverlays)).filterNotNull()
    }

    // Strategy 2: per-item alternates in reading order.
    // Deduplicate: several readingOrder items may reference the same guided-navigation document.
    val guidedLinks =
        readingOrder
            .mapNotNull { roLink ->
                val guidedLink =
                    roLink.alternates.find { it.mediaType == guidedNavigationMediaType }
                        ?: return@mapNotNull null
                resolvedTemplateLink(
                    guidedLink,
                    LinkTemplateResolver.parameters(roLink, guidedLink),
                )
            }.distinctBy { it.href.toString() }
    if (guidedLinks.isEmpty()) return null

    val parsed: List<List<FlutterMediaOverlay>?> =
        coroutineScope {
            val gate = Semaphore(permits = mediaOverlayFetchConcurrency)
            guidedLinks
                .map { guidedLink ->
                    async(Dispatchers.IO) {
                        gate.withPermit {
                            val jsonString =
                                get(guidedLink)?.read()?.getOrNull()?.let { String(it) }
                                    ?: run {
                                        PluginLog.w(
                                            TAG,
                                            "::getGuidedNavigationMediaOverlays - unable to load ${guidedLink.href}",
                                        )
                                        return@withPermit null
                                    }
                            val document =
                                GuidedNavigationDocument.fromJSON(jsonString)
                                    ?: return@withPermit null
                            document.toMediaOverlays().mapNotNull { overlay ->
                                val textFile =
                                    overlay.items.firstOrNull()?.textFile
                                        ?: return@mapNotNull null
                                val roEntry =
                                    readingOrder.withIndex().firstOrNull { (_, link) ->
                                        Url
                                            .invoke(textFile)
                                            ?.let { link.href.resolve().isEquivalent(it) } == true
                                    }
                                val position = (roEntry?.index ?: -1) + 1
                                val duration = roEntry?.value?.duration ?: 0.0
                                overlay.copy(
                                    items =
                                        overlay.items.map { item ->
                                            item.copy(
                                                position = position,
                                                readingOrderItemDuration = duration,
                                            )
                                        },
                                )
                            }
                        }
                    }
                }.awaitAll()
        }

    return resolveTocBoundaries(enrichOverlaysWithToc(parsed.flatMap { it ?: emptyList() })).filterNotNull()
}

/**
 * Create a new Publication containing only the audio files from the media overlays.
 * This is used for the Sync Audiobook navigator.
 * Returns the new Publication and the list of media overlays, if any.
 * If there are no media overlays, returns the original publication and null.
 * Guided navigation is preferred over syncnarr media overlays when both are present.
 */
@OptIn(InternalReadiumApi::class)
suspend fun Publication.makeSyncAudiobook(): Pair<Publication, List<FlutterMediaOverlay?>?> {
    if (!hasSyncNarration()) {
        return Pair(this, null)
    }

    val mediaOverlays: List<FlutterMediaOverlay?>? =
        if (hasGuidedNavigationMediaOverlays()) {
            getGuidedNavigationMediaOverlays()
        } else {
            getMediaOverlays()
        }
    if (mediaOverlays == null) return Pair(this, null)
    val mediaOverlaysWithPages =
        mediaOverlays.withPhysicalPages(pageList, pageBreakDocumentIds(mediaOverlays))

    val manifest =
        Manifest(
            context = context,
            metadata = metadata.copy(conformsTo = setOf(Publication.Profile.AUDIOBOOK)),
            resources = resources,
            links = links,
            readingOrder = mediaOverlaysWithPages.toAudioReadingOrder(),
        )

    val pseudoPublication = Publication.Builder(manifest, container).build()
    return Pair(pseudoPublication, mediaOverlaysWithPages)
}

/**
 * Element ids in document order for every narrated text file that holds a page break without a
 * narration cue, keyed by [FlutterMediaOverlayItem.textFile]. Other files are not read, since
 * the cued page breaks already give the page.
 */
private suspend fun Publication.pageBreakDocumentIds(overlays: List<FlutterMediaOverlay?>): Map<String, List<String>> {
    val textFiles =
        overlays
            .textFilesWithUncuedPageBreaks(pageList)
            .mapNotNull { textFile -> Url.invoke(textFile)?.let { textFile to it } }
    if (textFiles.isEmpty()) return emptyMap()

    return coroutineScope {
        val gate = Semaphore(permits = mediaOverlayFetchConcurrency)
        textFiles
            .map { (textFile, url) ->
                async(Dispatchers.IO) {
                    gate.withPermit { xhtmlIdTree(url)?.let { textFile to it.ids.toList() } }
                }
            }.awaitAll()
            .filterNotNull()
            .toMap()
    }
}

/**
 * The narrated text files holding a labelled [pageList] entry that no narration item points at.
 */
fun List<FlutterMediaOverlay?>.textFilesWithUncuedPageBreaks(pageList: List<Link>): List<String> {
    val pageBreaks =
        pageList.mapNotNull { link ->
            val url = link.href.resolve()
            val id = url.fragment?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            if (link.title.isNullOrEmpty()) return@mapNotNull null
            url.removeFragment() to id
        }
    if (pageBreaks.isEmpty()) return emptyList()

    val cuedIdsByFile =
        flatMap { it?.items.orEmpty() }.groupBy({ it.textFile }, { it.textId }).mapValues { it.value.toSet() }
    return cuedIdsByFile.mapNotNull { (textFile, cuedIds) ->
        val url = Url.invoke(textFile) ?: return@mapNotNull null
        textFile.takeIf { pageBreaks.any { (file, id) -> file.isEquivalent(url) && id !in cuedIds } }
    }
}

/**
 * Sets [FlutterMediaOverlayItem.physicalPage] on every item to the label of the latest page
 * break in [pageList] at or before it. Text before the first page break in a file gets the last
 * page break of the earlier files. Returns the overlays unchanged when [pageList] is empty.
 *
 * [documentIds] maps a text file to its element ids in document order, so a page break without
 * a narration cue still applies to the text after it. Without an entry, only a narrated page
 * break advances the page.
 */
fun List<FlutterMediaOverlay?>.withPhysicalPages(
    pageList: List<Link>,
    documentIds: Map<String, List<String>> = emptyMap(),
): List<FlutterMediaOverlay?> {
    val pages =
        pageList.mapNotNull { link ->
            val url = link.href.resolve()
            val id = url.fragment?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            val title = link.title?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            PageBreak(url.removeFragment(), id, title)
        }
    if (pages.isEmpty()) return this

    val pagesByFile = mutableMapOf<String, Map<String, String>>()

    fun pagesIn(textFile: String): Map<String, String> =
        pagesByFile.getOrPut(textFile) {
            val file = Url.invoke(textFile) ?: return@getOrPut emptyMap()
            pages.filter { it.file.isEquivalent(file) }.associate { it.id to it.title }
        }

    // Per text file: each element id mapped to the latest page break at or before it in that file.
    val pageAtIdByFile = mutableMapOf<String, Map<String, String?>>()

    fun pageAtId(textFile: String): Map<String, String?>? {
        val ids = documentIds[textFile] ?: return null
        return pageAtIdByFile.getOrPut(textFile) {
            val breaks = pagesIn(textFile)
            var latest: String? = null
            ids.associateWith { id -> breaks[id]?.also { latest = it } ?: latest }
        }
    }

    // The page at the start of a file, so a page break after the last narrated item of an earlier
    // file still counts. pageList is in reading order, which also covers files without narration.
    fun pageAtStart(
        textFile: String,
        previousFile: String?,
        current: String?,
    ): String? {
        val file = Url.invoke(textFile)
        val first = file?.let { pages.indexOfFirst { page -> page.file.isEquivalent(it) } } ?: -1
        if (first >= 0) return pages.getOrNull(first - 1)?.title
        val previous = previousFile?.let { Url.invoke(it) }
        val last = previous?.let { pages.indexOfLast { page -> page.file.isEquivalent(it) } } ?: -1
        return if (last >= 0) pages[last].title else current
    }

    var currentPage: String? = null
    var currentFile: String? = null
    return map { overlay ->
        overlay?.copy(
            items =
                overlay.items.map { item ->
                    val inDocument = pageAtId(item.textFile)
                    val page =
                        if (inDocument != null && item.textId in inDocument) {
                            inDocument[item.textId]
                        } else {
                            pagesIn(item.textFile)[item.textId]
                        }
                    if (page != null) {
                        currentPage = page
                    } else if (item.textFile != currentFile) {
                        currentPage = pageAtStart(item.textFile, currentFile, currentPage)
                    }
                    currentFile = item.textFile
                    item.copy(physicalPage = currentPage)
                },
        )
    }
}

private data class PageBreak(
    val file: Url,
    val id: String,
    val title: String,
)

/**
 * Builds the audiobook reading order from every audio resource referenced by sync narration.
 * Note that a single sync narration document can span multiple audio files.
 */
private fun List<FlutterMediaOverlay?>.toAudioReadingOrder(): List<Link> {
    data class AudioResource(
        val firstItem: FlutterMediaOverlayItem,
        val duration: Double,
    )

    val audioResources = linkedMapOf<String, AudioResource>()
    flatMap { overlay -> overlay?.items ?: emptyList() }
        .forEach { item ->
            val end = item.audioEnd ?: return@forEach
            val current = audioResources[item.audioFile]
            audioResources[item.audioFile] =
                AudioResource(
                    firstItem = current?.firstItem ?: item,
                    duration = maxOf(current?.duration ?: 0.0, end),
                )
        }

    return audioResources
        .mapNotNull { (audioFile, resource) ->
            Href
                .invoke(audioFile)
                ?.let { href ->
                    Link(
                        href,
                        mediaType = resource.firstItem.audioMediaType,
                        duration = resource.duration,
                        title = resource.firstItem.title,
                    )
                }
        }.filter { it.duration != null && it.duration!! > 0.0 }
}

/**
 * Get the text id from a Locator's fragments or cssSelector, if any.
 */
fun Locator.getTextId(): String? {
    val cssFragment =
        locations.cssSelector ?: locations.fragments.find {
            it.isNotEmpty() && !it.contains("=")
        } ?: return null

    return cssFragment.removePrefix("#")
}

/**
 * Make a new copy with a new time fragment
 */
fun Locator.copyWithTimeFragment(time: Duration): Locator = copyWithTimeFragment(time.toSeconds)

/**
 * Make a new copy with a new time fragment
 */
fun Locator.copyWithTimeFragment(time: Number): Locator =
    copyWithLocations(
        fragments = makeTimeFragments(time),
    )

/**
 * Helper for making a valid t=<time> fragment for kotlin-toolkit.
 * to cast to int.
 */
fun makeTimeFragments(time: Number): List<String> = listOf("t=$time")

/**
 * Get progression from [Locator.Locations.progression]
 */
val Locator.progression: Double?
    get() = locations.progression

/**
 * Computes the time position from the resource duration.
 * This takes progression value over time fragment, if both are present
 */
@OptIn(InternalReadiumApi::class)
fun Locator.Locations.timeWithDuration(duration: Duration?): Duration? =
    letIfBothNotNull(duration?.toSeconds, progression)?.let { (d, p) -> d * p }?.seconds
        ?: time

/**
 * Computes the time position from the resource duration.
 * This takes progression value over time fragment, if both are present
 */
fun Locator.Locations.timeWithDuration(duration: Int?): Duration? = timeWithDuration(duration?.seconds)

/**
 * Computes the time position from the resource duration.
 * This takes progression value over time fragment, if both are present
 */
fun Locator.Locations.timeWithDuration(duration: Double?): Duration? = timeWithDuration(duration?.seconds)

/**
 * Find a link in the reading order from its href.
 */
fun Publication.findReadingOrderLink(href: Url): Link? = readingOrder.firstOrNull { href.isEquivalent(it.href.resolve()) }

/**
 * Get the duration for an item in the reading order.
 */
fun Publication.getReadingOrderItemDuration(href: Url): Duration? = findReadingOrderLink(href)?.duration?.takeIf { it >= 0.0 }?.seconds

/**
 * Helper for getting all cssSelectors for a HTML document.
 */
suspend fun Publication.findAllCssSelectors(href: Url): List<String>? {
    if (!conformsTo(Publication.Profile.EPUB)) {
        PluginLog.w(TAG, "::findAllCssSelectors - this only works for an EPUB Profile")
        return null
    }

    val cleanHref = href.cleanHref()

    val contentItems =
        content(
            Locator(
                href = cleanHref,
                mediaType = MediaType.XHTML,
            ),
        ) ?: run {
            PluginLog.w(TAG, "::findAllCssSelectors - no content service found")
            return null
        }

    val ids = arrayListOf<String>()
    for (element in contentItems) {
        if (element !is Content.TextElement) {
            continue
        }

        if (element.locator.href
                .cleanHref()
                .path != cleanHref.path
        ) {
            // We iterated to the next document, stopping
            break
        }

        // We are only interested in #id type of cssSelectors.
        val cssSelector =
            element.locator.locations.cssSelector
                ?.takeIf { it.startsWith("#") } ?: continue

        ids.add(cssSelector)
    }

    return ids
}

/**
 * Parse the element id tree of an XHTML resource, or null when it cannot be read.
 */
suspend fun Publication.xhtmlIdTree(href: Url): XhtmlIdTree? {
    val bytes =
        get(href.cleanHref())?.read()?.getOrNull() ?: run {
            PluginLog.w(TAG, "::xhtmlIdTree - unable to read $href")
            return null
        }
    return XhtmlIdTree(bytes)
}

/**
 * Get the Table of Content title from a href.
 */
fun Publication.getTitleFromTocHref(tocHref: String?): String? {
    if (tocHref == null || tocHref.isEmpty()) return null

    for (tocLink in tableOfContents.flattenChildren()) {
        if (tocLink.href
                .resolve()
                .toString()
                .equals(tocHref, ignoreCase = true)
        ) {
            return tocLink.title
        }
    }

    return null
}

/**
 * Remove query and fragment from the Url
 */
fun Url.cleanHref() = removeFragment().removeQuery()

val Href.fragmentParameters: Map<String, String>
    get() =
        resolve()
            .fragment
            // Splits parameters
            ?.split("&")
            ?.filter { !it.startsWith("=") }
            ?.map { it.split("=") }
            // Only keep named parameters
            ?.filter { it.size == 2 }
            ?.associate { it[0].trim().lowercase(Locale.ROOT) to it[1].trim() }
            ?: mapOf()

/**
 * Media fragment, used for example in audiobooks.
 *
 * https://www.w3.org/TR/media-frags/
 */
val Href.time: Duration?
    get() =
        fragmentParameters["t"]?.toIntOrNull()?.seconds

/**
 * Returns a list of `Link` after flattening the `children`.
 */
fun List<Link>.flattenChildren(): List<Link> {
    fun Link.flattenChildren(): List<Link> = listOf(this) + children.flattenChildren()

    return flatMap { it.flattenChildren() }
}

private val tocHrefLocationKey = "tocHref"

/**
 * A CSS Selector.
 */
val Locator.Locations.tocHref: String?
    get() = this[tocHrefLocationKey] as? String

/**
 * Add a tocHref to Locator.locations.otherLocations.
 */
fun Locator.copyWithTocHref(tocLink: Link): Locator = this.copyWithTocHref(tocLink.href.resolve())

/**
 * Add a tocHref to Locator.locations.otherLocations.
 */
fun Locator.copyWithTocHref(tocUrl: Url?): Locator {
    if (tocUrl == null) return copy()

    return this.copyWithAdditionalLocations(mapOf(tocHrefLocationKey to tocUrl.toString()))
}

private val physicalPageLocationKey = "physicalPage"

/**
 * Add a physicalPage label to Locator.locations.otherLocations.
 */
fun Locator.copyWithPhysicalPage(physicalPage: String?): Locator {
    if (physicalPage.isNullOrEmpty()) return this

    return this.copyWithAdditionalLocations(mapOf(physicalPageLocationKey to physicalPage))
}

/**
 * Make a copy of the locator by adding more values to Locator.Locations.otherLocations.
 */
fun Locator.copyWithAdditionalLocations(additionalValues: Map<String, Any>) =
    copyWithLocations(
        otherLocations = locations.otherLocations + additionalValues,
    )

/**
 * Add currentPage and totalPages to [Locator.locations]
 */
fun Locator.addPageNumber(
    pageIndex: Int,
    totalPages: Int,
) = copyWithAdditionalLocations(
    mapOf(
        "currentPage" to pageIndex,
        "totalPages" to totalPages,
    ),
)

// Resolves preferences against the publication's layout. The first-element top margin and
// the margin-decoration space are reflowable-text affordances, so they're dropped for every
// non-reflowable publication (fixed/scrolled layouts and image publications, which report no
// layout) where they would otherwise shift the full-page content.
fun FlutterEpubPreferences.effectiveForLayout(layout: Layout?): FlutterEpubPreferences =
    if (layout?.isReflowable == true) this else copy(firstElementTopMargin = null, makeSpaceForMarginDecoration = null)

val Layout.isFixed: Boolean
    get() = this == Layout.FIXED

val Layout.isReflowable: Boolean
    get() = this == Layout.REFLOWABLE

val Layout.isScrolled: Boolean
    get() = this == Layout.SCROLLED

/**
 * Get the duration in seconds, that includes decimals. Unlike [Duration.inWholeSeconds]
 */
val Duration.toSeconds: Double
    get() = toDouble(DurationUnit.SECONDS)

/**
 * Metadata read from a CBZ/DiViNa `ComicInfo.xml`. Only the fields this plugin surfaces.
 */
data class ComicInfoMetadata(
    val title: String?,
    val authors: List<String>,
)

/**
 * Reads `ComicInfo.xml` (the ComicRack metadata standard) from an image-based publication.
 *
 * WORKAROUND for a kotlin-toolkit gap: swift-toolkit's `ImageParser` parses `ComicInfo.xml`
 * into the publication [org.readium.r2.shared.publication.Metadata] (title, authors, …), but
 * kotlin-toolkit (≤ 3.4.0 / main) does not — its `ImageParser` emits only
 * `Metadata(conformsTo = [DIVINA])`, so CBZ titles come back blank on Android. This reads the
 * standard fields we display so Android matches iOS.
 *
 * TODO(upstream): remove once kotlin-toolkit's ImageParser parses ComicInfo.xml.
 *   Tracking issue: https://github.com/readium/kotlin-toolkit/issues/<TBD>
 */
suspend fun Publication.readComicInfoMetadata(): ComicInfoMetadata? {
    val link = Link(href = Url("ComicInfo.xml") ?: return null)
    val xml =
        get(link)?.read()?.getOrNull()?.let { String(it) } ?: return null
    return parseComicInfo(xml)
}

private fun parseComicInfo(xml: String): ComicInfoMetadata? =
    try {
        val parser = Xml.newPullParser()
        parser.setInput(StringReader(xml))
        var title: String? = null
        val authors = mutableListOf<String>()
        var currentTag: String? = null
        var event = parser.eventType
        while (event != XmlPullParser.END_DOCUMENT) {
            when (event) {
                XmlPullParser.START_TAG -> {
                    currentTag = parser.name
                }

                XmlPullParser.END_TAG -> {
                    currentTag = null
                }

                XmlPullParser.TEXT -> {
                    val text = parser.text?.trim().orEmpty()
                    if (text.isNotEmpty()) {
                        when (currentTag) {
                            // ComicInfo <Writer> is a comma-separated author list, matching
                            // swift-toolkit's `writers.map { Contributor(name: $0) }`.
                            "Title" -> {
                                title = text
                            }

                            "Writer" -> {
                                authors +=
                                    text.split(",").map { it.trim() }.filter { it.isNotEmpty() }
                            }
                        }
                    }
                }
            }
            event = parser.next()
        }
        ComicInfoMetadata(title, authors)
    } catch (e: Exception) {
        PluginLog.w(TAG, "::parseComicInfo - failed to parse ComicInfo.xml: ${e.message}")
        null
    }
