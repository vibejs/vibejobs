import { JsonLogger, Module, inject, token } from "@usevibejs/server";
import { VibeFactory } from "@usevibejs/server";
import { describe, expect, it, vi } from "vitest";
import type { Clock } from "./clock.ts";
import {
  JOBS_HANDLER_MISSING,
  JOBS_INVALID,
  JOBS_INVALID_PAYLOAD,
  JOBS_WORKER_LOST,
  JobsError,
} from "./errors.ts";
import { Jobs } from "./jobs.ts";
import { memoryDriver } from "./memory.ts";
import { JOBS, JobsModule } from "./module.ts";
import { retryDelay, type JobDriver } from "./index.ts";

function clock(start = Date.UTC(2024, 0, 1, 8, 30)): Clock & { at: number; fire: () => void } {
  const timers = new Set<() => void>();
  const state = {
    at: start,
    now: () => state.at,
    every(_ms: number, callback: () => void) {
      timers.add(callback);
      return () => {
        timers.delete(callback);
      };
    },
    fire() {
      for (const timer of [...timers]) timer();
    },
  };
  return state;
}

function jobs(
  options: { baseDelayMs?: number; onError?: (error: unknown) => void; driver?: JobDriver } = {},
) {
  const time = clock();
  const runner = new Jobs({
    driver: options.driver ?? memoryDriver(),
    clock: time,
    intervalMs: 25,
    baseDelayMs: options.baseDelayMs ?? 0,
    onError: options.onError ?? (() => {}),
  });
  return { runner, time };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Jobs", () => {
  it("runs due work, deduplicates a key, and retries until the job is dead", async () => {
    const { runner, time } = jobs();
    const seen: unknown[] = [];
    let fails = 0;
    runner.handle("send", (payload) => {
      seen.push(payload);
      fails += 1;
      if (fails < 2) throw new Error("later");
    });
    const first = await runner.enqueue(
      "send",
      { n: 1 },
      { idempotencyKey: "once", maxAttempts: 2 },
    );
    const second = await runner.enqueue("send", { n: 1 }, { idempotencyKey: "once" });
    expect(second.id).toBe(first.id);
    await runner.tick();
    expect(seen).toEqual([{ n: 1 }, { n: 1 }]);
    let nested = false;
    runner.handle("nested", async () => {
      await runner.tick();
      nested = true;
      throw 1;
    });
    await runner.enqueue("nested", { ok: true }, { maxAttempts: 1 });
    await runner.tick();
    expect(nested).toBe(true);
    await runner.enqueue("missing", {});
    await runner.tick();
    expect(retryDelay(1, 50)).toBe(50);
    expect(retryDelay(0, 50)).toBe(50);
    expect(retryDelay(9, 50)).toBe(50 * 2 ** 7);
    expect(time.at).toBeGreaterThan(0);
  });

  it("enqueues cron work once per matching minute and stops with the server", async () => {
    const time = clock();
    let runs = 0;
    @Module({
      imports: [
        JobsModule.forRoot({ driver: memoryDriver(), clock: time, intervalMs: 10, baseDelayMs: 0 }),
      ],
    })
    class AppModule {}
    const app = await VibeFactory.create(AppModule, {
      logger: new JsonLogger({ level: "silent" }),
    });
    const queue = app.get(JOBS);
    queue.handle("beat", () => {
      runs += 1;
    });
    queue.schedule("* * * * *", "beat", { ok: true });
    queue.schedule("0 0 1 1 0", "beat", { ok: false });
    time.fire();
    await flush();
    expect(runs).toBe(1);
    time.fire();
    await flush();
    expect(runs).toBe(1);
    time.at += 60_000;
    time.fire();
    await flush();
    expect(runs).toBe(2);
    await app.close();
    time.fire();
    await flush();
    expect(runs).toBe(2);
  });

  it("rejects bad names, payloads, and timing", async () => {
    const { runner } = jobs();
    expect(() => runner.handle("  ", () => {})).toThrow(
      expect.objectContaining({ code: JOBS_INVALID }),
    );
    await expect(runner.enqueue("  ", {})).rejects.toMatchObject({ code: JOBS_INVALID });
    await expect(runner.enqueue("send", {}, { idempotencyKey: "  " })).rejects.toMatchObject({
      code: JOBS_INVALID,
    });
    await expect(runner.enqueue("send", {}, { maxAttempts: 0 })).rejects.toMatchObject({
      code: JOBS_INVALID,
    });
    await expect(runner.enqueue("send", {}, { maxAttempts: 1.5 })).rejects.toMatchObject({
      code: JOBS_INVALID,
    });
    await expect(runner.enqueue("send", {}, { runAt: Number.NaN })).rejects.toMatchObject({
      code: JOBS_INVALID,
    });
    await expect(runner.enqueue("send", undefined)).rejects.toMatchObject({
      code: JOBS_INVALID_PAYLOAD,
    });
    const circular: { self?: object } = {};
    circular.self = circular;
    await expect(runner.enqueue("send", circular)).rejects.toMatchObject({
      code: JOBS_INVALID_PAYLOAD,
    });
    await expect(runner.enqueue("send", () => 1)).rejects.toMatchObject({
      code: JOBS_INVALID_PAYLOAD,
    });
    expect(() => runner.schedule("* * *", "send", {})).toThrow(
      expect.objectContaining({ code: "JOBS_INVALID_CRON" }),
    );
    expect(() => runner.schedule("nope * * * *", "  ", {})).toThrow(
      expect.objectContaining({ code: JOBS_INVALID }),
    );
    expect(() => runner.schedule("* * * * *", "send", undefined)).toThrow(
      expect.objectContaining({ code: JOBS_INVALID_PAYLOAD }),
    );
    expect(() => new Jobs({ driver: memoryDriver(), intervalMs: 0 })).toThrow(
      expect.objectContaining({ code: JOBS_INVALID }),
    );
    expect(() => new Jobs({ driver: memoryDriver(), baseDelayMs: -1 })).toThrow(
      expect.objectContaining({ code: JOBS_INVALID }),
    );
    expect(() => new Jobs({ driver: memoryDriver(), intervalMs: 1.2 })).toThrow(
      expect.objectContaining({ code: JOBS_INVALID }),
    );
    const defaults = new Jobs({ driver: memoryDriver() });
    await defaults.enqueue("send", { ok: true });
    expect(String(new JobsError(JOBS_HANDLER_MISSING, "x"))).toBe(
      "JobsError: [JOBS_HANDLER_MISSING] x",
    );
    expect(() => new Jobs({ driver: undefined as never })).toThrow(
      expect.objectContaining({ code: JOBS_INVALID }),
    );
    expect(() => new Jobs({ driver: { put: "no" } as never })).toThrow(/driver/);
  });

  it("does not start when forRoot() is missing", async () => {
    @Module({ imports: [JobsModule] })
    class AppModule {}
    await expect(
      VibeFactory.create(AppModule, { logger: new JsonLogger({ level: "silent" }) }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/9311$/) });
  });

  it("reads the module options when the server starts", async () => {
    const DRIVER = token<JobDriver>("DRIVER");
    @Module({ providers: [{ provide: DRIVER, useFactory: memoryDriver }], exports: [DRIVER] })
    class StorageModule {}
    let reads = 0;
    const jobsModule = JobsModule.forRoot(() => {
      reads += 1;
      return { driver: inject(DRIVER) };
    });
    @Module({ imports: [{ module: StorageModule, global: true }, jobsModule] })
    class AppModule {}
    expect(reads).toBe(0);
    const app = await VibeFactory.create(AppModule, {
      logger: new JsonLogger({ level: "silent" }),
    });
    expect(reads).toBe(1);
    expect(app.get(JOBS)).toBeInstanceOf(Jobs);
    await app.close();
  });

  it("reports a worker failure to onError, or to the console by default", async () => {
    const errors: unknown[] = [];
    const broken: JobDriver = {
      ...memoryDriver(),
      async claim() {
        throw new Error("claim");
      },
    };
    const custom = jobs({ driver: broken, onError: (error) => errors.push(error) });
    await custom.runner.start();
    custom.time.fire();
    await flush();
    expect(errors).toEqual([expect.objectContaining({ message: "claim" })]);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const time = clock();
    await new Jobs({ driver: broken, clock: time }).start();
    time.fire();
    await flush();
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "claim" }));
    log.mockRestore();
  });

  it("reports a job without a handler at every attempt", async () => {
    const errors: unknown[] = [];
    const { runner } = jobs({ onError: (error) => errors.push(error) });
    await runner.enqueue("sned", {}, { maxAttempts: 2 });
    await runner.tick();
    const missing = expect.objectContaining({
      code: JOBS_HANDLER_MISSING,
      message: '[JOBS_HANDLER_MISSING] Job "sned" has no handler.',
    });
    expect(errors).toEqual([missing, missing]);
  });

  it("holds a long job, and gives it up when its worker is lost during the last attempt", async () => {
    const driver = memoryDriver();
    const time = clock();
    const errors: unknown[] = [];
    const worker = () => new Jobs({ driver, clock: time, onError: (error) => errors.push(error) });
    const ran: string[] = [];
    const long = worker();
    long.handle("send", () => {
      ran.push("long");
      return new Promise(() => {});
    });
    await long.enqueue("send", {}, { maxAttempts: 1 });
    void long.tick();
    await flush();
    const other = worker();
    other.handle("send", () => void ran.push("other"));
    for (let i = 0; i < 6; i += 1) {
      time.at += 20_000;
      time.fire();
      await other.tick();
    }
    expect(ran).toEqual(["long"]);
    time.at += 60_000;
    await other.tick();
    expect(ran).toEqual(["long"]);
    expect(errors).toEqual([expect.objectContaining({ code: JOBS_WORKER_LOST })]);
    time.at += 60_000;
    await other.tick();
    expect(errors).toHaveLength(1);
  });

  it("reports a lease that it cannot renew", async () => {
    const errors: unknown[] = [];
    const driver: JobDriver = {
      ...memoryDriver(),
      async renew() {
        throw new Error("renew");
      },
    };
    const { runner, time } = jobs({ driver, onError: (error) => errors.push(error) });
    const work = Promise.withResolvers<void>();
    runner.handle("send", () => work.promise);
    await runner.enqueue("send", {});
    const tick = runner.tick();
    await flush();
    time.fire();
    work.resolve();
    await tick;
    expect(errors).toEqual([expect.objectContaining({ message: "renew" })]);
  });

  it("enqueues cron work while a job runs, and once for the minutes that it could not check", async () => {
    const { runner, time } = jobs();
    let beats = 0;
    const work = Promise.withResolvers<void>();
    runner.handle("beat", () => void (beats += 1));
    runner.handle("long", () => work.promise);
    await runner.enqueue("long", {});
    const long = runner.tick();
    await flush();
    runner.schedule("31 8 * * *", "beat", {});
    time.at += 60_000;
    await runner.tick();
    time.at += 60_000;
    await runner.tick();
    expect(beats).toBe(0);
    work.resolve();
    await long;
    expect(beats).toBe(1);

    runner.schedule("*/2 * * * *", "beat", {});
    await runner.tick();
    expect(beats).toBe(2);
    time.at += 5 * 60_000;
    await runner.tick();
    expect(beats).toBe(3);
  });

  it("enqueues cron work later when the storage failed in its minute", async () => {
    const driver = memoryDriver();
    let offline = true;
    const { runner, time } = jobs({
      driver: {
        ...driver,
        async put(job) {
          if (offline) throw new Error("offline");
          return driver.put(job);
        },
      },
    });
    let beats = 0;
    runner.handle("beat", () => void (beats += 1));
    runner.schedule("30 8 * * *", "beat", {});
    await expect(runner.tick()).rejects.toThrow("offline");
    offline = false;
    time.at += 60_000;
    await runner.tick();
    await runner.tick();
    expect(beats).toBe(1);
  });

  it("finishes the running job on shutdown and starts no other", async () => {
    const time = clock();
    @Module({ imports: [JobsModule.forRoot({ driver: memoryDriver(), clock: time })] })
    class AppModule {}
    const app = await VibeFactory.create(AppModule, {
      logger: new JsonLogger({ level: "silent" }),
    });
    const queue = app.get(JOBS);
    const work = Promise.withResolvers<void>();
    const steps: string[] = [];
    queue.handle("send", async () => {
      steps.push("started");
      await work.promise;
      steps.push("finished");
    });
    await queue.enqueue("send", {});
    await queue.enqueue("send", {});
    time.fire();
    await flush();
    const closed = app.close().then(() => steps.push("closed"));
    await flush();
    expect(steps).toEqual(["started"]);
    work.resolve();
    await closed;
    expect(steps).toEqual(["started", "finished", "closed"]);
  });

  it("does not start the server when the job storage cannot be prepared", async () => {
    const driver: JobDriver = {
      ...memoryDriver(),
      async setup() {
        throw new Error("no storage");
      },
    };
    @Module({ imports: [JobsModule.forRoot({ driver })] })
    class AppModule {}
    await expect(
      VibeFactory.create(AppModule, { logger: new JsonLogger({ level: "silent" }) }),
    ).rejects.toThrow("no storage");
  });
});
