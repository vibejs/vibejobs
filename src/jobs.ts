import { createHash, randomUUID } from "node:crypto";
import type { Clock } from "./clock.ts";
import { systemClock } from "./clock.ts";
import { cronMatches, parseCron } from "./cron.ts";
import {
  JOBS_HANDLER_MISSING,
  JOBS_INVALID,
  JOBS_INVALID_PAYLOAD,
  JOBS_WORKER_LOST,
  JobsError,
} from "./errors.ts";
import {
  retryDelay,
  type EnqueueOptions,
  type JobDriver,
  type JobHandler,
  type JobRecord,
} from "./record.ts";

export interface JobsOptions {
  readonly driver: JobDriver;
  readonly clock?: Clock;
  /** How often the worker looks for due work. Default 1000. */
  readonly intervalMs?: number;
  /** Base retry delay in milliseconds. Default 50. */
  readonly baseDelayMs?: number;
  /** Gets every failed attempt of a job and every failure of the worker. Default `console.error`. */
  readonly onError?: (error: unknown) => void;
}

const MINUTE_MS = 60_000;

/** A worker renews its lease while the job runs, so only a worker that stopped loses the job. */
const LEASE_MS = 60_000;

interface CronJob {
  readonly expression: string;
  readonly name: string;
  readonly payload: unknown;
  /** The same in every process, and different for two schedules of one name. */
  readonly id: string;
  /** The last minute that was compared with the expression. */
  checked: number;
}

/**
 * Enqueues work and runs it while the caller keeps the timer alive.
 * The job body stays in the application: register it with `handle`.
 */
export class Jobs {
  private readonly driver: JobDriver;
  private readonly clock: Clock;
  private readonly intervalMs: number;
  private readonly baseDelayMs: number;
  private readonly onError: (error: unknown) => void;
  private readonly handlers = new Map<string, JobHandler>();
  private readonly crons: CronJob[] = [];
  private working = false;
  private stopping = false;

  constructor(options: JobsOptions) {
    if (options.driver === undefined || typeof options.driver.put !== "function") {
      throw new JobsError(JOBS_INVALID, "A job driver is required.");
    }
    const intervalMs = options.intervalMs ?? 1000;
    const baseDelayMs = options.baseDelayMs ?? 50;
    if (!Number.isInteger(intervalMs) || intervalMs < 1) {
      throw new JobsError(JOBS_INVALID, "intervalMs must be a positive integer.");
    }
    if (!Number.isInteger(baseDelayMs) || baseDelayMs < 0) {
      throw new JobsError(JOBS_INVALID, "baseDelayMs must be a non-negative integer.");
    }
    this.driver = options.driver;
    this.clock = options.clock ?? systemClock();
    this.intervalMs = intervalMs;
    this.baseDelayMs = baseDelayMs;
    this.onError = options.onError ?? ((error) => console.error(error));
  }

  /** A job can run more than once: a worker that stops before the job ends leaves it to the next. */
  handle(name: string, handler: JobHandler): void {
    if (name.trim() === "") throw new JobsError(JOBS_INVALID, "Job name is required.");
    this.handlers.set(name, handler);
  }

