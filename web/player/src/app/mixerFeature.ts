/**
 * The mixer: one `MixerState`, changed only through `set(path, value)` whether the change
 * comes from a slider on this screen or from a phone's `mixer.command`, then applied to the
 * audio engine and published as `mixer.state`.
 */
import type { MixerState } from "@contracts";
import { applyMixerCommand, defaultMixer, muteAllMics, STEM_NAMES } from "../audio/mixerState";
import type { Core } from "./core";

/** While a slider is dragged, state goes out at most this often (plus one final message). */
const PUBLISH_GAP_MS = 50;

export class MixerFeature {
  private lastPublish = 0;
  private publishTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly core: Core) {}

  start(): void {
    this.apply(null, this.state);
  }

  dispose(): void {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
  }

  get state(): MixerState {
    return this.core.store.get().mixer;
  }

  /**
   * Change one value by its contract path ("stems.lead", "master", "micMonitor", ...).
   * Returns true when the state changed.
   */
  set(path: string, value: number | boolean): boolean {
    const result = applyMixerCommand(this.state, path, value);
    if (!result.changed) return false;
    this.commit(result.state);
    return true;
  }

  /** Replace the whole state (restoring after a reload, adding or removing a microphone). */
  commit(next: MixerState): void {
    const previous = this.state;
    if (next === previous) return;
    this.core.store.set({ mixer: next });
    this.apply(previous, next);
    this.publishSoon();
  }

  /** Panic: mute every microphone at once and tell everyone straight away. Returns how many were muted. */
  panic(): number {
    const count = Object.keys(this.state.mics).length;
    this.commit(muteAllMics(this.state, true));
    // Even when nothing changed the phones get the state: whoever pressed panic wants to see it.
    this.publish();
    return count;
  }

  unmuteAll(): void {
    this.commit(muteAllMics(this.state, false));
    this.publish();
  }

  /** Back to the default mix. Microphone strips stay, with their own settings untouched. */
  resetToDefaults(): void {
    this.commit({ ...defaultMixer(), mics: this.state.mics });
  }

  /** Send `mixer.state` now. */
  publish(): void {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
    this.lastPublish = Date.now();
    this.core.hub.send("mixer.state", this.state);
  }

  private publishSoon(): void {
    if (this.publishTimer) return;
    const wait = PUBLISH_GAP_MS - (Date.now() - this.lastPublish);
    if (wait <= 0) this.publish();
    else this.publishTimer = setTimeout(() => this.publish(), wait);
  }

  /** Push the difference between two states into the audio engine. */
  private apply(previous: MixerState | null, next: MixerState): void {
    const { engine, micBus } = this.core;
    for (const name of STEM_NAMES) {
      if (!previous || previous.stems[name] !== next.stems[name]) engine.setStemGain(name, next.stems[name]);
    }
    if (!previous || previous.master !== next.master) engine.setMasterGain(next.master);
    if (!previous || previous.micMaster !== next.micMaster) micBus.setMicMaster(next.micMaster);
    if (!previous || previous.micMonitor !== next.micMonitor) micBus.setMonitor(next.micMonitor);
    for (const [clientId, channel] of Object.entries(next.mics)) {
      if (!previous || previous.mics[clientId] !== channel) micBus.setMicParams(clientId, channel);
    }
  }
}
