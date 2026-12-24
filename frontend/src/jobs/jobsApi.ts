export type ListedJob = {
  id: string;
  type: string;
  photo: { id: string; projectId: string; name: string } | null;
  progressCurrent: number;
  progressTotal: number | null;
  attemptCount: number;
  errorCode: string | null;
  errorSummary: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  // False for a failed job whose photo was labeled since: its boxes would land on top.
  retryable: boolean;
};

// The API lists a limited number of the jobs it counts.
export type JobGroup = { total: number; jobs: ListedJob[] };

export type JobOverview = { failed: JobGroup; running: JobGroup; queued: JobGroup };

export async function loadJobs(fetcher: typeof fetch = fetch): Promise<JobOverview> {
  const response = await fetcher("/api/jobs", { headers: { Accept: "application/json" } });
  const body = await successBody(response);
  return {
    failed: parseGroup(body.failed),
    running: parseGroup(body.running),
    queued: parseGroup(body.queued),
  };
}

// Returns how many of the jobs wait to run again. Jobs that cannot be retried are skipped.
export async function retryJobs(jobIds: string[], fetcher: typeof fetch = fetch): Promise<number> {
  const response = await fetcher("/api/jobs/retry", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ job_ids: jobIds }),
  });
  return typed(await successBody(response), "retried_count", "number");
}

async function successBody(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) {
    throw requestFailed();
  }
  return record(await response.json().catch(() => null));
}

function parseGroup(value: unknown): JobGroup {
  const group = record(value);
  if (!Array.isArray(group.jobs)) {
    throw requestFailed();
  }
  return { total: typed(group, "total", "number"), jobs: group.jobs.map(parseJob) };
}

function parseJob(value: unknown): ListedJob {
  const job = record(value);
  const photo = job.photo === null ? null : record(job.photo);
  return {
    id: typed(job, "id", "string"),
    type: typed(job, "job_type", "string"),
    photo: photo && {
      id: typed(photo, "id", "string"),
      projectId: typed(photo, "dataset_id", "string"),
      name: typed(photo, "name", "string"),
    },
    progressCurrent: typed(job, "progress_current", "number"),
    progressTotal: nullable(job, "progress_total", "number"),
    attemptCount: typed(job, "attempt_count", "number"),
    errorCode: nullable(job, "error_code", "string"),
    errorSummary: nullable(job, "error_summary", "string"),
    createdAt: typed(job, "created_at", "string"),
    startedAt: nullable(job, "started_at", "string"),
    completedAt: nullable(job, "completed_at", "string"),
    retryable: typed(job, "retryable", "boolean"),
  };
}

type FieldTypes = { string: string; number: number; boolean: boolean };

function typed<T extends keyof FieldTypes>(
  source: Record<string, unknown>,
  field: string,
  type: T,
): FieldTypes[T] {
  const value = source[field];
  if (typeof value !== type) {
    throw requestFailed();
  }
  return value as FieldTypes[T];
}

function nullable<T extends keyof FieldTypes>(
  source: Record<string, unknown>,
  field: string,
  type: T,
): FieldTypes[T] | null {
  return source[field] === null ? null : typed(source, field, type);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw requestFailed();
  }
  return value as Record<string, unknown>;
}

function requestFailed(): Error {
  return new Error("background jobs request failed");
}
