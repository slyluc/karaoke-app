/**
 * The song library and the "add a song" jobs, as the phone sees them: REST for the lists,
 * `tracks.changed` and `job.*` events to keep them fresh.
 */
import type { ErrorCode, ErrorInfo, Job, JobRequest, Stage, TrackSummary } from "@contracts";
import { ApiFailure, type Api } from "../lib/api";
import { createStore, type Store } from "../lib/store";
import type { Session } from "./session";

export interface TracksState {
  status: "idle" | "loading" | "ready" | "error";
  items: TrackSummary[];
  error: string | null;
}

export interface JobView {
  id: string;
  status: Job["status"];
  stage: Stage | null;
  /** Progress of the whole job, 0..1. */
  progress: number;
  message: string | null;
  /** The pasted link (YouTube jobs) or null. */
  url: string | null;
  trackId: string | null;
  error: ErrorInfo | null;
  /** Started from this phone during this visit. */
  mine: boolean;
}

export const STAGE_LABELS: Record<Stage, string> = {
  ingest: "Downloading the song",
  separate: "Separating the voice from the music",
  split_vocals: "Splitting lead and backing voices",
  lyrics: "Timing the lyrics",
  pitch: "Listening for the melody",
  finalize: "Finishing up",
};

/** A short headline for a failed job, by error code. The server's own message follows it. */
export function jobErrorTitle(code: ErrorCode): string {
  switch (code) {
    case "INVALID_URL":
      return "That link did not work";
    case "VIDEO_UNAVAILABLE":
      return "That video is not available";
    case "DOWNLOAD_FAILED":
      return "The download failed";
    case "TOO_LONG":
      return "That video is too long";
    case "UNSUPPORTED_MEDIA":
      return "That file cannot be used";
    case "NO_VOCALS_DETECTED":
      return "No singing was found in it";
    case "GPU_UNAVAILABLE":
    case "GPU_OOM":
    case "MODEL_DOWNLOAD_FAILED":
      return "The karaoke computer could not process it";
    case "DISK_FULL":
      return "The karaoke computer is out of space";
    case "CANCELLED":
      return "Cancelled";
    default:
      return "Something went wrong";
  }
}

export type AddResult =
  | { kind: "started"; jobId: string }
  | { kind: "existing"; trackId: string }
  | { kind: "error"; message: string };

function toView(job: Job, mine: boolean): JobView {
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    message: job.message,
    url: job.request.source.kind === "youtube" ? job.request.source.url : null,
    trackId: job.trackId,
    error: job.error,
    mine,
  };
}

export class Library {
  readonly tracks: Store<TracksState> = createStore<TracksState>({ status: "idle", items: [], error: null });
  readonly jobs: Store<JobView[]> = createStore<JobView[]>([]);

  private readonly api: Api;
  private readonly mine = new Set<string>();
  private readonly dismissed = new Set<string>();
  private useLrclib = false;
  private tracksRequest = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(session: Session, api: Api) {
    this.api = api;

    session.onOpen(() => {
      void this.refreshTracks();
      void this.refreshJobs();
      void this.api.getSettings().then(
        (settings) => {
          this.useLrclib = settings.useLrclibByDefault === true;
        },
        () => {},
      );
    });
    session.on("tracks.changed", () => this.refreshTracksSoon());
    session.on("job.updated", ({ job }) => this.upsert(job));
    session.on("job.completed", ({ job }) => this.upsert(job));
    session.on("job.failed", ({ job }) => this.upsert(job));
    session.on("job.progress", (progress) => {
      this.jobs.set(
        this.jobs.get().map((job) =>
          job.id === progress.jobId
            ? { ...job, status: "running", stage: progress.stage, progress: progress.overall, message: progress.message }
            : job,
        ),
      );
    });
  }

  trackById(trackId: string | null): TrackSummary | null {
    if (!trackId) return null;
    return this.tracks.get().items.find((track) => track.id === trackId) ?? null;
  }

  async refreshTracks(): Promise<void> {
    const request = ++this.tracksRequest;
    const before = this.tracks.get();
    if (before.status !== "ready") this.tracks.set({ ...before, status: "loading", error: null });
    try {
      const list = await this.api.listTracks();
      if (request !== this.tracksRequest) return;
      this.tracks.set({ status: "ready", items: list.tracks, error: null });
    } catch (error) {
      if (request !== this.tracksRequest) return;
      const message = error instanceof ApiFailure ? error.message : "The song list could not be loaded.";
      this.tracks.set({ status: "error", items: this.tracks.get().items, error: message });
    }
  }

  async refreshJobs(): Promise<void> {
    try {
      const list = await this.api.listJobs();
      for (const job of [...list.jobs].reverse()) {
        if (job.status === "queued" || job.status === "running" || this.mine.has(job.id)) this.upsert(job);
      }
    } catch {
      /* the events keep the list going; nothing to show for this */
    }
  }

  /** Start processing a YouTube link. */
  async addByLink(url: string): Promise<AddResult> {
    const request: JobRequest = {
      source: { kind: "youtube", url },
      lyricsText: null,
      language: null,
      title: null,
      artist: null,
      options: { splitBacking: true, pitch: true, useLrclib: this.useLrclib },
      syncedLines: null,
    };
    try {
      const response = await this.api.createJob(request);
      if (response.existingTrackId) return { kind: "existing", trackId: response.existingTrackId };
      if (response.job) {
        this.mine.add(response.job.id);
        this.upsert(response.job);
        return { kind: "started", jobId: response.job.id };
      }
      return { kind: "error", message: "The karaoke computer gave an answer this page did not understand." };
    } catch (error) {
      return { kind: "error", message: error instanceof ApiFailure ? error.message : "That did not work. Try again." };
    }
  }

  async retry(jobId: string): Promise<AddResult> {
    try {
      const response = await this.api.retryJob(jobId);
      if (response.job) {
        this.dismiss(jobId);
        this.mine.add(response.job.id);
        this.upsert(response.job);
        return { kind: "started", jobId: response.job.id };
      }
      return { kind: "error", message: "The retry could not be started." };
    } catch (error) {
      return { kind: "error", message: error instanceof ApiFailure ? error.message : "The retry could not be started." };
    }
  }

  /** Hide a finished or failed job from the list. */
  dismiss(jobId: string): void {
    this.dismissed.add(jobId);
    this.jobs.set(this.jobs.get().filter((job) => job.id !== jobId));
  }

  private upsert(job: Job): void {
    if (this.dismissed.has(job.id)) return;
    const mine = this.mine.has(job.id);
    const active = job.status === "queued" || job.status === "running";
    const current = this.jobs.get();
    const known = current.some((existing) => existing.id === job.id);
    // Other people's jobs are shown while they run; our own stay until dismissed.
    if (!active && !mine) {
      if (known) this.jobs.set(current.filter((existing) => existing.id !== job.id));
      return;
    }
    const view = toView(job, mine);
    this.jobs.set(known ? current.map((existing) => (existing.id === job.id ? view : existing)) : [view, ...current]);
  }

  private refreshTracksSoon(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshTracks();
    }, 200);
  }
}
