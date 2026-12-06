/**
 * The page must never play audio: a phone that makes sound next to its own microphone
 * echoes. An init script (see `instrument` in helpers.ts) records every way a page could
 * produce sound; these tests use the whole app and then check that none was touched.
 *
 * Since pitch detection the page does make an AudioContext, to listen to its own capture.
 * What is checked is therefore stricter than "no AudioContext": every node that could make
 * sound, and every connection in the graph. The only connection allowed is the microphone
 * source into a worklet node that has no outputs. Nothing may ever reach the destination.
 */
import { expect, test, type Page } from "@playwright/test";
import { DEMO_TRACK, clientId, expectMic, hostPlays, micOn, openHost, openPhone, pitchFrames, recorded, tab, type Karaoke, type Recorded } from "./helpers";

/** Anything that plays, or that makes a signal which could be played. */
const SOUND_MAKERS = [
  "webkitAudioContext",
  "OfflineAudioContext",
  "Audio",
  "play",
  "media-element",
  "createOscillator",
  "createBufferSource",
  "createConstantSource",
  "createMediaElementSource",
  "createMediaStreamDestination",
  "createScriptProcessor",
  "createBuffer",
  "decodeAudioData",
  "new OscillatorNode",
  "new AudioBufferSourceNode",
  "new ConstantSourceNode",
  "new MediaElementAudioSourceNode",
  "new MediaStreamAudioDestinationNode",
];
const GAINS = ["createGain", "new GainNode"];

interface Connection {
  from: string;
  to: string;
  fromOutputs: number;
  fromGain: number | null;
}

function connections(calls: Recorded[]): Connection[] {
  return calls.filter((call) => call.what === "connect").map((call) => call.detail as Connection);
}

async function sendOnlyAndNothingInbound(page: Page): Promise<void> {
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
}

test("no audio output path: nothing is ever played, attached or routed to the speakers", async ({ browser, context }) => {
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Quiet");
  const id = await clientId(page);

  // Use everything once, with a song "playing" on the host, so pitch detection really runs.
  await hostPlays(host, DEMO_TRACK, 1);
  await micOn(page);
  await expect.poll(async () => (await pitchFrames(host, id)).length, { timeout: 15_000 }).toBeGreaterThan(2);
  await page.getByTestId("mic-mute").click();
  await page.getByTestId("mic-mute").click();
  await expectMic(page, "live");

  await tab(page, "remote");
  await page.getByTestId("btn-playpause").click(); // pause: detection goes to sleep
  await page.getByTestId("btn-playpause").click(); // play: and wakes up again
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
  // The reloaded host says the song is playing again: frames flow to it from the second capture.
  await hostPlays(host, DEMO_TRACK, 5);
  await expect.poll(async () => (await pitchFrames(host, id)).length, { timeout: 15_000 }).toBeGreaterThan(2);

  const calls = await recorded(page);
  // The recorder was running: it saw the captures, the peer connections and the listening graphs.
  expect(calls.filter((call) => call.what === "getUserMedia").length).toBe(2);
  expect(calls.filter((call) => call.what === "RTCPeerConnection").length).toBe(2);
  // One audio context per capture, used for listening only.
  expect(calls.filter((call) => call.what === "AudioContext").length).toBe(2);
  expect(calls.filter((call) => call.what === "createMediaStreamSource").length).toBe(2);
  // The worklet nodes have an input and no output at all.
  expect(calls.filter((call) => call.what === "new AudioWorkletNode").map((call) => call.detail)).toEqual([
    { numberOfInputs: 1, numberOfOutputs: 0 },
    { numberOfInputs: 1, numberOfOutputs: 0 },
  ]);
  // And it saw nothing that makes sound, and not even a gain node.
  expect(calls.filter((call) => SOUND_MAKERS.includes(call.what) || GAINS.includes(call.what))).toEqual([]);
  // The whole graph, both times: microphone into the worklet. Nothing goes anywhere else.
  expect(connections(calls).map((connection) => `${connection.from} -> ${connection.to}`)).toEqual([
    "MediaStreamAudioSourceNode -> AudioWorkletNode",
    "MediaStreamAudioSourceNode -> AudioWorkletNode",
  ]);
  expect(connections(calls).some((connection) => connection.to === "AudioDestinationNode")).toBe(false);
  expect(await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.pitch.anchored)).toBe(false);

  // No media element anywhere in the document.
  expect(await page.locator("audio, video, embed, object, iframe").count()).toBe(0);
  await sendOnlyAndNothingInbound(page);

  // Self-check of the recorder: had the page tied anything to the speakers, it would have been seen.
  await page.evaluate(() => {
    const probe = new AudioContext();
    const gain = probe.createGain();
    gain.connect(probe.destination);
    void probe.close();
  });
  const after = await recorded(page);
  expect(after.filter((call) => call.what === "AudioContext").length).toBe(3);
  expect(after.some((call) => call.what === "createGain")).toBe(true);
  expect(connections(after).some((connection) => connection.from === "GainNode" && connection.to === "AudioDestinationNode")).toBe(true);
  await phoneContext.close();
});

test("the fallback for a browser that will not call an output-less worklet still cannot make a sound", async ({ browser, context }) => {
  // `pitch-stall` makes the first worklet node behave as if the browser never called it. The
  // engine then rebuilds the node with one output and ties it to the destination through a
  // gain of 0. This has never been needed in Chrome; it is there for browsers that could not
  // be tried (Safari on an iPhone). The processor never writes to its output.
  const host = await openHost(context);
  const { context: phoneContext, page } = await openPhone(browser, "Anchor", "&debug=pitch-stall");
  const id = await clientId(page);
  await hostPlays(host, DEMO_TRACK, 1);
  await micOn(page);
  await expect.poll(async () => (await pitchFrames(host, id)).length, { timeout: 20_000 }).toBeGreaterThan(2);

  const calls = await recorded(page);
  expect(calls.filter((call) => call.what === "new AudioWorkletNode").map((call) => call.detail)).toEqual([
    { numberOfInputs: 1, numberOfOutputs: 0 },
    { numberOfInputs: 1, numberOfOutputs: 1 },
  ]);
  expect(calls.filter((call) => SOUND_MAKERS.includes(call.what))).toEqual([]);
  expect(calls.filter((call) => GAINS.includes(call.what)).map((call) => call.what)).toEqual(["createGain"]);
  // The only way to the destination is the gain, and the gain was 0 when it was connected.
  expect(connections(calls)).toEqual([
    { from: "MediaStreamAudioSourceNode", to: "AudioWorkletNode", fromOutputs: 1, fromGain: null },
    { from: "MediaStreamAudioSourceNode", to: "AudioWorkletNode", fromOutputs: 1, fromGain: null },
    { from: "AudioWorkletNode", to: "GainNode", fromOutputs: 1, fromGain: null },
    { from: "GainNode", to: "AudioDestinationNode", fromOutputs: 1, fromGain: 0 },
  ]);
  // ... and it is still 0 now, with nothing scheduled on it; the context has one gain node in all.
  const gains = await page.evaluate(() => {
    const nodes = (window as unknown as { __audioNodes: AudioNode[] }).__audioNodes;
    return nodes.filter((node) => Object.prototype.toString.call(node) === "[object GainNode]").map((node) => (node as GainNode).gain.value);
  });
  expect(gains).toEqual([0]);
  expect(await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.pitch.counters.anchors)).toBe(1);
  expect(await page.locator("audio, video, embed, object, iframe").count()).toBe(0);
  await sendOnlyAndNothingInbound(page);
  await phoneContext.close();
});
