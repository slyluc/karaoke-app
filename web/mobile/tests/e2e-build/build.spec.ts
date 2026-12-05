/**
 * The production bundle (`dist/`, served by `vite preview` under /m/): it loads, joins, the
 * microphone goes live against a tiny inline host, the test hooks are inert, and the page
 * talks to nothing but its own origin.
 */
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
        const seen = { offers: [] as number[], micStates: [] as string[], ice: "new" };
        (window as unknown as { seen: typeof seen }).seen = seen;
        const socket = new WebSocket(`ws://${window.location.host}/ws?role=host&name=InlineHost`);
        const send = (type: string, payload: unknown, to: string) => socket.send(JSON.stringify({ v: 1, type, to, payload }));
        let pc: RTCPeerConnection | null = null;
        let ready = false;
        let pending: RTCIceCandidateInit[] = [];
        socket.onmessage = async (event) => {
          const envelope = JSON.parse(String(event.data));
          if (envelope.type === "hello") resolve();
          if (envelope.type === "mic.state") seen.micStates.push(envelope.payload.status);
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

  await page.goto("/?t=dev"); // the root forwards to /m/ in preview too
  await expect(page).toHaveURL(/\/m\/\?t=dev$/);
  await page.getByTestId("name-input").fill("Built");
  await page.getByTestId("join-button").click();
  await expect(page.getByTestId("screen")).toHaveAttribute("data-screen", "app");
  await expect(page.getByTestId("conn-status")).toHaveAttribute("data-state", "ready");

  await page.getByTestId("mic-enable").click();
  await expect(page.getByTestId("mic-disc")).toHaveAttribute("data-mic", "live", { timeout: 20_000 });
  const seen = await host.evaluate(() => (window as unknown as { seen: { offers: number[]; micStates: string[]; ice: string } }).seen);
  expect(seen.offers).toEqual([1]);
  expect(seen.micStates).toEqual(["connecting", "live"]);
  expect(["connected", "completed"]).toContain(seen.ice);

  // The remote works from the bundle as well (REST through the same origin).
  await page.getByTestId("nav-songs").click();
  await expect(page.locator('[data-testid="track"][data-track="trk_demo00000001"]')).toBeVisible();

  // Fully local: every request and every socket went to this page's own origin.
  const origin = new URL(page.url()).origin;
  expect(requests.length).toBeGreaterThan(3);
  expect(requests.filter((url) => !url.startsWith(origin))).toEqual([]);
  expect(sockets.filter((url) => !url.startsWith(origin.replace("http", "ws")))).toEqual([]);
  expect(requests.some((url) => /\/m\/assets\/index-[\w-]+\.js$/.test(url))).toBe(true);
  // No audio output in the bundle either.
  expect(await page.locator("audio, video, iframe").count()).toBe(0);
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
