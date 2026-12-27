export type JobStatus = "pending" | "running" | "done" | "dead";

export interface JobRecord {
  readonly id: string;
  readonly name: string;
  readonly payload: unknown;
  readonly idempotencyKey?: string;
  attempts: number;
  readonly maxAttempts: number;
  /** When a worker may take the job. While the job runs, this is the end of its lease. */
  runAt: number;
  status: JobStatus;
  lastError?: string;
}

/**
 * Where jobs are kept. `renew`, `complete`, `reschedule` and `dead` get the job as `claim` returned
 * it, and do nothing when its `attempts` changed: then another worker has claimed the job.
 */
export interface JobDriver {
  /** Prepares the storage, and rejects when it cannot store or claim jobs. */
  setup(): Promise<void>;
  /** Stores a job, or returns the stored job with the same name and idempotency key. */
  put(job: JobRecord): Promise<JobRecord>;
  /** Takes a due job until `leaseUntil`. A running job is due again when its lease has ended. */
  claim(now: number, leaseUntil: number): Promise<JobRecord | undefined>;
  renew(job: JobRecord, leaseUntil: number): Promise<void>;
  complete(job: JobRecord): Promise<void>;
  reschedule(job: JobRecord, runAt: number, lastError: string): Promise<void>;
  dead(job: JobRecord, lastError: string): Promise<void>;
}

export interface EnqueueOptions {
  readonly idempotencyKey?: string;
  readonly runAt?: number;
  readonly maxAttempts?: number;
}

export type JobHandler = (payload: unknown) => void | Promise<void>;

/** Delay before attempt `attempt` (1-based) runs again. The delay caps at 8 doublings. */
export function retryDelay(attempt: number, baseMs: number): number {
  const power = Math.min(Math.max(attempt, 1), 8);
  return baseMs * 2 ** (power - 1);
}
