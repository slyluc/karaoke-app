import { useEffect } from "react";
import { describeError, jobSourceLabel, jobStatusLine } from "../../lib/messages";
import { isActive, overallProgress, type JobView } from "../../library/jobs";
import { Icon } from "../Icon";
import { useController } from "../context";

const AUTO_DISMISS_MS = 15_000;

/** One song being prepared: stage, overall progress, and what to do when it fails. */
export function JobCard({ view }: { view: JobView }) {
  const controller = useController();
  const { job, progress } = view;
  const active = isActive(job);
  const fraction = overallProgress(view);
  const failed = job.status === "failed";
  const friendly = failed && job.error ? describeError(job.error) : null;

  // Finished jobs tidy themselves away; failures stay until someone has read them.
  useEffect(() => {
    if (job.status !== "completed") return;
    const timer = setTimeout(() => controller.library.dismissJob(job.id), AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [controller, job.id, job.status]);

  return (
    <li className={`job job--${job.status}`} data-testid="job-card" data-job-id={job.id} data-status={job.status} data-stage={job.stage ?? ""}>
      <div className="job__head">
        <span className="job__title" title={jobSourceLabel(job)}>
          {jobSourceLabel(job)}
        </span>
        {active ? (
          <span className="job__percent tabular" data-testid="job-percent">
            {Math.round(fraction * 100)}%
          </span>
        ) : null}
      </div>

      <div className="job__status" data-testid="job-status">
        {jobStatusLine(job, progress)}
      </div>

      {active ? (
        <div
          className={`progress${job.status === "queued" ? " progress--waiting" : ""}`}
          role="progressbar"
          aria-label="Progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(fraction * 100)}
          style={{ "--progress": fraction } as React.CSSProperties}
        >
          <div className="progress__fill" />
        </div>
      ) : null}

      {failed ? (
        <div className="job__error" role="alert" data-testid="job-error">
          {job.error && job.error.message && job.error.message !== friendly?.title ? <p>{job.error.message}</p> : null}
          {friendly?.advice ? <p className="job__advice">{friendly.advice}</p> : null}
        </div>
      ) : null}

      <div className="job__actions">
        {active ? (
          <button type="button" className="btn btn--small" onClick={() => void controller.library.cancelJob(job.id)} data-testid="job-cancel">
            Cancel
          </button>
        ) : null}
        {job.status === "failed" || job.status === "cancelled" ? (
          <button type="button" className="btn btn--small" onClick={() => void controller.library.retryJob(job.id)} data-testid="job-retry">
            <Icon name="retry" /> Try again
          </button>
        ) : null}
        {!active ? (
          <button type="button" className="btn btn--small btn--quiet" onClick={() => controller.library.dismissJob(job.id)} data-testid="job-dismiss">
            Dismiss
          </button>
        ) : null}
      </div>
    </li>
  );
}
