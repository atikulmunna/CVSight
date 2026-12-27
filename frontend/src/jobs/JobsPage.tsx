import { useEffect, useState, type ReactNode } from "react";

import type { AuthSession } from "../auth/api";
import { counted } from "../counted";
import { Link } from "../Link";
import { workspacePath } from "../projects/paths";
import { liveWorkerCount } from "../projects/prelabelApi";
import { ProjectsHeader } from "../projects/ProjectsHeader";
import { usePageTitle } from "../usePageTitle";
import { loadJobs, retryJobs, type JobGroup, type JobOverview, type ListedJob } from "./jobsApi";

const JOB_LABELS: Record<string, string> = {
  detect: "Pre-label photo",
  refine: "Refine box",
  embed: "Prepare image for matching",
  evaluate_detector: "Evaluate model",
};

type JobsPageProps = {
  currentUser: AuthSession;
  onLogout: () => Promise<void>;
};

export function JobsPage({ currentUser, onLogout }: JobsPageProps) {
  usePageTitle("Background jobs");
  const [overview, setOverview] = useState<JobOverview | null>(null);
  const [workers, setWorkers] = useState<number | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([loadJobs(), liveWorkerCount().catch(() => null)])
      .then(([jobs, live]) => {
        if (active) {
          setOverview(jobs);
          setWorkers(live);
          setLoadFailed(false);
        }
      })
      .catch(() => {
        if (active) {
          setLoadFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  function refresh() {
    setRefreshKey((value) => value + 1);
  }

  async function retry(jobs: ListedJob[]) {
    setRetrying(true);
    setNotice(null);
    try {
      setNotice(retryNotice(await retryJobs(jobs.map((job) => job.id))));
      refresh();
    } catch {
      setNotice("The jobs could not be queued again. Try again.");
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div className="projects-shell">
      <ProjectsHeader currentUser={currentUser} section="Background jobs" onLogout={onLogout} />
      <main className="projects-main">
        <header className="projects-heading">
          <div>
            <h1>Background jobs</h1>
            <p>Pre-labeling, image matching and model evaluations of every project run here.</p>
          </div>
          <button type="button" onClick={refresh}>
            Refresh
          </button>
        </header>
        {loadFailed && (
          <p className="jobs-notice is-error" role="alert">
            The background jobs could not be loaded.
          </p>
        )}
        {notice && (
          <p className="jobs-notice" tabIndex={-1} ref={focusWhenShown}>
            {notice}
          </p>
        )}
        {workers !== null && (
          <p className={workers === 0 ? "jobs-notice is-error" : "jobs-workers"}>
            {workerStatus(workers, overview?.queued.total ?? 0)}
          </p>
        )}
        {!overview && !loadFailed && <p className="jobs-workers">Loading the background jobs...</p>}
        {overview && (
          <>
            <FailedJobs group={overview.failed} retrying={retrying} onRetry={(jobs) => void retry(jobs)} />
            <JobSection
              title="Running"
              empty="No job is running."
              group={overview.running}
              detail={progressDetail}
              time={{ label: "Started", of: (job) => job.startedAt }}
            />
            <JobSection
              title="Waiting"
              empty="No job is waiting."
              group={overview.queued}
              detail={(job) => (job.errorSummary ? `Last attempt: ${job.errorSummary}.` : "")}
              time={{ label: "Waiting since", of: (job) => job.updatedAt }}
            />
          </>
        )}
      </main>
    </div>
  );
}

function FailedJobs({
  group,
  retrying,
  onRetry,
}: {
  group: JobGroup;
  retrying: boolean;
  onRetry: (jobs: ListedJob[]) => void;
}) {
  const retryable = group.jobs.filter((job) => job.retryable);
  return (
    <JobSection
      title="Failed"
      empty="No job has failed."
      group={group}
      detail={failureDetail}
      time={{ label: "Failed", of: (job) => job.completedAt }}
      heading={
        retryable.length > 1 && (
          <button type="button" disabled={retrying} onClick={() => onRetry(retryable)}>
            {group.jobs.length < group.total
              ? `Retry the ${retryable.length} listed`
              : `Retry all ${retryable.length}`}
          </button>
        )
      }
      action={(job) =>
        job.retryable && (
          <button
            type="button"
            disabled={retrying}
            aria-label={["Retry", jobLabel(job), job.photo?.name].filter(Boolean).join(" ")}
            onClick={() => onRetry([job])}
          >
            Retry
          </button>
        )
      }
    />
  );
}

type JobSectionProps = {
  title: string;
  empty: string;
  group: JobGroup;
  detail: (job: ListedJob) => string;
  time: { label: string; of: (job: ListedJob) => string | null };
  heading?: ReactNode;
  action?: (job: ListedJob) => ReactNode;
};

function JobSection({ title, empty, group, detail, time, heading, action }: JobSectionProps) {
  const name = group.total > 0 ? `${title} (${group.total})` : title;
  return (
    <section className="jobs-section" aria-label={name}>
      <div className="jobs-section-heading">
        <h2>{name}</h2>
        {heading}
      </div>
      {group.jobs.length === 0 ? (
        <p>{empty}</p>
      ) : (
        <table className="project-list">
          {group.jobs.length < group.total && (
            <caption>{`Showing ${group.jobs.length} of ${group.total}.`}</caption>
          )}
          <thead>
            <tr>
              <th scope="col">Job</th>
              <th scope="col">Details</th>
              <th scope="col">Attempts</th>
              <th scope="col">{time.label}</th>
              {action && <th scope="col"><span className="sr-only">Action</span></th>}
            </tr>
          </thead>
          <tbody>
            {group.jobs.map((job) => (
              <tr key={job.id}>
                <th scope="row"><JobName job={job} /></th>
                <td data-label="Details">{detail(job)}</td>
                <td data-label="Attempts">{job.attemptCount}</td>
                <td data-label={time.label}>{formatTime(time.of(job))}</td>
                {action && <td>{action(job)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function JobName({ job }: { job: ListedJob }) {
  return (
    <div className="jobs-name">
      <span>{jobLabel(job)}</span>
      {job.photo && (
        <Link href={workspacePath(job.photo.projectId, job.photo.id, "verify")}>{job.photo.name}</Link>
      )}
      <code title={job.id}>{job.id.slice(0, 8)}</code>
    </div>
  );
}

function jobLabel(job: ListedJob): string {
  return JOB_LABELS[job.type] ?? job.type;
}

function failureDetail(job: ListedJob): string {
  const reason =
    job.errorCode === "job_execution_failed"
      ? "Unexpected error. The worker log has the details under this job's ID."
      : asSentence(job.errorSummary ?? "unknown error");
  if (job.retryable) {
    return reason;
  }
  return job.type === "detect"
    ? `${reason} This photo was labeled since, so the job is not run again.`
    : `${reason} The job is not run again, because it would fail the same way.`;
}

// The API sends short lowercase summaries, such as "model runtime is unreachable".
function asSentence(summary: string): string {
  return `${summary.charAt(0).toUpperCase()}${summary.slice(1)}.`;
}

function progressDetail(job: ListedJob): string {
  return job.progressTotal === null ? "" : `${job.progressCurrent} of ${job.progressTotal} done`;
}

function workerStatus(workers: number, waitingJobs: number): string {
  if (workers === 0) {
    return "No worker is running, so waiting jobs do not start.";
  }
  const running = `${counted(workers, "worker")} ${workers === 1 ? "is" : "are"} running.`;
  return waitingJobs === 0
    ? running
    : `${running} A job waits until a worker that can do its kind of work is free.`;
}

// The pressed Retry button is gone or disabled by then, so the keyboard continues here.
function focusWhenShown(notice: HTMLElement | null) {
  notice?.focus();
}

function retryNotice(count: number): string {
  return count === 0
    ? "Nothing was queued. The jobs are no longer failed, or their photo changed since."
    : `${counted(count, "job")} ${count === 1 ? "is" : "are"} waiting to run again.`;
}

function formatTime(value: string | null): string {
  return value === null
    ? ""
    : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
        new Date(value),
      );
}
