/**
 * The feedback guard. Phones near loudspeakers howl, and the phone's own echo cancellation
 * cannot help because the phone is not the device playing the sound. So the host listens
 * to the microphone mix, and when it hears a howl (see audio/howl.ts) it drops a notch
 * filter on that frequency or, when that is not enough, turns the voices down
 * (see audio/guardPolicy.ts). Every action is shown on screen.
 *
 * The other layers of protection are static and live in the audio graph: a high-pass and a
 * noise gate per microphone, a limiter on the microphone bus, and a conservative default
 * voice volume.
 */
import { fromDb, formatHz } from "../lib/format";
import { GuardPolicy } from "../audio/guardPolicy";
import { HowlDetector } from "../audio/howl";
import { fftSizeFor } from "../audio/levels";
import type { Core } from "./core";
import type { GuardView } from "./state";

const POLL_MS = 50;

export class GuardFeature {
  /** Tests switch this off when they deliberately send a steady tone through a microphone. */
  enabled = true;

  private readonly policy = new GuardPolicy();
  private detector: HowlDetector | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private wasActive = false;

  constructor(private readonly core: Core) {}

  start(): void {
    this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Remove every filter and undo the turn-down (the room changed, or it was a false alarm). */
  reset(): void {
    this.policy.reset();
    this.detector?.reset();
    this.applyAll();
    this.core.dismissNotice("feedback");
  }

  private poll(): void {
    const { micBus, engine, store } = this.core;
    const state = store.get();
    // Feedback needs a loop: at least one microphone, and the voices in the speakers.
    const active = this.enabled && engine.running && state.mixer.micMonitor && Object.keys(state.mics).length > 0;
    if (!active) {
      if (this.wasActive) this.detector?.reset();
      this.wasActive = false;
      // With every microphone gone the filters describe a situation that no longer exists.
      if (Object.keys(state.mics).length === 0 && (this.policy.howls > 0 || this.policy.duckDb < 0)) this.reset();
      return;
    }
    this.wasActive = true;

    const now = performance.now();
    if (!this.detector || this.detector.sampleRate !== micBus.sampleRate) {
      this.detector = new HowlDetector(micBus.sampleRate, fftSizeFor(micBus.sampleRate));
    }
    const event = this.detector.push(micBus.guardSamples(), now);
    if (event) {
      const action = this.policy.onHowl(event.freqHz, now);
      if (action.kind === "notch") {
        micBus.setNotch(action.index, action.freqHz);
        this.core.notify("warn", `Feedback whistle caught and filtered out (around ${formatHz(action.freqHz)}). Keep phones away from the speakers.`, {
          key: "feedback",
          ttlMs: 8000,
        });
      } else if (action.kind === "duck") {
        if (action.replacedIndex !== undefined && action.freqHz !== undefined) micBus.setNotch(action.replacedIndex, action.freqHz);
        micBus.setDuck(fromDb(action.duckDb));
        this.core.notify("warn", "The feedback whistle keeps coming back, so the voices were turned down. Move the phones away from the speakers.", {
          key: "feedback",
          sticky: true,
          actionLabel: "Undo",
          action: () => this.reset(),
        });
      }
      this.publishView(event.freqHz);
      return;
    }

    const release = this.policy.tick(now);
    if (release && release.kind === "release") {
      micBus.setDuck(fromDb(release.duckDb));
      this.publishView(store.get().guard.lastHowlHz);
      if (release.duckDb === 0) this.core.dismissNotice("feedback");
    }
  }

  private applyAll(): void {
    const { micBus } = this.core;
    this.policy.slots.forEach((freq, index) => micBus.setNotch(index, freq));
    micBus.setDuck(fromDb(this.policy.duckDb));
    this.publishView(null);
  }

  private publishView(lastHowlHz: number | null): void {
    const view: GuardView = {
      notches: this.policy.slots.filter((freq): freq is number => freq !== null).map((freq) => Math.round(freq)),
      duckDb: this.policy.duckDb,
      howls: this.policy.howls,
      lastHowlHz: lastHowlHz === null ? null : Math.round(lastHowlHz),
    };
    this.core.store.set({ guard: view });
  }
}
