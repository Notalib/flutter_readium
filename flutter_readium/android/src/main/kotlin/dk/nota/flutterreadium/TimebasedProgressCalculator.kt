package dk.nota.flutterreadium

import org.readium.r2.navigator.extensions.time
import org.readium.r2.shared.InternalReadiumApi
import org.readium.r2.shared.publication.Locator
import org.readium.r2.shared.publication.Publication
import kotlin.math.roundToLong
import kotlin.time.DurationUnit

/**
 * Fills a missing progression and totalProgression from the locator's `t=` time and the
 * reading-order durations, with upstream `AudioNavigator`'s formula. A locator built from a ToC
 * link carries only `t=`.
 */
@OptIn(InternalReadiumApi::class)
internal fun Publication.withTimebasedProgressions(locator: Locator): Locator {
    val locations = locator.locations
    if (locations.progression != null && locations.totalProgression != null) return locator
    val time = locations.time?.toDouble(DurationUnit.SECONDS) ?: return locator
    val index = readingOrder.indexOf(findReadingOrderLink(locator.href)).takeIf { it >= 0 } ?: return locator

    val durations = readingOrder.map { link -> link.duration?.takeIf { it > 0.0 } }
    val duration = durations[index]
    val offset = duration?.let { time.coerceIn(0.0, it) } ?: time

    val progression = locations.progression ?: duration?.let { offset / it }
    val totalProgression =
        locations.totalProgression
            ?: durations.takeIf { null !in it }?.filterNotNull()?.let { known ->
                val total = metadata.duration?.takeIf { it > 0.0 } ?: known.sum()
                (known.take(index).sum() + offset) / total
            }

    return locator.copy(locations = locations.copy(progression = progression, totalProgression = totalProgression))
}

internal fun computePublicationDurationMs(durationsSeconds: List<Double?>): Double? {
    val validDurations =
        durationsSeconds.mapNotNull { duration ->
            duration?.takeIf { it.isFinite() && it > 0.0 }
        }

    if (validDurations.size != durationsSeconds.size || validDurations.isEmpty()) {
        return null
    }

    return validDurations.sum() * 1000.0
}

internal fun computeTotalProgressDurationMs(
    totalProgression: Double?,
    publicationDurationMs: Double?,
): Double? {
    val durationMs = publicationDurationMs ?: return null
    val progression = totalProgression ?: return null
    if (!progression.isFinite()) {
        return null
    }

    val clampedProgression = progression.coerceIn(0.0, 1.0)
    return (clampedProgression * durationMs).roundToLong().toDouble()
}
