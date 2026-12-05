/**
 * The page must never play audio: a phone that makes sound next to its own microphone
 * echoes. An init script (see `instrument` in helpers.ts) records every way a page could
 * produce sound; this test uses the whole app and then checks that none was touched.
 */
import { expect, test } from "@playwright/test";
import { DEMO_TRACK, clientId, expectMic, micOn, openHost, openPhone, recorded, tab, type Karaoke } from "./helpers";

const SOUND_MAKERS = ["AudioContext", "webkitAudioContext", "OfflineAudioContext", "Audio", "play", "media-element"];

test("no audio output path: nothing is ever played, attached or routed to the speakers", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Quiet");
  const id = await clientId(page);

  // Use everything once, with a song "playing" on the host.
  await host.evaluate((trackId) => {
    window.host.publishPlayback({ trackId, status: "playing", positionSec: 1 });
  }, DEMO_TRACK);
  await micOn(page);
  await page.getByTestId("mic-mute").click();
  await page.getByTestId("mic-mute").click();
  await expectMic(page, "live");

  await tab(page, "remote");
  await page.getByTestId("btn-playpause").click();
  await page.getByTestId("panic").click();
  await tab(page, "songs");
  await page.locator(`[data-testid="track"][data-track="${DEMO_TRACK}"]`).getByTestId("track-add").click();
  await expect(page.getByTestId("queue-item")).toHaveCount(1);
  await tab(page, "mic");

  // An interrupted capture and a resume (second capture, track swapped into the connection).
  await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.mic.debugSimulate("track-ended"));
  await page.getByTestId("mic-resume").click();
  await expectMic(page, "live");

  // A new connection after the host reloads.
  await host.reload();
  await host.waitForFunction(() => window.host !== undefined);
  await expect.poll(() => host.evaluate((phoneId) => window.host.received("rtc.offer", phoneId).length, id), { timeout: 15_000 }).toBeGreaterThan(0);
  await expectMic(page, "live");

  const calls = await recorded(page);
  // The recorder was running: it saw the capture and the peer connections.
  expect(calls.filter((call) => call.what === "getUserMedia").length).toBe(2);
  expect(calls.filter((call) => call.what === "RTCPeerConnection").length).toBe(2);
  // And it saw nothing that makes sound.
  expect(calls.filter((call) => SOUND_MAKERS.includes(call.what))).toEqual([]);

  // No media element anywhere in the document.
  expect(await page.locator("audio, video, embed, object, iframe").count()).toBe(0);

  // The peer connection only sends: one transceiver, send-only in both the offer and the result.
  const directions = await page.evaluate(() => {
    const pc = (window as unknown as { __karaoke: Karaoke }).__karaoke.mic.peerConnection;
    return pc ? pc.getTransceivers().map((transceiver) => [transceiver.direction, transceiver.currentDirection]) : null;
  });
  expect(directions).toEqual([["sendonly", "sendonly"]]);
  // Nothing arrives from the host: no inbound audio packets on the phone.
  const inbound = await page.evaluate(async () => {
    const pc = (window as unknown as { __karaoke: Karaoke }).__karaoke.mic.peerConnection;
    if (!pc) return null;
    let packets = 0;
    (await pc.getStats()).forEach((stat) => {
      if (stat.type === "inbound-rtp") packets += stat.packetsReceived ?? 0;
    });
    return packets;
  });
  expect(inbound).toBe(0);

  // Self-check of the recorder: had the page made an AudioContext, it would have been seen.
  await page.evaluate(() => void new AudioContext().close());
  expect((await recorded(page)).some((call) => call.what === "AudioContext")).toBe(true);
  await phoneContext.close();
});
