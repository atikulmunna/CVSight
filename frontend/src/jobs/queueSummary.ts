// How many items of a batch request got a new job, had one before, or got none.
export type QueueSummary = {
  queued: number;
  alreadyQueued: number;
  // The earlier job failed, so nothing happens until an owner retries it.
  failedEarlier: number;
  rejected: number;
};

export function summarizeQueue(items: Array<Record<string, unknown>>): QueueSummary {
  const summary = { queued: 0, alreadyQueued: 0, failedEarlier: 0, rejected: 0 };
  for (const item of items) {
    summary[outcome(item)] += 1;
  }
  return summary;
}

function outcome(item: Record<string, unknown>): keyof QueueSummary {
  if (item.status === "queued") {
    return "queued";
  }
  if (item.status !== "deduplicated") {
    return "rejected";
  }
  return item.job_state === "failed" ? "failedEarlier" : "alreadyQueued";
}
