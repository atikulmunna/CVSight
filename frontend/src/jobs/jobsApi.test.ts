import { describe, expect, it, vi } from "vitest";

import { loadJobs, retryJobs } from "./jobsApi";
import { jobResponse, overviewResponse } from "./jobsFixture";

function answer(status: number, body: unknown) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

describe("background jobs API", () => {
  it("loads failed, running and waiting jobs", async () => {
    const overview = await loadJobs(answer(200, overviewResponse({ failed: [jobResponse()] })));

    expect(overview.failed.total).toBe(1);
    expect(overview.failed.jobs[0]).toMatchObject({
      type: "detect",
      photo: { projectId: "11111111-1111-4111-8111-111111111111", name: "aisle-4.jpg" },
      attemptCount: 3,
      errorSummary: "model runtime is unavailable",
      retryable: true,
    });
    expect(overview.queued).toEqual({ total: 0, jobs: [] });
  });

  it.each([
    ["an error", answer(503, overviewResponse({}))],
    ["a missing group", answer(200, { failed: { total: 0, jobs: [] } })],
    ["a job without a type", answer(200, overviewResponse({ failed: [jobResponse({ job_type: 7 })] }))],
  ])("refuses %s", async (_case, fetcher) => {
    await expect(loadJobs(fetcher)).rejects.toThrow("background jobs request failed");
  });

  it("asks for failed jobs to run again", async () => {
    const fetcher = answer(200, { retried_count: 1 });

    await expect(retryJobs(["one", "two"], fetcher)).resolves.toBe(1);
    expect(fetcher).toHaveBeenCalledWith("/api/jobs/retry", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ job_ids: ["one", "two"] }),
    });
  });
});
