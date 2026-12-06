/**
 * The production bundle (`dist/`, served by `vite preview` under /m/): it loads, joins, the
 * microphone goes live against a tiny inline host, pitch frames flow (so the worklet bundle
 * loads from /m/assets/ too), the test hooks are inert, and the page talks to nothing but
 * its own origin.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * A minimal host written inline (the stand-in page of the dev tests is not part of the
 * build): joins as host, answers offers, remembers what it saw.
 */
async function inlineHost(page: Page): Promise<void> {
  await page.goto("/m/"); // any page of this origin will do; without a token the app stays idle
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const seen = { offers: [] as number[], micStates: [] as string[], ice: "new", pitch: [] as Array<{ startServerMs: number; hopMs: number; f0: number[]; rms: number[] }> };
        const send = (type: string, payload: unknown, to: string | null) => socket.send(JSON.stringify({ v: 1, type, to, payload }));
        const play = (status: string) =>
          send("playback.state", { trackId: status === "idle" ? null : "trk_demo00000001", status, positionSec: 0, atServerMs: Date.now(), rate: 1, lyricsRevision: 0 }, null);
        (window as unknown as { seen: typeof seen; play: typeof play }).seen = seen;
        (window as unknown as { play: typeof play }).play = play;
        const socket = new WebSocket(`ws://${window.location.host}/ws?role=host&name=InlineHost`);
        let pc: RTCPeerConnection | null = null;
        let ready = false;
        let pending: RTCIceCandidateInit[] = [];
        socket.onmessage = async (event) => {
          const envelope = JSON.parse(String(event.data));
          if (envelope.type === "hello") {
            play("idle"); // whatever an earlier test left "playing" on the hub
            resolve();
          }
          if (envelope.type === "mic.state") seen.micStates.push(envelope.payload.status);
          if (envelope.type === "pitch.frames") seen.pitch.push(envelope.payload);
          if (envelope.type === "rtc.offer") {
            seen.offers.push(envelope.payload.connId);
            const connId = envelope.payload.connId;
            const peer = new RTCPeerConnection();
            pc = peer;
            ready = false;
            peer.oniceconnectionstatechange = () => {
              seen.ice = peer.iceConnectionState;
            };
            peer.onicecandidate = (e) =>
              send(
                "rtc.ice",
                {
                  connId,
                  candidate: e.candidate
                    ? { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex, usernameFragment: e.candidate.usernameFragment }
                    : null,
                },
                envelope.from,
              );
            await peer.setRemoteDescription({ type: "offer", sdp: envelope.payload.sdp });
            ready = true;
            for (const candidate of pending) await peer.addIceCandidate(candidate).catch(() => {});
            pending = [];
            const answer = await peer.createAnswer();
            await peer.setLocalDescription(answer);
            send("rtc.answer", { connId, sdp: answer.sdp }, envelope.from);
          }
          if (envelope.type === "rtc.ice" && envelope.payload.candidate) {
            if (pc && ready) await pc.addIceCandidate(envelope.payload.candidate).catch(() => {});
            else pending.push(envelope.payload.candidate);
          }
        };
      }),
  );
}

