import { describe, expect, it } from "vitest";
import {
  addMic,
  applyMixerCommand,
  defaultMic,
  defaultMixer,
  micPath,
  muteAllMics,
  parseMixerPath,
  removeMic,
  restoreMixer,
} from "../../src/audio/mixerState";

const MIC_A = "cli_ab12cd34";
const MIC_B = "cli_zz99yy88";

describe("mixer defaults", () => {
  it("starts with the music and backing up and the original singer out", () => {
    const mixer = defaultMixer();
    expect(mixer.stems).toEqual({ instrumental: 1, lead: 0, backing: 1 });
    expect(mixer.micMonitor).toBe(true);
    expect(mixer.micMaster).toBeLessThan(0.8); // conservative monitor level
    expect(mixer.mics).toEqual({});
  });
});

describe("mixer.command paths", () => {
  it("parses every path of the contract", () => {
    expect(parseMixerPath("stems.instrumental")).toEqual({ kind: "stem", stem: "instrumental" });
    expect(parseMixerPath("stems.lead")).toEqual({ kind: "stem", stem: "lead" });
    expect(parseMixerPath("stems.backing")).toEqual({ kind: "stem", stem: "backing" });
    expect(parseMixerPath("master")).toEqual({ kind: "master" });
    expect(parseMixerPath("micMonitor")).toEqual({ kind: "micMonitor" });
    expect(parseMixerPath("micMaster")).toEqual({ kind: "micMaster" });
    expect(parseMixerPath(`mics.${MIC_A}.gain`)).toEqual({ kind: "mic", clientId: MIC_A, field: "gain" });
    expect(parseMixerPath(`mics.${MIC_A}.muted`)).toEqual({ kind: "mic", clientId: MIC_A, field: "muted" });
    expect(parseMixerPath(`mics.${MIC_A}.reverb`)).toEqual({ kind: "mic", clientId: MIC_A, field: "reverb" });
    expect(micPath(MIC_A, "gain")).toBe(`mics.${MIC_A}.gain`);
  });

  it("rejects paths the contract does not list", () => {
    for (const path of ["", "stems", "stems.drums", "mics", "mics.bob.gain", `mics.${MIC_A}.pan`, "__proto__", "master.gain", "mics.cli_AB12cd34.gain"]) {
      expect(parseMixerPath(path), path).toBeNull();
      const result = applyMixerCommand(defaultMixer(), path, 0.5);
      expect(result.changed, path).toBe(false);
      expect(result.rejected, path).toBe("unknown_path");
    }
  });
});

describe("applying commands", () => {
  it("changes only the addressed stem", () => {
    const before = defaultMixer();
    const { state, changed } = applyMixerCommand(before, "stems.lead", 0.4);
    expect(changed).toBe(true);
    expect(state.stems).toEqual({ instrumental: 1, lead: 0.4, backing: 1 });
    expect(state.master).toBe(before.master);
    expect(before.stems.lead).toBe(0); // the old state is not mutated
  });

  it("clamps gains to their range", () => {
    expect(applyMixerCommand(defaultMixer(), "stems.lead", 7).state.stems.lead).toBe(1);
    expect(applyMixerCommand(defaultMixer(), "stems.instrumental", -2).state.stems.instrumental).toBe(0);
    expect(applyMixerCommand(defaultMixer(), "master", 1.5).state.master).toBe(1);
    const withMic = addMic(defaultMixer(), MIC_A);
    expect(applyMixerCommand(withMic, `mics.${MIC_A}.gain`, 5).state.mics[MIC_A].gain).toBe(2);
    expect(applyMixerCommand(withMic, `mics.${MIC_A}.reverb`, 5).state.mics[MIC_A].reverb).toBe(1);
  });

  it("reports no change when the value is already there", () => {
    const state = defaultMixer();
    const result = applyMixerCommand(state, "stems.instrumental", 1);
    expect(result.changed).toBe(false);
    expect(result.state).toBe(state);
    expect(result.rejected).toBeUndefined();
  });

  it("rejects values of the wrong kind", () => {
    const state = addMic(defaultMixer(), MIC_A);
    expect(applyMixerCommand(state, "master", true).rejected).toBe("bad_value");
    expect(applyMixerCommand(state, "master", Number.NaN).rejected).toBe("bad_value");
    expect(applyMixerCommand(state, "micMonitor", 0.5).rejected).toBe("bad_value");
    expect(applyMixerCommand(state, `mics.${MIC_A}.muted`, 0.3).rejected).toBe("bad_value");
    expect(applyMixerCommand(state, `mics.${MIC_A}.gain`, false).rejected).toBe("bad_value");
  });

  it("switches the monitor with a boolean (or 0 / 1)", () => {
    const off = applyMixerCommand(defaultMixer(), "micMonitor", false);
    expect(off.changed).toBe(true);
    expect(off.state.micMonitor).toBe(false);
    expect(applyMixerCommand(off.state, "micMonitor", 1).state.micMonitor).toBe(true);
    expect(applyMixerCommand(off.state, "micMonitor", false).changed).toBe(false);
  });

  it("only touches microphones that have a channel", () => {
    const result = applyMixerCommand(defaultMixer(), `mics.${MIC_A}.gain`, 1.5);
    expect(result.changed).toBe(false);
    expect(result.rejected).toBe("unknown_mic");

    const state = addMic(addMic(defaultMixer(), MIC_A), MIC_B);
    const next = applyMixerCommand(state, `mics.${MIC_A}.gain`, 1.5).state;
    expect(next.mics[MIC_A]).toEqual({ ...defaultMic(), gain: 1.5 });
    expect(next.mics[MIC_B]).toEqual(defaultMic());
    expect(applyMixerCommand(next, `mics.${MIC_B}.muted`, true).state.mics[MIC_B].muted).toBe(true);
  });

  it("rounds to three decimals so tiny float noise is not a change", () => {
    const first = applyMixerCommand(defaultMixer(), "master", 0.123456).state;
    expect(first.master).toBe(0.123);
    expect(applyMixerCommand(first, "master", 0.1231).changed).toBe(false);
  });
});

