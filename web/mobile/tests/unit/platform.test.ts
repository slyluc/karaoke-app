import { describe, expect, it } from "vitest";
import { DEBUG_FLAGS, forcedCaptureError, parseDebug } from "../../src/lib/debug";
import { assessMicSupport, detectPlatform, permissionSteps, recommendedBrowser } from "../../src/lib/platform";

const UA = {
  iosSafari: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
  iosChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.154 Mobile/15E148 Safari/604.1",
  iosFirefox: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15",
  iosInstagram: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22C152 Instagram 361.0.0.35.82 (iPhone15,2; iOS 18_2; en_US; en; scale=3.00; 1179x2556; 674117118)",
  iosWebView: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  ipadAsMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
  androidChrome: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidFirefox: "Mozilla/5.0 (Android 15; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0",
  androidSamsung: "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36",
  androidFacebook: "Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A.250105.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/494.0.0.55.73;]",
  androidWebView: "Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A.250105.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36",
  desktopChrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  desktopEdge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0",
};

const CAN = { secure: true, hasGetUserMedia: true, hasPeerConnection: true };
const CANNOT = { secure: true, hasGetUserMedia: false, hasPeerConnection: true };

describe("detectPlatform", () => {
  it("recognises the two browsers the app is built for", () => {
    expect(detectPlatform(UA.iosSafari)).toEqual({ os: "ios", browser: "safari", inApp: null });
    expect(detectPlatform(UA.androidChrome)).toEqual({ os: "android", browser: "chrome", inApp: null });
  });

  it("recognises other real browsers", () => {
    expect(detectPlatform(UA.iosChrome)).toEqual({ os: "ios", browser: "chrome", inApp: null });
    expect(detectPlatform(UA.iosFirefox)).toEqual({ os: "ios", browser: "firefox", inApp: null });
    expect(detectPlatform(UA.androidFirefox)).toEqual({ os: "android", browser: "firefox", inApp: null });
    expect(detectPlatform(UA.androidSamsung)).toEqual({ os: "android", browser: "samsung", inApp: null });
    expect(detectPlatform(UA.desktopChrome)).toEqual({ os: "desktop", browser: "chrome", inApp: null });
    expect(detectPlatform(UA.desktopEdge)).toEqual({ os: "desktop", browser: "edge", inApp: null });
  });

  it("recognises in-app browsers, named or not", () => {
    expect(detectPlatform(UA.iosInstagram)).toEqual({ os: "ios", browser: "in-app", inApp: "Instagram" });
    expect(detectPlatform(UA.androidFacebook)).toEqual({ os: "android", browser: "in-app", inApp: "Facebook" });
    expect(detectPlatform(UA.iosWebView)).toEqual({ os: "ios", browser: "in-app", inApp: "" });
    expect(detectPlatform(UA.androidWebView)).toEqual({ os: "android", browser: "in-app", inApp: "" });
  });

  it("tells an iPad pretending to be a Mac from a real Mac by its touch screen", () => {
    expect(detectPlatform(UA.ipadAsMac, { maxTouchPoints: 5 }).os).toBe("ios");
    expect(detectPlatform(UA.ipadAsMac, { maxTouchPoints: 0 }).os).toBe("desktop");
  });
});

describe("assessMicSupport", () => {
  it("has no objection to Safari on iPhone and Chrome on Android", () => {
    expect(assessMicSupport(detectPlatform(UA.iosSafari), CAN)).toEqual({ blocker: null, advice: null });
    expect(assessMicSupport(detectPlatform(UA.androidChrome), CAN)).toEqual({ blocker: null, advice: null });
  });

  it("reports an insecure page before anything else", () => {
    const insecure = { secure: false, hasGetUserMedia: false, hasPeerConnection: true };
    expect(assessMicSupport(detectPlatform(UA.iosSafari), insecure).blocker).toEqual({ kind: "insecure" });
    expect(assessMicSupport(detectPlatform(UA.iosInstagram), insecure).blocker).toEqual({ kind: "insecure" });
  });

  it("blocks an in-app browser that cannot capture and names the app", () => {
    expect(assessMicSupport(detectPlatform(UA.iosInstagram), CANNOT).blocker).toEqual({ kind: "in-app", app: "Instagram" });
    expect(assessMicSupport(detectPlatform(UA.androidWebView), CANNOT).blocker).toEqual({ kind: "in-app", app: "" });
  });

  it("only warns when an in-app browser does expose the microphone", () => {
    expect(assessMicSupport(detectPlatform(UA.androidFacebook), CAN)).toEqual({ blocker: null, advice: "in-app-may-fail" });
  });

  it("steers other iPhone browsers to Safari without blocking them", () => {
    expect(assessMicSupport(detectPlatform(UA.iosChrome), CAN)).toEqual({ blocker: null, advice: "prefer-safari" });
  });

  it("blocks a browser with no capture or no WebRTC", () => {
    expect(assessMicSupport(detectPlatform(UA.desktopChrome), CANNOT).blocker).toEqual({ kind: "unsupported" });
    expect(assessMicSupport(detectPlatform(UA.androidChrome), { secure: true, hasGetUserMedia: true, hasPeerConnection: false }).blocker).toEqual({ kind: "unsupported" });
  });
});

