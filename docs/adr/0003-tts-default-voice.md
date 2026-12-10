# ADR 0003: Reporting the default TTS voice

- **Status:** Accepted
- **Date:** 2026-11-30
- **Scope:** `ttsGetAvailableVoices` and `ReaderTTSVoice.active` on iOS, Android, and web

## Context

Apps show a voice picker in their read-aloud settings. Until the user chooses a voice, the app knows no voice name to show, so the picker is empty.

On web the plugin picks the voice itself when the app has chosen none. Given only a language, Chrome takes the first installed voice for it, which on macOS is a novelty voice. So `pickDefaultVoice` in `flutter_readium/web/src/navigators/defaultVoice.ts` picks one at speak time:

- It keeps the voices whose primary language matches, and drops novelty and very-low-quality voices (lists from `@readium/speech`).
- It scores the rest: local voice +8, browser default (`voice.default`) +4, exact language and region +2, high-quality name (`Premium`, `Enhanced`, `Natural`) +1. Each criterion outweighs all later ones. Equal scores keep the browser's order.
- The language is the `languageOverride` preference, else the element's `xml:lang`, else the publication's first language. A book with mixed languages uses a different voice per language.

An app cannot repeat this: Dart has neither `voice.default` nor the voice lists, and a copy would drift.

`ReaderTTSVoice.active` already existed, with a different meaning on each platform:

| Platform | `active` before this ADR |
|---|---|
| iOS | Never sent (`null`) |
| Android | `true` for a voice in the app's per-language voice preferences |
| Web | Never sent (`null`) |

## Decision

On web, `ttsGetAvailableVoices` sets `active: true` on the voice `pickDefaultVoice` picks for each primary language among the installed voices, and `false` on the rest. The scoring stays in `defaultVoice.ts`. No method, event, or field is added.

An app shows the voice it chose for a language. If it chose none, it shows the `active` voice for that language, marked as the default. If no voice is `active`, it shows a "Select voice" prompt.

iOS and Android are unchanged.

## Consequences

- Web reports the voice it reads with, so the picker is no longer empty there.
- `active` now means different things per platform: the default voice on web, the app's choice on Android, nothing on iOS. The field's doc comment states this. Apps should take their own choice from their own state and use `active` only as the fallback.
- Web marks per primary language (`en`), while speech uses the full tag (`en-GB`), which adds the +2 region bonus. The two can differ when several local, non-default voices of one language but different regions are installed and the text is tagged with a region. Using the open publication's language instead would be exact for its main language, but needs the reader instance and marks nothing before a book is open.
- The marked voice is not pinned. It changes when the book's language changes or the browser installs other voices.

## Alternatives

- A new `isDefault` field, or returning the picked voice from `ttsEnable` or a state event: new API for something the existing `active` field carries, and still one answer per language.
- An app-side guess in Dart: duplicates the scoring and lacks `voice.default` and the quality lists.
- Marking one voice per full language tag: several voices per language would be `active`, and the app would have to match regions itself.

## Follow-up: native default voices

Native apps still show an empty picker until the user chooses a voice. Find out which voice swift-toolkit (`AVTTSEngine`) and kotlin-toolkit (Android `TextToSpeech`) use when the app sets none, and whether the plugin can report it the same way: `active` for the default voice of each language. On Android that would change `active` from "the app's choice" to "the voice in use", which an app reading it today would notice.