describe("microphone channels", () => {
  it("adds a channel with defaults, or with what the phone had before", () => {
    const fresh = addMic(defaultMixer(), MIC_A);
    expect(fresh.mics[MIC_A]).toEqual({ gain: 1, muted: false, reverb: 0.2 });
    const remembered = addMic(defaultMixer(), MIC_A, { gain: 1.4, muted: true, reverb: 0.5 });
    expect(remembered.mics[MIC_A]).toEqual({ gain: 1.4, muted: true, reverb: 0.5 });
    expect(addMic(fresh, MIC_A, { gain: 2, muted: true, reverb: 1 })).toBe(fresh); // already there: untouched
  });

  it("removes a channel", () => {
    const state = addMic(addMic(defaultMixer(), MIC_A), MIC_B);
    const next = removeMic(state, MIC_A);
    expect(Object.keys(next.mics)).toEqual([MIC_B]);
    expect(removeMic(next, MIC_A)).toBe(next);
  });

  it("mutes every microphone at once for panic, and can undo it", () => {
    const state = addMic(addMic(defaultMixer(), MIC_A), MIC_B);
    const muted = muteAllMics(state);
    expect(muted.mics[MIC_A].muted && muted.mics[MIC_B].muted).toBe(true);
    expect(muted.mics[MIC_A].gain).toBe(1); // gains are kept for when they come back
    expect(muteAllMics(muted)).toBe(muted);
    expect(muteAllMics(muted, false).mics[MIC_B].muted).toBe(false);
  });
});

describe("restoring a replayed mixer", () => {
  it("takes the values and holds the microphone strips back until the phones return", () => {
    const { mixer, rememberedMics } = restoreMixer({
      stems: { instrumental: 0.8, lead: 0.3, backing: 0 },
      master: 0.7,
      micMonitor: false,
      micMaster: 0.45,
      mics: { [MIC_A]: { gain: 1.6, muted: true, reverb: 0.1 } },
    });
    expect(mixer.stems).toEqual({ instrumental: 0.8, lead: 0.3, backing: 0 });
    expect(mixer.master).toBe(0.7);
    expect(mixer.micMonitor).toBe(false);
    expect(mixer.micMaster).toBe(0.45);
    expect(mixer.mics).toEqual({});
    expect(rememberedMics[MIC_A]).toEqual({ gain: 1.6, muted: true, reverb: 0.1 });
  });

  it("survives garbage", () => {
    expect(restoreMixer(null).mixer).toEqual(defaultMixer());
    expect(restoreMixer("nope").mixer).toEqual(defaultMixer());
    const { mixer, rememberedMics } = restoreMixer({ stems: { lead: 9, backing: "loud" }, master: -4, mics: { "not-an-id": {}, [MIC_B]: null } });
    expect(mixer.stems).toEqual({ instrumental: 1, lead: 1, backing: 1 });
    expect(mixer.master).toBe(0);
    expect(Object.keys(rememberedMics)).toEqual([MIC_B]);
    expect(rememberedMics[MIC_B]).toEqual(defaultMic());
  });
});
