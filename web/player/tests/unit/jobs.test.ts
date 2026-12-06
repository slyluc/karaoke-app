import { describe, expect, it } from "vitest";
import type { ErrorCode, Job, JobProgress } from "@contracts";
import { checkSongUrl } from "../../src/app/libraryFeature";
import { describeError, jobSourceLabel, jobStatusLine, stageLabel } from "../../src/lib/messages";
import { applyProgress, isActive, mergeJobList, overallProgress, upsertJob, type JobView } from "../../src/library/jobs";

function job(id: string, patch: Partial<Job> = {}): Job {
  return {
    id,
    status: "queued",
    stage: null,
    progress: 0,
    message: null,
    request: {
      source: { kind: "youtube", url: "https://www.youtube.com/watch?v=abc123" },
      lyricsText: null,
      language: null,
      title: null,
      artist: null,
      options: { splitBacking: true, pitch: true, useLrclib: false },
      syncedLines: null,
    },
    trackId: null,
    error: null,
    createdAt: "2026-12-05T19:00:00Z",
    updatedAt: "2026-12-05T19:00:00Z",
    ...patch,
  };
}

function progress(jobId: string, patch: Partial<JobProgress> = {}): JobProgress {
  return { jobId, stage: "separate", index: 2, count: 6, progress: 0.5, overall: 0.25, message: "chunk 3 of 20", ...patch };
}

describe("job list", () => {
  it("keeps the newest job first", () => {
    let list: JobView[] = [];
    list = upsertJob(list, job("job_a", { createdAt: "2026-12-05T19:00:00Z" }));
    list = upsertJob(list, job("job_b", { createdAt: "2026-12-05T19:05:00Z" }));
    expect(list.map((v) => v.job.id)).toEqual(["job_b", "job_a"]);
  });

  it("applies progress to a running job and exposes the overall value", () => {
    let list = upsertJob([], job("job_a", { status: "running" }));
    list = applyProgress(list, progress("job_a", { overall: 0.4 }));
    expect(list[0].job.stage).toBe("separate");
    expect(list[0].job.progress).toBe(0.4);
    expect(list[0].progress?.index).toBe(2);
    expect(overallProgress(list[0])).toBe(0.4);
  });

  it("treats progress on a queued job as the job having started", () => {
    let list = upsertJob([], job("job_a"));
    list = applyProgress(list, progress("job_a"));
    expect(list[0].job.status).toBe("running");
  });

  it("ignores progress for unknown jobs and for jobs that already finished", () => {
    const empty: JobView[] = [];
    expect(applyProgress(empty, progress("job_x"))).toBe(empty);

    const done = upsertJob([], job("job_a", { status: "failed" }));
    expect(applyProgress(done, progress("job_a"))).toBe(done);
    expect(done[0].job.status).toBe("failed");
  });

  it("drops stale progress when a job stops running", () => {
    let list = upsertJob([], job("job_a", { status: "running" }));
    list = applyProgress(list, progress("job_a"));
    list = upsertJob(list, job("job_a", { status: "completed", progress: 1 }));
    expect(list[0].progress).toBeNull();
    expect(overallProgress(list[0])).toBe(1);
  });

  it("prefers the newer copy when a REST list arrives after a WebSocket event", () => {
    const live = upsertJob([], job("job_a", { status: "completed", updatedAt: "2026-12-05T19:10:00Z" }));
    const merged = mergeJobList(live, [job("job_a", { status: "running", updatedAt: "2026-12-05T19:09:00Z" }), job("job_b")]);
    expect(merged.find((v) => v.job.id === "job_a")?.job.status).toBe("completed");
    expect(merged.map((v) => v.job.id).sort()).toEqual(["job_a", "job_b"]);
  });

  it("keeps jobs the REST list has not heard of yet", () => {
    const live = upsertJob([], job("job_new", { createdAt: "2026-12-05T20:00:00Z" }));
    const merged = mergeJobList(live, [job("job_old")]);
    expect(merged.map((v) => v.job.id)).toEqual(["job_new", "job_old"]);
  });

  it("clamps the progress bar to 0..1", () => {
    expect(overallProgress({ job: job("job_a", { progress: 7 }), progress: null })).toBe(1);
    expect(overallProgress({ job: job("job_a", { progress: -1 }), progress: null })).toBe(0);
  });

  it("knows which jobs are still active", () => {
    expect(isActive(job("a", { status: "queued" }))).toBe(true);
    expect(isActive(job("a", { status: "running" }))).toBe(true);
    expect(isActive(job("a", { status: "cancelled" }))).toBe(false);
  });
});

describe("wording", () => {
  const codes: ErrorCode[] = [
    "INVALID_URL", "VIDEO_UNAVAILABLE", "DOWNLOAD_FAILED", "TOO_LONG", "UNSUPPORTED_MEDIA", "GPU_UNAVAILABLE", "GPU_OOM",
    "MODEL_DOWNLOAD_FAILED", "NO_VOCALS_DETECTED", "ALIGNMENT_FAILED", "DISK_FULL", "CANCELLED", "INTERNAL", "BAD_REQUEST",
    "VALIDATION_ERROR", "UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "UNKNOWN_TYPE", "ROOM_FULL", "NO_HOST",
    "HOST_REPLACED", "CLIENT_REPLACED",
  ];

  it("has plain words for every error code, with no jargon leaking through", () => {
    for (const code of codes) {
      const friendly = describeError({ code, details: {} });
      expect(friendly.title.length, code).toBeGreaterThan(5);
      expect(friendly.title, code).not.toMatch(/GPU|VRAM|OOM|HTTP|JSON|exception/i);
    }
  });

  it("recognises a server that cannot be reached", () => {
    expect(describeError({ code: "INTERNAL", details: { network: true } }).title).toContain("can't be reached");
  });

  it("names every stage", () => {
    for (const stage of ["ingest", "separate", "split_vocals", "lyrics", "pitch", "finalize"] as const) {
      expect(stageLabel(stage)).not.toBe("Working");
    }
    expect(stageLabel(null)).toBe("Waiting to start");
  });

  it("describes a job in one line", () => {
    expect(jobStatusLine(job("a"), null)).toBe("Waiting for its turn");
    expect(jobStatusLine(job("a", { status: "running" }), progress("a"))).toBe("Separating the vocals from the music · step 2 of 6");
    expect(jobStatusLine(job("a", { status: "failed", error: { code: "GPU_OOM", message: "x", stage: "separate", retryable: true, details: {} } }), null)).toBe(
      "The graphics card ran out of memory.",
    );
  });

  it("labels a job by title, else by its link", () => {
    expect(jobSourceLabel(job("a"))).toBe("youtube.com · abc123");
    const titled = job("a");
    titled.request.title = "My song";
    expect(jobSourceLabel(titled)).toBe("My song");
  });
});

describe("link check", () => {
  it("accepts web links and rejects everything else with a reason", () => {
    expect(checkSongUrl("https://www.youtube.com/watch?v=abc")).toBeNull();
    expect(checkSongUrl("  https://youtu.be/abc  ")).toBeNull();
    expect(checkSongUrl("")).toMatch(/Paste/);
    expect(checkSongUrl("hello there")).toMatch(/doesn't look like a link/);
    expect(checkSongUrl("ftp://example.com/song.mp3")).toMatch(/https/);
  });
});
