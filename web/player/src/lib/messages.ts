/**
 * Plain-language wording for everything the pipeline and the server can report.
 * Nothing here should need technical knowledge to act on.
 */
import type { ErrorCode, ErrorInfo, Job, JobProgress, LyricsStatus, MicStatus, Stage } from "@contracts";

const STAGE_LABELS: Record<Stage, string> = {
  ingest: "Getting the song",
  separate: "Separating the vocals from the music",
  split_vocals: "Splitting lead and backing vocals",
  lyrics: "Timing the lyrics word by word",
  pitch: "Mapping the melody",
  finalize: "Finishing up",
};

export function stageLabel(stage: Stage | null | undefined): string {
  return stage ? (STAGE_LABELS[stage] ?? "Working") : "Waiting to start";
}

export interface FriendlyError {
  /** One short sentence: what went wrong. */
  title: string;
  /** What the person can do about it. May be empty. */
  advice: string;
}

const ERROR_TEXT: Record<ErrorCode, FriendlyError> = {
  INVALID_URL: { title: "That link doesn't look like a YouTube video.", advice: "Check the link and paste it again." },
  VIDEO_UNAVAILABLE: {
    title: "This video can't be downloaded.",
    advice: "It may be private, age-restricted or removed. Try another link, or upload the audio file instead.",
  },
  DOWNLOAD_FAILED: {
    title: "The download didn't work.",
    advice: "Check the internet connection and try again. If it keeps failing, upload the audio file instead.",
  },
  TOO_LONG: { title: "This song is too long.", advice: "Pick a shorter version of the song." },
  UNSUPPORTED_MEDIA: { title: "This file can't be read as audio.", advice: "Try an MP3, WAV, FLAC or M4A file." },
  GPU_UNAVAILABLE: {
    title: "The graphics card isn't available.",
    advice: "Close other programs that use it (games, video editors), then try again.",
  },
  GPU_OOM: {
    title: "The graphics card ran out of memory.",
    advice: "Close games, videos and extra browser tabs on this computer, then try again.",
  },
  MODEL_DOWNLOAD_FAILED: {
    title: "A part the app needs couldn't be downloaded.",
    advice: "Check the internet connection and try again.",
  },
  NO_VOCALS_DETECTED: { title: "No singing was found in this song.", advice: "Instrumental tracks can't be turned into karaoke." },
  ALIGNMENT_FAILED: {
    title: "The lyrics couldn't be matched to the singing.",
    advice: "Try again with the lyrics pasted in, one sung line per line.",
  },
  DISK_FULL: { title: "The disk is full.", advice: "Delete songs you no longer need from the library, then try again." },
  CANCELLED: { title: "Cancelled.", advice: "" },
  INTERNAL: {
    title: "Something went wrong while preparing this song.",
    advice: "Try again. If it keeps happening, restart the karaoke app.",
  },
  BAD_REQUEST: { title: "That didn't work.", advice: "Check what you entered and try again." },
  VALIDATION_ERROR: { title: "Something in the form isn't right.", advice: "Check what you entered and try again." },
  UNAUTHORIZED: { title: "This screen isn't allowed to do that.", advice: "Enable TV access on the PC and use its TV link, or return to the PC screen." },
  FORBIDDEN: { title: "This screen isn't allowed to do that.", advice: "Enable TV access on the PC and use its TV link, or return to the PC screen." },
  NOT_FOUND: { title: "That is no longer there.", advice: "It may have been removed a moment ago." },
  CONFLICT: { title: "Something else changed this at the same time.", advice: "Try again in a moment." },
  UNKNOWN_TYPE: { title: "The karaoke server didn't understand this screen.", advice: "Reload the page." },
  ROOM_FULL: { title: "All microphone places are taken.", advice: "Someone has to switch their microphone off first." },
  NO_HOST: { title: "The karaoke screen isn't connected.", advice: "Reload the page." },
  HOST_REPLACED: { title: "The karaoke screen was opened somewhere else.", advice: "Only one karaoke screen can run at a time." },
  CLIENT_REPLACED: { title: "The karaoke screen was opened somewhere else.", advice: "Only one karaoke screen can run at a time." },
};

/** Friendly wording for an error. The server's own message is kept as the detail line. */
export function describeError(info: Pick<ErrorInfo, "code" | "details"> & Partial<ErrorInfo>): FriendlyError {
  if (info.details && (info.details as Record<string, unknown>).network === true) {
    return { title: "The karaoke server can't be reached.", advice: "Check that the karaoke app is still running on this computer." };
  }
  return ERROR_TEXT[info.code] ?? ERROR_TEXT.INTERNAL;
}

/** One sentence for a toast. */
export function errorSentence(error: unknown): string {
  if (error && typeof error === "object" && "info" in error) {
    const info = (error as { info: ErrorInfo }).info;
    const friendly = describeError(info);
    return friendly.advice ? `${friendly.title} ${friendly.advice}` : friendly.title;
  }
  return "Something went wrong. Try again.";
}

export function jobSourceLabel(job: Job): string {
  if (job.request.title) return job.request.title;
  const source = job.request.source;
  if (source.kind === "youtube") {
    try {
      const url = new URL(source.url);
      const id = url.searchParams.get("v");
      const host = url.hostname.replace(/^www\./, "");
      return id ? `${host} · ${id}` : `${host}${url.pathname === "/" ? "" : url.pathname}`;
    } catch {
      return source.url;
    }
  }
  return "Uploaded file";
}

export function jobStatusLine(job: Job, progress: JobProgress | null): string {
  switch (job.status) {
    case "queued":
      return "Waiting for its turn";
    case "running": {
      const stage = progress?.stage ?? job.stage;
      const step = progress ? ` · step ${progress.index} of ${progress.count}` : "";
      return `${stageLabel(stage)}${step}`;
    }
    case "completed":
      return "Ready in the library";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return describeError(job.error ?? { code: "INTERNAL", details: {} }).title;
  }
}

export function lyricsBadge(status: LyricsStatus): string | null {
  if (status === "none") return "No lyrics";
  if (status === "needs_review") return "Lyrics may be off";
  return null;
}

export function micStatusLabel(status: MicStatus, muted: boolean): string {
  if (status === "live") return muted ? "Muted on the phone" : "Singing";
  if (status === "connecting") return "Connecting";
  if (status === "score_only") return "Scoring only (no sound)";
  return "Remote only";
}

const LANGUAGES: Record<string, string> = {
  en: "English",
  da: "Danish",
  sv: "Swedish",
  no: "Norwegian",
  de: "German",
  fr: "French",
  es: "Spanish",
  it: "Italian",
  nl: "Dutch",
  pt: "Portuguese",
};

export const LANGUAGE_OPTIONS: ReadonlyArray<{ code: string; label: string }> = Object.entries(LANGUAGES).map(([code, label]) => ({ code, label }));

export function languageLabel(code: string | null): string | null {
  if (!code) return null;
  return LANGUAGES[code] ?? code.toUpperCase();
}