test("the built app loads from /m/, joins, and its microphone goes live", async ({ page, context }) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  const sockets: string[] = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));

  const host = await context.newPage();
  await inlineHost(host);

  // Record every connection the page makes between audio nodes.
  await page.addInitScript(() => {
    const graph: string[] = ((window as unknown as { __graph: string[] }).__graph = []);
    const tag = (value: unknown) => Object.prototype.toString.call(value).slice(8, -1);
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      const target = args[0] as AudioNode;
      graph.push(`${tag(this)} -> ${tag(target)}${tag(target) === "AudioWorkletNode" ? ` (${target.numberOfOutputs} outputs)` : ""}`);
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
  });

  await page.goto("/?t=dev"); // the root forwards to /m/ in preview too
  await expect(page).toHaveURL(/\/m\/\?t=dev$/);
  await page.getByTestId("name-input").fill("Built");
  await page.getByTestId("join-button").click();
  await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "app");
  await expect(page.getByTestId("conn-status")).toHaveAttribute("data-state", "ready");

  await page.getByTestId("mic-enable").click();
  await expect(page.getByTestId("mic-disc")).toHaveAttribute("data-mic", "live", { timeout: 20_000 });
  const seen = await host.evaluate(() => (window as unknown as { seen: { offers: number[]; micStates: string[]; ice: string; pitch: unknown[] } }).seen);
  expect(seen.offers).toEqual([1]);
  expect(seen.micStates).toEqual(["connecting", "live"]);
  expect(["connected", "completed"]).toContain(seen.ice);

  // A song starts: the pitch worklet (its own file in the bundle) measures the fake microphone.
  expect(seen.pitch).toEqual([]);
  await host.evaluate(() => (window as unknown as { play(status: string): void }).play("playing"));
  await expect
    .poll(() => host.evaluate(() => (window as unknown as { seen: { pitch: Array<{ f0: number[] }> } }).seen.pitch.flatMap((message) => message.f0).filter((f0) => f0 > 0).length), { timeout: 20_000 })
    .toBeGreaterThanOrEqual(4);
  const pitch = await host.evaluate(() => (window as unknown as { seen: { pitch: Array<{ startServerMs: number; hopMs: number; f0: number[]; rms: number[] }> } }).seen.pitch);
  for (const message of pitch) {
    expect(message.hopMs).toBe(20);
    expect(message.f0.length).toBe(10);
    expect(message.rms.length).toBe(10);
    for (const f0 of message.f0) expect(f0 === 0 || Math.abs(f0 - 400) < 6).toBe(true); // the fake microphone beeps at 400 Hz
  }
  // (The browser does not report worklet module loads as page requests. The bundle refers to
  // the worklet by a path under its own /m/assets/, and that file is in the build.)
  const assets = readdirSync(path.join(import.meta.dirname, "..", "..", "dist", "assets"));
  const worklet = assets.find((name) => /^worklet-[\w-]+\.js$/.test(name));
  expect(worklet).toBeDefined();
  const main = assets.find((name) => /^index-[\w-]+\.js$/.test(name)) as string;
  expect(readFileSync(path.join(import.meta.dirname, "..", "..", "dist", "assets", main), "utf8")).toContain(`/m/assets/${worklet}`);
  await host.evaluate(() => (window as unknown as { play(status: string): void }).play("idle"));

  // The remote works from the bundle as well (REST through the same origin).
  await page.getByTestId("nav-songs").click();
  await expect(page.locator('[data-testid="track"][data-track="trk_demo00000001"]')).toBeVisible();

  // Fully local: every request and every socket went to this page's own origin.
  const origin = new URL(page.url()).origin;
  expect(requests.length).toBeGreaterThan(3);
  expect(requests.filter((url) => !url.startsWith(origin))).toEqual([]);
  expect(sockets.filter((url) => !url.startsWith(origin.replace("http", "ws")))).toEqual([]);
  expect(requests.some((url) => /\/m\/assets\/index-[\w-]+\.js$/.test(url))).toBe(true);
  // No audio output in the bundle either: no media element, and nothing in the page's audio
  // graph but the microphone going into a worklet node that has no outputs.
  expect(await page.locator("audio, video, iframe").count()).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __graph: string[] }).__graph)).toEqual(["MediaStreamAudioSourceNode -> AudioWorkletNode (0 outputs)"]);
});

test("the test hooks do nothing in a production build", async ({ page }) => {
  await page.goto("/m/?t=dev&debug=mic-denied,insecure,expired");
  await page.getByTestId("name-input").fill("Hooks");
  await page.getByTestId("join-button").click();
  // "expired" ignored: it joins. "insecure" ignored: the microphone is offered.
  await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "app");
  await expect(page.getByTestId("mic-blocked")).toHaveCount(0);
  // "mic-denied" ignored: the real (fake-device) microphone is captured.
  await page.getByTestId("mic-enable").click();
  await expect(page.getByTestId("mic-disc")).not.toHaveAttribute("data-mic", "off");
  await expect(page.getByTestId("mic-error")).toHaveCount(0);
  // And the debugging handle is not exposed.
  expect(await page.evaluate(() => "__karaoke" in window)).toBe(false);
});

test("a link without a token still explains itself in the built app", async ({ page }) => {
  await page.goto("/m/");
  await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "no-token");
});