  async enqueue(
    name: string,
    payload: unknown,
    options: EnqueueOptions = {},
  ): Promise<{ id: string }> {
    if (name.trim() === "") throw new JobsError(JOBS_INVALID, "Job name is required.");
    if (options.idempotencyKey !== undefined && options.idempotencyKey.trim() === "") {
      throw new JobsError(JOBS_INVALID, "Idempotency key must not be empty.");
    }
    const maxAttempts = options.maxAttempts ?? 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new JobsError(JOBS_INVALID, "maxAttempts must be a positive integer.");
    }
    const runAt = options.runAt ?? this.clock.now();
    if (!Number.isFinite(runAt))
      throw new JobsError(JOBS_INVALID, "runAt must be a finite number.");
    const job = await this.driver.put({
      id: randomUUID(),
      name,
      payload: jsonPayload(payload),
      idempotencyKey: options.idempotencyKey,
      attempts: 0,
      maxAttempts,
      runAt,
      status: "pending",
    });
    return { id: job.id };
  }

  /** Enqueues `name` while this process is alive, on the minutes `expression` matches. */
  schedule(expression: string, name: string, payload: unknown): void {
    if (name.trim() === "") throw new JobsError(JOBS_INVALID, "Job name is required.");
    parseCron(expression);
    const json = jsonPayload(payload);
    const id = createHash("sha256")
      .update(JSON.stringify([expression, json]))
      .digest("base64url");
    this.crons.push({
      expression,
      name,
      payload: json,
      id,
      checked: Math.floor(this.clock.now() / MINUTE_MS) - 1,
    });
  }

  /**
   * Prepares the job storage and starts the worker. The returned function stops the worker and
   * waits for the running job. Cron does not survive the caller's lifetime.
   */
  async start(): Promise<() => Promise<void>> {
    await this.driver.setup();
    const ticks = new Set<Promise<unknown>>();
    const stop = this.clock.every(this.intervalMs, () => {
      const tick = this.tick()
        .catch((error: unknown) => {
          this.onError(error);
        })
        .finally(() => ticks.delete(tick));
      ticks.add(tick);
    });
    return async () => {
      stop();
      this.stopping = true;
      await Promise.all(ticks);
      this.stopping = false;
    };
  }

  async tick(): Promise<void> {
    await this.enqueueDueCrons();
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const ran = await this.runOne();
        if (!ran) break;
      }
    } finally {
      this.working = false;
    }
  }

  /** A schedule that was due more than once since the last check runs once. */
  private async enqueueDueCrons(): Promise<void> {
    const now = Math.floor(this.clock.now() / MINUTE_MS);
    for (const cron of this.crons) {
      let due = now;
      while (due > cron.checked && !cronMatches(cron.expression, new Date(due * MINUTE_MS)))
        due -= 1;
      if (due > cron.checked) {
        await this.enqueue(cron.name, cron.payload, { idempotencyKey: `cron:${cron.id}:${due}` });
      }
      cron.checked = now;
    }
  }

  private async runOne(): Promise<boolean> {
    if (this.stopping) return false;
    const now = this.clock.now();
    const job = await this.driver.claim(now, now + LEASE_MS);
    if (job === undefined) return false;
    const stopRenewing = this.clock.every(LEASE_MS / 3, () => {
      this.driver.renew(job, this.clock.now() + LEASE_MS).catch((error: unknown) => {
        this.onError(error);
      });
    });
    try {
      const handler = this.handlers.get(job.name);
      if (job.attempts > job.maxAttempts) {
        throw new JobsError(
          JOBS_WORKER_LOST,
          `The worker of job "${job.name}" stopped during its last attempt.`,
        );
      }
      if (handler === undefined) {
        throw new JobsError(JOBS_HANDLER_MISSING, `Job "${job.name}" has no handler.`);
      }
      await handler(job.payload);
      await this.driver.complete(job);
    } catch (error) {
      await this.fail(job, error);
    } finally {
      stopRenewing();
    }
    return true;
  }

  private async fail(job: JobRecord, error: unknown): Promise<void> {
    this.onError(error);
    const message = error instanceof Error ? error.message : "Job failed.";
    if (job.attempts >= job.maxAttempts) {
      await this.driver.dead(job, message);
      return;
    }
    await this.driver.reschedule(
      job,
      this.clock.now() + retryDelay(job.attempts, this.baseDelayMs),
      message,
    );
  }
}

function jsonPayload(payload: unknown): unknown {
  try {
    const encoded = JSON.stringify(payload);
    if (typeof encoded !== "string") {
      throw new JobsError(JOBS_INVALID_PAYLOAD, "Job payload must be JSON.");
    }
    return JSON.parse(encoded);
  } catch (error) {
    if (error instanceof JobsError) throw error;
    throw new JobsError(JOBS_INVALID_PAYLOAD, "Job payload must be JSON.", { cause: error });
  }
}
