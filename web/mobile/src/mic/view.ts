/**
 * What the singer should see for a given machine state. Pure, so the wording decisions
 * are testable and the components stay dumb.
 */
import type { CaptureErrorKind } from "./captureErrors";
import { effectiveMuted, inScoreOnly, type MicMachineState } from "./machine";

export type MicViewKind =
  | "off"
  /** Waiting for the phone's permission prompt. */
  | "requesting"
  | "connecting"
  /** The microphone is ready but the karaoke screen is not open. */
  | "waiting-host"
  /** The microphone is ready but the connection to the karaoke computer is down. */
  | "offline"
  /** It worked a moment ago; getting it back. */
  | "reconnecting"
  | "live"
  | "muted"
  /** No audio connection: the room cannot hear this phone, but its singing is still scored. */
  | "score-only"
  /** Score-only, and muted on top: nothing is heard and nothing is scored. */
  | "score-only-muted"
  /** The phone itself paused the capture (a call, another app). */
  | "interrupted"
  /** The capture ended; a tap is needed to start it again. */
  | "needs-resume"
  /** Every microphone slot is taken. */
  | "room-full"
  | "error";

export interface MicView {
  kind: MicViewKind;
  error: CaptureErrorKind | null;
  /** The microphone is on (or coming on), so the on/off, mute and hold-to-talk controls apply. */
  active: boolean;
  /** The host is receiving this phone's audio right now. */
  onAir: boolean;
}

export function micView(s: MicMachineState): MicView {
  const make = (kind: MicViewKind, error: CaptureErrorKind | null = null): MicView => ({
    kind,
    error,
    active: s.wanted,
    onAir: kind === "live",
  });

  if (s.blocked === "room_full") return make("room-full");
  if (s.capture.kind === "error") return make("error", s.capture.error);
  if (!s.wanted) return make("off");
  if (s.capture.kind === "requesting") return make("requesting");
  if (s.capture.kind === "lost") return make("needs-resume");
  if (s.capture.kind !== "ready") return make("off");

  if (s.phase === "connected") {
    if (s.capture.systemMuted) return make("interrupted");
    return make(effectiveMuted(s) ? "muted" : "live");
  }
  if (!s.hubOpen) return make("offline");
  if (!s.hostConnected) return make("waiting-host");
  if (inScoreOnly(s)) {
    if (s.capture.systemMuted) return make("interrupted");
    return make(effectiveMuted(s) ? "score-only-muted" : "score-only");
  }
  return make(s.everConnected ? "reconnecting" : "connecting");
}

/** The one or two words shown huge in the middle of the microphone button. */
export function micHeadline(kind: MicViewKind, holdToTalk: boolean): string {
  switch (kind) {
    case "off":
      return "OFF";
    case "requesting":
      return "ALLOW";
    case "connecting":
    case "reconnecting":
    case "waiting-host":
    case "offline":
      return "WAIT";
    case "live":
      return "LIVE";
    case "muted":
    case "score-only-muted":
      return holdToTalk ? "HOLD" : "MUTED";
    case "score-only":
      return "SCORES";
    case "interrupted":
    case "needs-resume":
      return "PAUSED";
    case "room-full":
      return "FULL";
    case "error":
      return "OFF";
  }
}

/** One short line under the headline: what is going on, in plain words. */
export function micCaption(kind: MicViewKind, holdToTalk: boolean): string {
  switch (kind) {
    case "off":
      return "Your microphone is off";
    case "requesting":
      return "Allow the microphone when your phone asks";
    case "connecting":
      return "Connecting to the karaoke screen…";
    case "reconnecting":
      return "Lost the karaoke screen — reconnecting…";
    case "waiting-host":
      return "Waiting for the karaoke screen to open";
    case "offline":
      return "Reconnecting to the karaoke computer…";
    case "live":
      return holdToTalk ? "You are on — let go to mute" : "Sing! The room can hear you";
    case "muted":
      return holdToTalk ? "Hold the button below to sing" : "Nobody can hear you";
    case "score-only":
      return holdToTalk ? "Scoring you — the room cannot hear this phone" : "The room cannot hear this phone, but you still score";
    case "score-only-muted":
      return holdToTalk ? "Hold the button below to sing for points" : "Muted — nothing is heard or scored";
    case "interrupted":
      return "Your phone paused the microphone";
    case "needs-resume":
      return "Your phone stopped the microphone";
    case "room-full":
      return "All microphones are taken";
    case "error":
      return "The microphone could not start";
  }
}

export interface ErrorCopy {
  title: string;
  body: string;
  /** Show the per-browser steps for giving permission back. */
  showPermissionSteps: boolean;
  /** Offer a "Try again" button. */
  canRetry: boolean;
}

export function captureErrorCopy(error: CaptureErrorKind): ErrorCopy {
  switch (error) {
    case "denied":
      return {
        title: "The microphone is blocked",
        body: "This page was not allowed to use the microphone. You can switch it back on:",
        showPermissionSteps: true,
        canRetry: true,
      };
    case "missing":
      return {
        title: "No microphone found",
        body: "This device does not seem to have a microphone, or it is switched off. If you use a headset, plug it in and try again.",
        showPermissionSteps: false,
        canRetry: true,
      };
    case "busy":
      return {
        title: "The microphone is busy",
        body: "Something else is using it — a phone call, a voice message or another app. Close that and try again.",
        showPermissionSteps: false,
        canRetry: true,
      };
    case "unsupported":
      return {
        title: "This browser cannot use the microphone",
        body: "Open this page in a different browser to sing. The remote control still works here.",
        showPermissionSteps: false,
        canRetry: false,
      };
    case "insecure":
      return {
        title: "The microphone needs the secure link",
        body: "Phones only allow the microphone on a secure page. Open the setup page, follow the steps once, then scan the QR code again.",
        showPermissionSteps: false,
        canRetry: false,
      };
    case "failed":
      return {
        title: "The microphone could not start",
        body: "Something went wrong while starting it. Try again; if it keeps happening, close other apps that use the microphone.",
        showPermissionSteps: false,
        canRetry: true,
      };
  }
}
