/**
 * Test hooks. In a development build, `?debug=<flag>[,<flag>…]` forces an error state so it
 * can be reached, looked at and screenshotted without the real conditions (a refused
 * permission, an iPhone, an expired link…). In a production build every flag is ignored.
 *
 * Wherever possible a flag changes an *input* (the user agent, the result of the capture
 * call, an incoming message) rather than the screen itself, so the real code path runs.
 */

export const DEBUG_FLAGS = {
  "no-token": "Join link without a token",
  insecure: "Page is not a secure context (plain HTTP on a LAN address)",
  "inapp-ios": "In-app browser on an iPhone that cannot capture",
  "inapp-android": "In-app browser on Android that cannot capture",
  "inapp-soft": "In-app browser that exposes the microphone API (warning only)",
  "ios-chrome": "Chrome on an iPhone (steer to Safari)",
  "ios-safari": "Pretend to be Safari on an iPhone (permission steps)",
  "android-chrome": "Pretend to be Chrome on Android (permission steps)",
  unsupported: "Browser without microphone support",
  "mic-denied": "Microphone permission refused",
  "mic-missing": "No microphone found",
  "mic-busy": "Microphone in use by another app",
  "mic-error": "Capture failed for an unknown reason",
  "mic-prompt": "Permission prompt left unanswered",
  "room-full": "All microphone slots are taken (simulated ROOM_FULL)",
  replaced: "Replaced by another tab (simulated CLIENT_REPLACED)",
  expired: "Join link no longer accepted (simulated UNAUTHORIZED)",
  unreachable: "The karaoke computer cannot be reached",
  "track-ended": "The system ends the capture shortly after it goes live",
  "track-muted": "The system mutes the capture shortly after it goes live",
  "level-stale": "The host stops reporting microphone levels",
  "no-wakelock": "Screen Wake Lock is not available",
  "host-muted": "The host has silenced this microphone",
  "score-only": "The audio connection can never be made (the host's answers are ignored)",
  "pitch-blocked": "Audio processing does not start without a tap",
  "pitch-stall": "The pitch worklet is not called until it is tied (silently) to the output",
  "no-pitch": "This browser cannot run the pitch worklet",
} as const;

export type DebugFlag = keyof typeof DEBUG_FLAGS;

const UA_PRESETS: Partial<Record<DebugFlag, string>> = {
  "inapp-ios":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22C152 Instagram 361.0.0.35.82 (iPhone15,2; iOS 18_2; en_US; en; scale=3.00; 1179x2556; 674117118)",
  "inapp-android":
    "Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A.250105.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/494.0.0.55.73;]",
  "inapp-soft":
    "Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A.250105.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36 Instagram 361.0.0.46.88 Android",
  "ios-chrome":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.154 Mobile/15E148 Safari/604.1",
  "ios-safari":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
  "android-chrome":
    "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
};

export interface DebugOptions {
  /** True only in a development build with at least the hooks available. */
  readonly enabled: boolean;
  readonly flags: ReadonlySet<DebugFlag>;
  has(flag: DebugFlag): boolean;
  /** A user-agent string to use instead of the real one, when a flag asks for it. */
  readonly userAgent: string | null;
}

export function parseDebug(search: string, isDev: boolean): DebugOptions {
  const flags = new Set<DebugFlag>();
  if (isDev) {
    const raw = new URLSearchParams(search).get("debug") ?? "";
    for (const part of raw.split(",")) {
      const flag = part.trim();
      if (flag in DEBUG_FLAGS) flags.add(flag as DebugFlag);
    }
  }
  let userAgent: string | null = null;
  for (const flag of flags) {
    const preset = UA_PRESETS[flag];
    if (preset) userAgent = preset;
  }
  return { enabled: isDev, flags, has: (flag) => flags.has(flag), userAgent };
}

/** The error a capture attempt should fail with under the current flags, if any. */
export function forcedCaptureError(debug: DebugOptions): string | null {
  if (debug.has("mic-denied")) return "NotAllowedError";
  if (debug.has("mic-missing")) return "NotFoundError";
  if (debug.has("mic-busy")) return "NotReadableError";
  if (debug.has("mic-error")) return "AbortError";
  return null;
}
