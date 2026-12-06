/**
 * Library and processing jobs: the list of songs, "add a song", live job progress,
 * retry / cancel, and deleting a song. The server owns all of this; we only mirror it.
 */
import type { JobRequest } from "@contracts";
import { ApiFailure } from "../api/rest";
import { errorSentence } from "../lib/messages";
import { applyProgress, mergeJobList, upsertJob, type JobView } from "../library/jobs";
import type { Core } from "./core";

export type AddSongSource = { kind: "youtube"; url: string } | { kind: "upload"; file: File };

export interface AddSongInput {
  source: AddSongSource;
  lyricsText: string;
  /** ISO 639-1 code, or "" for automatic detection. */
  language: string;
  title: string;
  artist: string;
  useLrclib: boolean;
}

export type AddSongResult = { kind: "job"; jobId: string } | { kind: "existing"; trackId: string };

const DISMISSED_KEY = "karaoke.player.dismissedJobs";
const FRESH_MS = 20_000;

/** Returns a plain-language problem with a pasted link, or null when it looks usable. */
export function checkSongUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text) return "Paste a YouTube link first.";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "That doesn't look like a link. It should start with https://";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "The link should start with https://";
  return null;
}

export class LibraryFeature {
  private dismissed: Set<string>;
  private tracksRequest = 0;
  private offs: Array<() => void> = [];
  private freshTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Called when a track disappears from the library. */
  onTrackDeleted: ((trackId: string) => void) | null = null;
  /** Called when a track's document changed (lyrics edited or re-aligned). */
  onTrackUpdated: ((trackId: string) => void) | null = null;

  constructor(private readonly core: Core) {
    this.dismissed = readDismissed();
  }

  start(): void {
    const { hub, store } = this.core;
    this.offs.push(
      hub.on("tracks.changed", (change) => {
        void this.refreshTracks();
        if (change.reason === "added") this.markFresh(change.trackId);
        if (change.reason === "deleted") this.onTrackDeleted?.(change.trackId);
        if (change.reason === "updated") this.onTrackUpdated?.(change.trackId);
      }),
      hub.on("job.updated", ({ job }) => store.set((s) => ({ jobs: this.visible(upsertJob(s.jobs, job)) }))),
      hub.on("job.progress", (progress) => store.set((s) => ({ jobs: applyProgress(s.jobs, progress) }))),
      hub.on("job.completed", ({ job }) => store.set((s) => ({ jobs: this.visible(upsertJob(s.jobs, job)) }))),
      hub.on("job.failed", ({ job }) => store.set((s) => ({ jobs: this.visible(upsertJob(s.jobs, job)) }))),
      // Every (re)connection: catch up on whatever happened while we were away.
      hub.on("hello", () => {
        void this.refreshTracks();
        void this.refreshJobs();
      }),
    );
    void this.refreshTracks();
    void this.refreshJobs();
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    for (const timer of this.freshTimers) clearTimeout(timer);
    this.freshTimers.clear();
  }

  async refreshTracks(): Promise<void> {
    const request = ++this.tracksRequest;
    try {
      const list = await this.core.api.listTracks();
      if (request !== this.tracksRequest) return; // a newer request is on its way
      this.core.store.set({ tracks: list.tracks, tracksError: null });
    } catch (error) {
      if (request !== this.tracksRequest) return;
      this.core.store.set({ tracksError: errorSentence(error) });
    }
  }

  async refreshJobs(): Promise<void> {
    try {
      const list = await this.core.api.listJobs();
      this.core.store.set((s) => ({ jobs: this.visible(mergeJobList(s.jobs, list.jobs)) }));
    } catch {
      /* the library error banner already covers "server unreachable" */
    }
  }

