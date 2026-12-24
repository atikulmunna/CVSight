import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { JobsPage } from "./JobsPage";
import { jobResponse, overviewResponse } from "./jobsFixture";

const SECOND_ID = "bbbbbbbb-1111-4111-8111-111111111111";

afterEach(() => vi.unstubAllGlobals());

function show(overviews: object[], options: { workers?: number; retried?: number } = {}) {
  const { workers = 1, retried = 1 } = options;
  const fetcher = vi.fn().mockImplementation((url: string) => {
    const body =
      url === "/api/jobs/retry"
        ? { retried_count: retried }
        : url === "/api/workers/health"
          ? { workers: Array.from({ length: workers }, () => ({ stale: false })) }
          : overviews.length > 1
            ? overviews.shift()
            : overviews[0];
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
  });
  vi.stubGlobal("fetch", fetcher);
  render(<JobsPage currentUser={{ username: "owner", role: "owner" }} onLogout={vi.fn()} />);
  return fetcher;
}

function retriedIds(fetcher: ReturnType<typeof show>): string[] {
  const call = fetcher.mock.calls.find(([url]) => url === "/api/jobs/retry");
  return JSON.parse(call![1].body).job_ids;
}

describe("background jobs page", () => {
  it("shows why a job failed and links to its photo", async () => {
    show([overviewResponse({ failed: [jobResponse()] })]);

    const failed = await screen.findByRole("region", { name: "Failed (1)" });
    expect(within(failed).getByText("Pre-label photo")).toBeInTheDocument();
    expect(within(failed).getByText("Model runtime is unavailable.")).toBeInTheDocument();
    expect(within(failed).getByRole("link", { name: "aisle-4.jpg" })).toHaveAttribute(
      "href",
      "/projects/11111111-1111-4111-8111-111111111111/annotate/33333333-3333-4333-8333-333333333333",
    );
    expect(screen.getByText("No job is running.")).toBeInTheDocument();
    expect(screen.getByText("1 worker is running.")).toBeInTheDocument();
    expect(document.title).toBe("Background jobs - CVSight");
  });

  it("points to the worker log for an unexpected error", async () => {
    show([
      overviewResponse({
        failed: [jobResponse({ error_code: "job_execution_failed", error_summary: "job execution failed" })],
      }),
    ]);

    expect(await screen.findByText(/Unexpected error\. The worker log/)).toBeInTheDocument();
    expect(screen.getByText("aaaaaaaa")).toHaveAttribute(
      "title",
      "aaaaaaaa-1111-4111-8111-111111111111",
    );
  });

  it("queues one failed job again and shows the new state", async () => {
    const waiting = jobResponse({ completed_at: null, retryable: false });
    const fetcher = show([
      overviewResponse({ failed: [jobResponse()] }),
      overviewResponse({ queued: [waiting] }),
    ]);

    fireEvent.click(await screen.findByRole("button", { name: "Retry Pre-label photo aisle-4.jpg" }));

    // The pressed button is gone by then, so the message takes the focus.
    expect(await screen.findByText("1 job is waiting to run again.")).toHaveFocus();
    expect(await screen.findByRole("region", { name: "Waiting (1)" })).toBeInTheDocument();
    expect(screen.getByText("No job has failed.")).toBeInTheDocument();
    expect(retriedIds(fetcher)).toEqual([jobResponse().id]);
  });

  it("retries all that can be retried, not a photo labeled since", async () => {
    const third = jobResponse({ id: "cccccccc-1111-4111-8111-111111111111" });
    const labeled = jobResponse({ id: SECOND_ID, retryable: false });
    const fetcher = show([overviewResponse({ failed: [jobResponse(), labeled, third] })], {
      retried: 2,
    });

    expect(await screen.findByText(/This photo was labeled since/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Retry Pre-label/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Retry all 2" }));

    expect(await screen.findByText("2 jobs are waiting to run again.")).toBeInTheDocument();
    expect(retriedIds(fetcher)).toEqual([jobResponse().id, third.id]);
  });

  it("offers no retry for a job that would fail the same way", async () => {
    const stale = jobResponse({
      job_type: "embed",
      error_code: "stale_embedding_target",
      error_summary: "annotation changed before embedding was stored",
      retryable: false,
    });
    show([overviewResponse({ failed: [stale] })]);

    expect(
      await screen.findByText(
        "Annotation changed before embedding was stored. The job is not run again, because it would fail the same way.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Retry/ })).not.toBeInTheDocument();
  });

  it("says when nothing was left to retry", async () => {
    show([overviewResponse({ failed: [jobResponse()] })], { retried: 0 });

    fireEvent.click(await screen.findByRole("button", { name: /^Retry Pre-label/ }));

    expect(await screen.findByText(/Nothing was queued/)).toBeInTheDocument();
  });

  it("says why a job can wait although a worker is running", async () => {
    show([overviewResponse({ queued: [jobResponse({ retryable: false })] })]);

    expect(screen.getByText("Loading the background jobs...")).toBeInTheDocument();
    expect(
      await screen.findByText(
        "1 worker is running. A job waits until a worker that can do its kind of work is free.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Loading the background jobs...")).not.toBeInTheDocument();
  });

  it("warns when no worker is running", async () => {
    show([overviewResponse({ queued: [jobResponse({ attempt_count: 0, error_summary: null })] })], {
      workers: 0,
    });

    expect(
      await screen.findByText("No worker is running, so waiting jobs do not start."),
    ).toBeInTheDocument();
  });

  it("shows the progress of a running job and the size of a long list", async () => {
    const running = jobResponse({
      job_type: "evaluate_detector",
      photo: null,
      progress_current: 12,
      progress_total: 40,
      retryable: false,
    });
    const overview = overviewResponse({ running: [running] });
    show([{ ...overview, running: { ...overview.running, total: 250 } }]);

    const section = await screen.findByRole("region", { name: "Running (250)" });
    expect(within(section).getByText("Evaluate model")).toBeInTheDocument();
    expect(within(section).getByText("12 of 40 done")).toBeInTheDocument();
    expect(within(section).getByText("Showing 1 of 250.")).toBeInTheDocument();
  });

  it("offers another try when the jobs cannot be loaded", async () => {
    const fetcher = show([{}]);

    expect(await screen.findByText("The background jobs could not be loaded.")).toBeInTheDocument();
    fetcher.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => (url === "/api/jobs" ? overviewResponse({}) : { workers: [] }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(await screen.findByText("No job has failed.")).toBeInTheDocument();
    expect(screen.queryByText("The background jobs could not be loaded.")).not.toBeInTheDocument();
  });
});
