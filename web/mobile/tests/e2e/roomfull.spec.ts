/** D2 — the fifth microphone: ROOM_FULL from the real hub, not from a test hook. */
import { expect, test } from "@playwright/test";
import { RawPhone, clientId, expectMic, expectNoHorizontalScroll, hostReceived, openHost, openPhone, recorded, tab, type Karaoke } from "./helpers";

test("a fifth microphone is told every slot is taken, keeps its remote, and gets in when a slot frees up", async ({ browser, context }) => {
  const host = await openHost(context);
  const fillers = await Promise.all(["One", "Two", "Three", "Four"].map((name) => RawPhone.join(name)));
  try {
    for (const filler of fillers) filler.claimMic();

    const { context: phoneContext, page } = await openPhone(browser, "Fifth");
    await expect(page.getByTestId("singers")).toContainText("4 of 4 microphones in use");

    await page.getByTestId("mic-enable").click();
    await expectMic(page, "room-full");
    await expect(page.getByTestId("mic-headline")).toHaveText("FULL");
    const card = page.getByTestId("mic-room-full");
    await expect(card).toContainText("All microphones are taken");
    await expect(card).toContainText("4 microphones at a time");
    await expect(card).toContainText("remote control and the song list still work");
    await expectNoHorizontalScroll(page);

    // The hub really refused it: the error came from the server, nothing reached the host,
    // and the room still shows this phone without a microphone.
    const id = await clientId(page);
    const fromHub = fillers[0].messages.filter((message) => message.type === "room.state").at(-1)?.payload as { phones: Array<{ clientId: string; mic: string }> };
    expect(fromHub.phones.find((phone) => phone.clientId === id)?.mic).toBe("off");
    expect(await hostReceived(host, "rtc.offer", id)).toEqual([]);
    await expect(page.getByTestId("singer").filter({ hasText: "Fifth" })).toHaveAttribute("data-mic", "off");

    // The capture was let go again (no microphone indicator left on for nothing).
    expect(await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.mic.captureTrack)).toBeNull();
    expect((await recorded(page)).filter((call) => call.what === "getUserMedia")).toHaveLength(1);

    // The remote still works.
    await tab(page, "remote");
    await page.getByTestId("panic").click();
    await expect.poll(async () => (await hostReceived(host, "mic.panic", id)).length).toBe(1);
    await expect(page.getByTestId("toast")).toContainText("All microphones silenced");

    // Someone turns theirs off: trying again gets in.
    await fillers[0].close();
    await tab(page, "mic");
    await expect(page.getByTestId("singers")).toContainText("3 of 4 microphones in use");
    await page.getByTestId("mic-retry").click();
    await expectMic(page, "live");
    expect((await hostReceived<{ connId: number }>(host, "rtc.offer", id)).length).toBe(1);
    await phoneContext.close();
  } finally {
    await Promise.all(fillers.map((filler) => filler.close()));
  }
});
