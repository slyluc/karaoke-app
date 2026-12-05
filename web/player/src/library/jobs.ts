/**
 * Pure bookkeeping for the list of processing jobs shown in the library.
 * The server owns jobs; this only merges what REST and the WebSocket report.
 */
import type { Job, JobProgress } from "@contracts";

export interface JobView {
  job: Job;
  /** Last `job.progress` seen for this job while it runs. */
  progress: JobProgress | null;
}

export function isActive(job: Job): boolean {
  return job.status === "queued" || job.status === "running";
}

function newestFirst(a: JobView, b: JobView): number {
  return a.job.createdAt < b.job.createdAt ? 1 : a.job.createdAt > b.job.createdAt ? -1 : 0;
}

/** Insert or replace one job (from `job.updated`, `job.completed`, `job.failed` or a REST answer). */
export function upsertJob(list: readonly JobView[], job: Job): JobView[] {
  const index = list.findIndex((view) => view.job.id === job.id);
  if (index === -1) return [...list, { job, progress: null }].sort(newestFirst);
  const next = list.slice();
  // Progress only means something while the job is running.
  next[index] = { job, progress: job.status === "running" ? list[index].progress : null };
  return next;
}

/** Apply a `job.progress` event. Unknown jobs are ignored (the next list refresh brings them in). */
export function applyProgress(list: readonly JobView[], progress: JobProgress): JobView[] {
  const index = list.findIndex((view) => view.job.id === progress.jobId);
  if (index === -1) return list as JobView[];
  const current = list[index];
  // A late progress event must not resurrect a job that already finished.
  if (!isActive(current.job)) return list as JobView[];
  const next = list.slice();
  next[index] = {
    job: { ...current.job, status: "running", stage: progress.stage, progress: progress.overall, message: progress.message },
    progress,
  };
  return next;
}

/**
 * Merge a full list from `GET /api/jobs` with what is already known. A WebSocket event
 * can overtake the REST answer, so for each job the copy with the later `updatedAt` wins.
 */
export function mergeJobList(list: readonly JobView[], jobs: readonly Job[]): JobView[] {
  const known = new Map(list.map((view) => [view.job.id, view]));
  const merged: JobView[] = jobs.map((job) => {
    const existing = known.get(job.id);
    if (existing && existing.job.updatedAt > job.updatedAt) return existing;
    return { job, progress: existing && job.status === "running" ? existing.progress : null };
  });
  // Jobs announced over the WebSocket after the REST request was sent are kept too.
  const seen = new Set(jobs.map((job) => job.id));
  for (const view of list) if (!seen.has(view.job.id)) merged.push(view);
  return merged.sort(newestFirst);
}

/** 0..1 for the progress bar. */
export function overallProgress(view: JobView): number {
  if (view.job.status === "completed") return 1;
  const value = view.progress?.overall ?? view.job.progress ?? 0;
  return Math.min(1, Math.max(0, value));
}
