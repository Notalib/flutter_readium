/**
 * FlutterAudioPreferences — maps Dart AudioPreferences JSON to upstream types.
 *
 * Extracts `preferencesFromString` from FlutterAudioNavigator and the
 * `setAudioPreferences` mapping from the god class into one focused module.
 *
 * Dart key → upstream key:
 *   speed             → playbackRate
 *   seekInterval (s)  → skipBackwardInterval / skipForwardInterval (s)
 *   updateIntervalSecs (s) → pollInterval (ms)
 *
 * Volume is not a Dart preference: `setAudioVolume` sets it for all navigators,
 * and every conversion here carries that value so upstream never resets it.
 */

import { AudioNavigator, AudioPreferences, IAudioPreferences } from "@readium/navigator";
import { normalizeTypes } from "./FlutterEpubPreferences";
import { createLogger } from "../utils/ReadiumPluginLogger";

export { IAudioPreferences };

const log = createLogger("AudioPrefs");

/** The volume (0–1) every new audio navigator starts with. */
let outputVolume = 1;
let volumeWarningLogged = false;

/**
 * Sets the volume and writes it to [nav]'s engine directly. Unlike `submitPreferences`, this does
 * not restart position polling, so it can be called many times a second.
 */
export function setOutputVolume(volume: number, nav: AudioNavigator | undefined): void {
  outputVolume = volume;
  if (!nav) return;
  // Upstream keeps the engine private; this is the only way to change volume without side effects.
  const engine = (nav as unknown as { pool?: { audioEngine?: { setVolume?: unknown } } }).pool?.audioEngine;
  if (typeof engine?.setVolume !== "function") {
    if (!volumeWarningLogged) {
      volumeWarningLogged = true;
      log.warn("AudioNavigator engine not found; volume applies to new navigators only");
    }
    return;
  }
  (engine.setVolume as (v: number) => void).call(engine, volume);
}

/** Convert Dart AudioPreferences JSON string to an `IAudioPreferences` object. */
export function audioPreferencesFromJson(preferencesString: string): IAudioPreferences {
  const prefs = normalizeTypes(JSON.parse(preferencesString));
  return {
    volume: outputVolume,
    playbackRate: prefs.speed ?? null,
    skipBackwardInterval: prefs.seekInterval ?? null,
    skipForwardInterval: prefs.seekInterval ?? null,
    pollInterval:
      prefs.updateIntervalSecs != null
        ? prefs.updateIntervalSecs * 1000
        : null,
    autoPlay: true,
  };
}

/**
 * Parse Dart AudioPreferences JSON and submit them to a live `AudioNavigator`.
 * Mirrors `setAudioPreferences` in the original `_ReadiumReader` god class.
 */
export function applyAudioPreferences(nav: AudioNavigator, preferencesJson: string): void {
  const prefs = JSON.parse(preferencesJson);
  nav.submitPreferences(new AudioPreferences({
    volume: outputVolume,
    playbackRate: prefs.speed ?? null,
    skipBackwardInterval: prefs.seekInterval ?? null,
    skipForwardInterval: prefs.seekInterval ?? null,
    pollInterval: prefs.updateIntervalSecs != null
      ? prefs.updateIntervalSecs * 1000
      : null,
  }));
}