describe("advice text", () => {
  it("recommends Safari on iPhone and Chrome on Android", () => {
    expect(recommendedBrowser("ios")).toBe("Safari");
    expect(recommendedBrowser("android")).toBe("Chrome");
  });

  it("has permission steps for every browser, ending with trying again", () => {
    for (const ua of Object.values(UA)) {
      const steps = permissionSteps(detectPlatform(ua));
      expect(steps.length).toBeGreaterThanOrEqual(3);
      expect(steps[steps.length - 1]).toMatch(/Try again/);
    }
    expect(permissionSteps(detectPlatform(UA.iosSafari)).join(" ")).toMatch(/Website Settings/);
    expect(permissionSteps(detectPlatform(UA.androidChrome)).join(" ")).toMatch(/Permissions/);
  });
});

describe("debug hooks", () => {
  it("are ignored entirely outside development builds", () => {
    const debug = parseDebug("?t=x&debug=mic-denied,insecure", false);
    expect(debug.enabled).toBe(false);
    expect(debug.flags.size).toBe(0);
    expect(debug.has("mic-denied")).toBe(false);
    expect(forcedCaptureError(debug)).toBeNull();
  });

  it("parse a comma-separated list and drop unknown names", () => {
    const debug = parseDebug("?t=x&debug=mic-denied, level-stale,nonsense", true);
    expect([...debug.flags].sort()).toEqual(["level-stale", "mic-denied"]);
    expect(forcedCaptureError(debug)).toBe("NotAllowedError");
  });

  it("map each capture flag to the browser error it stands for", () => {
    expect(forcedCaptureError(parseDebug("?debug=mic-missing", true))).toBe("NotFoundError");
    expect(forcedCaptureError(parseDebug("?debug=mic-busy", true))).toBe("NotReadableError");
    expect(forcedCaptureError(parseDebug("?debug=mic-error", true))).toBe("AbortError");
    expect(forcedCaptureError(parseDebug("?debug=level-stale", true))).toBeNull();
  });

  it("swap in a user agent that really is detected as the case it names", () => {
    const inappIos = parseDebug("?debug=inapp-ios", true);
    expect(detectPlatform(inappIos.userAgent ?? "")).toEqual({ os: "ios", browser: "in-app", inApp: "Instagram" });
    expect(detectPlatform(parseDebug("?debug=inapp-android", true).userAgent ?? "")).toMatchObject({ os: "android", browser: "in-app" });
    expect(detectPlatform(parseDebug("?debug=inapp-soft", true).userAgent ?? "")).toMatchObject({ os: "android", browser: "in-app" });
    expect(detectPlatform(parseDebug("?debug=ios-chrome", true).userAgent ?? "")).toEqual({ os: "ios", browser: "chrome", inApp: null });
    expect(detectPlatform(parseDebug("?debug=ios-safari", true).userAgent ?? "")).toEqual({ os: "ios", browser: "safari", inApp: null });
    expect(detectPlatform(parseDebug("?debug=android-chrome", true).userAgent ?? "")).toEqual({ os: "android", browser: "chrome", inApp: null });
    expect(parseDebug("?debug=mic-denied", true).userAgent).toBeNull();
  });

  it("describe every flag", () => {
    for (const [flag, description] of Object.entries(DEBUG_FLAGS)) {
      expect(flag).toMatch(/^[a-z-]+$/);
      expect(description.length).toBeGreaterThan(10);
    }
  });
});
