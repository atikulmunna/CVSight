// A job as the API lists it, for tests.
export function jobResponse(change: object = {}) {
  return {
    id: "aaaaaaaa-1111-4111-8111-111111111111",
    job_type: "detect",
    photo: {
      id: "33333333-3333-4333-8333-333333333333",
      dataset_id: "11111111-1111-4111-8111-111111111111",
      name: "aisle-4.jpg",
    },
    progress_current: 0,
    progress_total: null,
    attempt_count: 3,
    error_code: "model_runtime_unavailable",
    error_summary: "model runtime is unavailable",
    updated_at: "2026-12-20T08:00:00Z",
    started_at: "2026-12-20T08:01:00Z",
    completed_at: "2026-12-20T08:02:00Z",
    retryable: true,
    ...change,
  };
}

export function overviewResponse(groups: { failed?: object[]; running?: object[]; queued?: object[] }) {
  const group = (jobs: object[] = []) => ({ total: jobs.length, jobs });
  return {
    failed: group(groups.failed),
    running: group(groups.running),
    queued: group(groups.queued),
  };
}
