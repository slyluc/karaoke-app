/**
 * What kind of phone and browser this is, and whether it can be a microphone at all.
 * Pure functions over the user-agent string so every case can be unit tested.
 */

export type Os = "ios" | "android" | "desktop";
export type Browser = "safari" | "chrome" | "firefox" | "edge" | "samsung" | "in-app" | "other";

export interface Platform {
  os: Os;
  browser: Browser;
  /** Name of the app whose built-in browser this is ("Instagram"), "" when unknown, null when not in-app. */
  inApp: string | null;
}

const IN_APP_MARKERS: Array<[RegExp, string]> = [
  [/FBAN|FBAV|FB_IAB|FBIOS/i, "Facebook"],
  [/Messenger/i, "Messenger"],
  [/Instagram/i, "Instagram"],
  [/musical_ly|TikTok|BytedanceWebview|trill_/i, "TikTok"],
  [/Snapchat/i, "Snapchat"],
  [/MicroMessenger/i, "WeChat"],
  [/\bLine\//i, "LINE"],
  [/Twitter/i, "X"],
  [/LinkedInApp/i, "LinkedIn"],
  [/Pinterest/i, "Pinterest"],
  [/\bGSA\//, "the Google app"],
];

export interface PlatformHints {
  /** `navigator.maxTouchPoints`: tells an iPad (which claims to be a Mac) from a real Mac. */
  maxTouchPoints?: number;
}

export function detectPlatform(userAgent: string, hints: PlatformHints = {}): Platform {
  const ua = userAgent || "";
  const isIos = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (hints.maxTouchPoints ?? 0) > 1);
  const isAndroid = !isIos && /Android/.test(ua);
  const os: Os = isIos ? "ios" : isAndroid ? "android" : "desktop";

  const named = IN_APP_MARKERS.find(([pattern]) => pattern.test(ua));
  if (named && os !== "desktop") return { os, browser: "in-app", inApp: named[1] };

  if (os === "ios") {
    if (/CriOS/.test(ua)) return { os, browser: "chrome", inApp: null };
    if (/FxiOS/.test(ua)) return { os, browser: "firefox", inApp: null };
    if (/EdgiOS/.test(ua)) return { os, browser: "edge", inApp: null };
    if (/OPiOS|OPT\/|DuckDuckGo|Brave/.test(ua)) return { os, browser: "other", inApp: null };
    // Real Safari says "Version/x Safari/y". A web view embedded in some app leaves "Safari/" out.
    if (/Safari\//.test(ua)) return { os, browser: "safari", inApp: null };
    return { os, browser: "in-app", inApp: "" };
  }

  if (os === "android") {
    if (/;\s*wv\)/.test(ua)) return { os, browser: "in-app", inApp: "" };
    if (/SamsungBrowser/.test(ua)) return { os, browser: "samsung", inApp: null };
    if (/Firefox\//.test(ua)) return { os, browser: "firefox", inApp: null };
    if (/EdgA\//.test(ua)) return { os, browser: "edge", inApp: null };
    if (/OPR\//.test(ua)) return { os, browser: "other", inApp: null };
    if (/Chrome\//.test(ua)) return { os, browser: "chrome", inApp: null };
    return { os, browser: "other", inApp: null };
  }

  if (/Edg\//.test(ua)) return { os, browser: "edge", inApp: null };
  if (/Firefox\//.test(ua)) return { os, browser: "firefox", inApp: null };
  if (/Chrome\//.test(ua)) return { os, browser: "chrome", inApp: null };
  if (/Safari\//.test(ua)) return { os, browser: "safari", inApp: null };
  return { os, browser: "other", inApp: null };
}

/** The browser to send people to on this kind of phone. */
export function recommendedBrowser(os: Os): string {
  if (os === "ios") return "Safari";
  if (os === "android") return "Chrome";
  return "Chrome, Edge, Firefox or Safari";
}

export interface CaptureEnv {
  /** `window.isSecureContext` */
  secure: boolean;
  /** `navigator.mediaDevices?.getUserMedia` exists */
  hasGetUserMedia: boolean;
  /** `RTCPeerConnection` exists */
  hasPeerConnection: boolean;
}

/** Why the microphone cannot be offered at all on this page, before anyone taps anything. */
export type MicBlocker =
  | { kind: "insecure" }
  | { kind: "in-app"; app: string }
  | { kind: "unsupported" };

export interface MicSupport {
  blocker: MicBlocker | null;
  /** Soft warning: capture may work, but this is not the browser we recommend here. */
  advice: "in-app-may-fail" | "prefer-safari" | null;
}

export function assessMicSupport(platform: Platform, env: CaptureEnv): MicSupport {
  // An insecure page has no `navigator.mediaDevices` at all, so check this first:
  // otherwise it would be misreported as an unsupported browser.
  if (!env.secure) return { blocker: { kind: "insecure" }, advice: null };
  const canCapture = env.hasGetUserMedia && env.hasPeerConnection;
  if (platform.inApp !== null) {
    if (!canCapture) return { blocker: { kind: "in-app", app: platform.inApp }, advice: null };
    return { blocker: null, advice: "in-app-may-fail" };
  }
  if (!canCapture) return { blocker: { kind: "unsupported" }, advice: null };
  if (platform.os === "ios" && platform.browser !== "safari") return { blocker: null, advice: "prefer-safari" };
  return { blocker: null, advice: null };
}

/** Steps to give microphone permission back after it was refused, for this browser. */
export function permissionSteps(platform: Platform): string[] {
  if (platform.os === "ios") {
    if (platform.browser === "safari") {
      return [
        "Tap the button at the left of the address bar (it looks like “AA” or a small page icon).",
        "Tap “Website Settings”.",
        "Set Microphone to “Allow”.",
        "Come back here and tap “Try again”.",
      ];
    }
    return [
      "Open the iPhone’s Settings app.",
      "Scroll to the name of this browser and open it.",
      "Turn on Microphone.",
      "Come back here and tap “Try again” — or open this page in Safari.",
    ];
  }
  if (platform.os === "android") {
    if (platform.browser === "firefox") {
      return [
        "Tap the padlock at the left of the address bar.",
        "Tap “Microphone” and choose “Allowed”.",
        "Come back here and tap “Try again”.",
      ];
    }
    if (platform.browser === "samsung") {
      return [
        "Tap the padlock at the left of the address bar.",
        "Tap “Permissions”, then allow Microphone.",
        "Come back here and tap “Try again”.",
      ];
    }
    return [
      "Tap the icon at the left of the address bar (a padlock or two small sliders).",
      "Tap “Permissions”.",
      "Turn on Microphone.",
      "Come back here and tap “Try again”.",
    ];
  }
  return [
    "Click the icon at the left of the address bar.",
    "Find Microphone and choose “Allow”.",
    "Come back here and click “Try again”.",
  ];
}
