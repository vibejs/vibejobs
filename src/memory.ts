import type { JobDriver, JobRecord } from "./record.ts";

/** An in-process driver. Jobs disappear when the process stops. */
export function memoryDriver(): JobDriver {
  const jobs = new Map<string, JobRecord>();

  /** Changes a job unless another worker has claimed it since. */
  async function update(job: JobRecord, changes: Partial<JobRecord>): Promise<void> {
    const current = jobs.get(job.id);
    if (current?.status !== "running" || current.attempts !== job.attempts) return;
    jobs.set(job.id, { ...current, ...changes });
  }

  return {
    async setup() {},
    async put(job) {
      if (job.idempotencyKey !== undefined) {
        const existing = [...jobs.values()].find(
          (item) => item.name === job.name && item.idempotencyKey === job.idempotencyKey,
        );
        if (existing !== undefined) return existing;
      }
      const stored = { ...job };
      jobs.set(job.id, stored);
      return stored;
    },
    async claim(now, leaseUntil) {
      const next = [...jobs.values()]
        .filter((job) => (job.status === "pending" || job.status === "running") && job.runAt <= now)
        .sort((a, b) => a.runAt - b.runAt || a.id.localeCompare(b.id))[0];
      if (next === undefined) return undefined;
      const claimed = {
        ...next,
        status: "running" as const,
        attempts: next.attempts + 1,
        runAt: leaseUntil,
      };
      jobs.set(next.id, claimed);
      return claimed;
    },
    renew: (job, leaseUntil) => update(job, { runAt: leaseUntil }),
    complete: (job) => update(job, { status: "done", lastError: undefined }),
    reschedule: (job, runAt, lastError) => update(job, { status: "pending", runAt, lastError }),
    dead: (job, lastError) => update(job, { status: "dead", lastError }),
  };
}
