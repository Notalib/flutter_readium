/** @jest-environment jsdom */
import { AudioNavigator } from "@readium/navigator";
import { Link, Links, Manifest, Metadata, Publication } from "@readium/shared";
import {
  applyAudioPreferences,
  audioPreferencesFromJson,
  setOutputVolume,
} from "../preferences/FlutterAudioPreferences";

function fakeNavigator(setVolume: jest.Mock): AudioNavigator {
  return { pool: { audioEngine: { setVolume } } } as unknown as AudioNavigator;
}

describe("audio output volume", () => {
  afterEach(() => setOutputVolume(1, undefined));

  it("new navigators start at the output volume, not a Dart preference", () => {
    setOutputVolume(0.3, undefined);

    expect(audioPreferencesFromJson('{"volume":0.9,"speed":1.5}').volume).toBe(0.3);
  });

  it("writes the volume to the navigator's engine", () => {
    const setVolume = jest.fn();

    setOutputVolume(0.25, fakeNavigator(setVolume));

    expect(setVolume).toHaveBeenCalledWith(0.25);
  });

  it("live preference changes carry the output volume and the Dart fields", () => {
    const submitPreferences = jest.fn();
    setOutputVolume(0.6, undefined);

    applyAudioPreferences({ submitPreferences } as unknown as AudioNavigator, '{"speed":1.5,"seekInterval":15}');

    expect(submitPreferences.mock.calls[0][0]).toMatchObject({
      volume: 0.6,
      playbackRate: 1.5,
      skipBackwardInterval: 15,
      skipForwardInterval: 15,
    });
  });

  it("keeps the volume for later navigators when the engine cannot be reached", () => {
    expect(() => setOutputVolume(0.4, {} as AudioNavigator)).not.toThrow();

    expect(audioPreferencesFromJson("{}").volume).toBe(0.4);
  });

  // Fails when an upstream update renames the private engine; volume changes then only reach new navigators.
  it("finds the engine of a real upstream AudioNavigator", () => {
    const publication = new Publication({
      manifest: new Manifest({
        metadata: new Metadata({ title: new Map([["en", "Audiobook"]]) as never }),
        links: new Links([]),
        readingOrder: new Links([new Link({ href: "track1.mp3", type: "audio/mpeg" })]),
      }),
    });
    // Every listener is a no-op; the test only reads the navigator's shape.
    const listeners = new Proxy({}, { get: () => () => {} }) as ConstructorParameters<typeof AudioNavigator>[1];
    const nav = new AudioNavigator(publication, listeners);

    const engine = (nav as unknown as { pool?: { audioEngine?: { setVolume?: unknown } } }).pool?.audioEngine;
    expect(typeof engine?.setVolume).toBe("function");
    nav.destroy();
  });
});
