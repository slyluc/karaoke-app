/**
 * The phone page must never play audio (a phone that plays sound next to its own
 * microphone echoes). This scans the application source for every way a page could make
 * sound. The end-to-end suite checks the same thing in a running browser.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

const FORBIDDEN: Array<[RegExp, string]> = [
  [/AudioContext/, "Web Audio"],
  [/<audio\b/i, "an <audio> element"],
  [/<video\b/i, "a <video> element"],
  [/createElement\(\s*["'`](audio|video)["'`]/, "a media element made in script"],
  [/new\s+Audio\s*\(/, "an Audio object"],
  [/\.srcObject\b/, "a stream attached to a media element"],
  [/createMediaStreamSource|createMediaElementSource|createMediaStreamDestination/, "a Web Audio graph"],
  [/\.play\s*\(/, "media playback"],
  [/speechSynthesis|SpeechSynthesisUtterance/, "speech output"],
  [/ontrack\b|addEventListener\(\s*["'`]track["'`]/, "a handler for incoming media"],
];

describe("no audio output path", () => {
  const sources = [...filesUnder(path.join(root, "src")), path.join(root, "index.html")];

  it("scans the whole application", () => {
    expect(sources.length).toBeGreaterThan(20);
    expect(sources.some((file) => file.endsWith("controller.ts"))).toBe(true);
  });

  it.each(FORBIDDEN)("the source never uses %s (%s)", (pattern) => {
    const offenders = sources.filter((file) => pattern.test(readFileSync(file, "utf8"))).map((file) => path.relative(root, file));
    expect(offenders).toEqual([]);
  });

  it("only ever adds a send-only transceiver to the peer connection", () => {
    const controller = readFileSync(path.join(root, "src/mic/controller.ts"), "utf8");
    expect(controller).toContain('direction: "sendonly"');
    expect(controller).not.toMatch(/recvonly|sendrecv/);
  });
});
