import { describe, expect, it } from "vitest";
import { classifyCaptureError } from "../../src/mic/captureErrors";
import { CAPTURE_CONSTRAINTS, processingStillOn, readReported, toWireConstraints } from "../../src/mic/constraints";

describe("capture constraints", () => {
  it("asks for plain values, never exact", () => {
    expect(CAPTURE_CONSTRAINTS).toEqual({ echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 });
    expect(JSON.stringify(CAPTURE_CONSTRAINTS)).not.toContain("exact");
  });

  it("reads back what the browser reports (Chrome)", () => {
    const reported = readReported({ echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, sampleRate: 48000, deviceId: "x" });
    expect(reported).toEqual({ echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, sampleRate: 48000 });
    expect(toWireConstraints(reported)).toEqual({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
    expect(processingStillOn(reported)).toEqual([]);
  });

  it("reports the real values when the phone refused to switch something off", () => {
    const reported = readReported({ echoCancellation: false, noiseSuppression: true, autoGainControl: true });
    expect(toWireConstraints(reported)).toEqual({ echoCancellation: false, noiseSuppression: true, autoGainControl: true });
    expect(processingStillOn(reported)).toEqual(["noise suppression", "automatic volume"]);
  });

  it("sends null for a setting the browser did not report, instead of guessing (Safari)", () => {
    const off = readReported({ echoCancellation: false, sampleRate: 48000 });
    expect(off.noiseSuppression).toBeNull();
    expect(off.autoGainControl).toBeNull();
    expect(toWireConstraints(off)).toEqual({ echoCancellation: false, noiseSuppression: null, autoGainControl: null });
    const on = readReported({ echoCancellation: true });
    expect(toWireConstraints(on)).toEqual({ echoCancellation: true, noiseSuppression: null, autoGainControl: null });
    expect(processingStillOn(on)).toEqual(["echo cancellation"]);
  });

  it("sends three nulls when nothing is reported at all", () => {
    expect(toWireConstraints(readReported(null))).toEqual({ echoCancellation: null, noiseSuppression: null, autoGainControl: null });
    expect(toWireConstraints(readReported({}))).toEqual({ echoCancellation: null, noiseSuppression: null, autoGainControl: null });
    // Something that is not a boolean is not a report either.
    expect(toWireConstraints(readReported({ echoCancellation: "yes" } as unknown as MediaTrackSettings))).toEqual({
      echoCancellation: null,
      noiseSuppression: null,
      autoGainControl: null,
    });
  });
});

describe("classifyCaptureError", () => {
  const secure = { secure: true };
  it("maps browser error names to something a singer can act on", () => {
    expect(classifyCaptureError({ name: "NotAllowedError" }, secure)).toBe("denied");
    expect(classifyCaptureError({ name: "PermissionDeniedError" }, secure)).toBe("denied");
    expect(classifyCaptureError({ name: "NotFoundError" }, secure)).toBe("missing");
    expect(classifyCaptureError({ name: "OverconstrainedError" }, secure)).toBe("missing");
    expect(classifyCaptureError({ name: "NotReadableError" }, secure)).toBe("busy");
    expect(classifyCaptureError({ name: "TypeError" }, secure)).toBe("unsupported");
    expect(classifyCaptureError({ name: "AbortError" }, secure)).toBe("failed");
    expect(classifyCaptureError("boom", secure)).toBe("failed");
    expect(classifyCaptureError(null, secure)).toBe("failed");
  });

  it("blames the insecure page rather than the person when the context is not secure", () => {
    expect(classifyCaptureError({ name: "NotAllowedError" }, { secure: false })).toBe("insecure");
    expect(classifyCaptureError({ name: "TypeError" }, { secure: false })).toBe("insecure");
  });
});