  /**
   * Start processing a new song. Rejects with an `ApiFailure` the form can show.
   * `onUploadProgress` reports 0..1 while a file is being sent.
   */
  async addSong(input: AddSongInput, onUploadProgress?: (fraction: number) => void): Promise<AddSongResult> {
    const { api, store } = this.core;
    let source: JobRequest["source"];
    if (input.source.kind === "youtube") {
      source = { kind: "youtube", url: input.source.url.trim() };
    } else {
      const uploaded = await api.upload(input.source.file, onUploadProgress);
      source = { kind: "upload", uploadId: uploaded.uploadId };
    }
    const request: JobRequest = {
      source,
      lyricsText: input.lyricsText.trim() ? input.lyricsText.replace(/\r\n/g, "\n").trim() : null,
      language: input.language || null,
      title: input.title.trim() || null,
      artist: input.artist.trim() || null,
      options: { splitBacking: true, pitch: true, useLrclib: input.useLrclib },
      syncedLines: null,
    };
    const response = await api.createJob(request);
    if (response.job) {
      const job = response.job;
      this.undismiss(job.id);
      store.set((s) => ({ jobs: this.visible(upsertJob(s.jobs, job)) }));
      return { kind: "job", jobId: job.id };
    }
    if (response.existingTrackId) {
      this.markFresh(response.existingTrackId);
      return { kind: "existing", trackId: response.existingTrackId };
    }
    throw new ApiFailure(500, {
      code: "INTERNAL",
      message: "The server did not say what happened to this song.",
      stage: null,
      retryable: true,
      details: {},
    });
  }

  async cancelJob(jobId: string): Promise<void> {
    try {
      const job = await this.core.api.cancelJob(jobId);
      this.core.store.set((s) => ({ jobs: this.visible(upsertJob(s.jobs, job)) }));
    } catch (error) {
      this.core.notify("error", `Couldn't cancel. ${errorSentence(error)}`);
    }
  }

  async retryJob(jobId: string): Promise<void> {
    try {
      const response = await this.core.api.retryJob(jobId);
      // The retry is a new job; the failed one has served its purpose.
      this.dismissJob(jobId);
      if (response.job) {
        const job = response.job;
        this.core.store.set((s) => ({ jobs: this.visible(upsertJob(s.jobs, job)) }));
      }
    } catch (error) {
      this.core.notify("error", `Couldn't try again. ${errorSentence(error)}`);
    }
  }

  /** Hide a finished job from the list (on this screen only; the server keeps its record). */
  dismissJob(jobId: string): void {
    this.dismissed.add(jobId);
    writeDismissed(this.dismissed);
    this.core.store.set((s) => ({ jobs: s.jobs.filter((view) => view.job.id !== jobId) }));
  }

  async deleteTrack(trackId: string): Promise<boolean> {
    try {
      await this.core.api.deleteTrack(trackId);
      // `tracks.changed` will follow; drop it right away so the list feels immediate.
      this.core.store.set((s) => ({ tracks: s.tracks ? s.tracks.filter((t) => t.id !== trackId) : s.tracks }));
      return true;
    } catch (error) {
      this.core.notify("error", `Couldn't delete the song. ${errorSentence(error)}`);
      return false;
    }
  }

  private visible(list: JobView[]): JobView[] {
    return this.dismissed.size === 0 ? list : list.filter((view) => !this.dismissed.has(view.job.id));
  }

  private undismiss(jobId: string): void {
    if (this.dismissed.delete(jobId)) writeDismissed(this.dismissed);
  }

  private markFresh(trackId: string): void {
    this.core.store.set((s) => (s.freshTrackIds.includes(trackId) ? {} : { freshTrackIds: [...s.freshTrackIds, trackId] }));
    const timer = setTimeout(() => {
      this.freshTimers.delete(timer);
      this.core.store.set((s) => ({ freshTrackIds: s.freshTrackIds.filter((id) => id !== trackId) }));
    }, FRESH_MS);
    this.freshTimers.add(timer);
  }
}

function readDismissed(): Set<string> {
  try {
    const raw = globalThis.sessionStorage?.getItem(DISMISSED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function writeDismissed(ids: Set<string>): void {
  try {
    globalThis.sessionStorage?.setItem(DISMISSED_KEY, JSON.stringify([...ids].slice(-200)));
  } catch {
    /* storage blocked: dismissals simply do not survive a reload */
  }
}
