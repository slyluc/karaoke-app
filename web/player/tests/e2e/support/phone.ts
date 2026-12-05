import type { BrowserContext, Page } from "@playwright/test";
import { expect } from "./fixtures";
// Loads the `Window.__phone` type of the stand-in page.
import type {} from "../../phone-standin/main";

/** Open the phone stand-in page in the same browser and wait until it has joined the hub. */
export async function openPhone(context: BrowserContext, name: string, options: { mic?: boolean } = {}): Promise<Page> {
  const phone = await context.newPage();
  const mic = options.mic === false ? "&mic=0" : "";
  await phone.goto(`/tests/phone-standin/index.html?name=${encodeURIComponent(name)}${mic}`);
  await expect.poll(() => phone.evaluate(() => window.__phone?.clientId ?? null)).not.toBeNull();
  return phone;
}

export function phoneId(phone: Page): Promise<string> {
  return phone.evaluate(() => window.__phone!.clientId!);
}

/** Wait until the phone's peer connection and the host's side of it are both connected. */
export async function waitForMicConnected(host: Page, phone: Page): Promise<string> {
  const id = await phoneId(phone);
  await expect.poll(() => phone.evaluate(() => window.__phone!.pcState), { timeout: 20_000 }).toBe("connected");
  await expect
    .poll(() => host.evaluate((clientId) => window.__karaoke!.controller.mics.debug()[clientId]?.connection ?? "none", id), { timeout: 20_000 })
    .toBe("connected");
  await expect.poll(() => host.evaluate((clientId) => window.__karaoke!.controller.micBus.has(clientId), id)).toBe(true);
  return id;
}

/** Largest value of `read()` on the host page during `ms` milliseconds. */
export function hostPeak(host: Page, what: "mic" | "monitor" | "bus" | "master", ms: number, clientId = ""): Promise<number> {
  return host.evaluate(
    async ({ what, ms, clientId }) => {
      const { micBus, engine } = window.__karaoke!.controller;
      let max = 0;
      const end = performance.now() + ms;
      while (performance.now() < end) {
        const level =
          what === "mic"
            ? micBus.micLevel(clientId).rms
            : what === "monitor"
              ? micBus.monitorLevel().rms
              : what === "bus"
                ? micBus.busLevel().rms
                : engine.debug().master.level.rms;
        if (level > max) max = level;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return max;
    },
    { what, ms, clientId },
  );
}
