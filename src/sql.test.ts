import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { JOBS_QUERY_FAILED } from "./errors.ts";
import { Jobs } from "./jobs.ts";
import { memoryDriver } from "./memory.ts";
import type { JobDriver, JobRecord } from "./record.ts";
import { sqlDriver, type QueryFn } from "./sql.ts";

const base: JobRecord = {
  id: "job-1",
  name: "send",
  payload: { n: 1 },
  attempts: 0,
  maxAttempts: 3,
  runAt: 10,
  status: "pending",
};

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "job-1",
    name: "send",
    payload: '{"n":1}',
    idempotency_key: "k",
    attempts: "2",
    max_attempts: 3,
    run_at: "10",
    status: "pending",
    last_error: "boom",
    ...overrides,
  };
}

const databases: readonly [string, () => QueryFn][] = [
  [
    "Postgres",
    () => {
      const client = new PGlite();
      return async (statement, params = []) =>
        (await client.query<Record<string, unknown>>(statement, [...params])).rows;
    },
  ],
  [
    "SQLite",
    () => {
      const database = new DatabaseSync(":memory:");
      return async (statement, params = []) =>
        database
          .prepare(statement.replaceAll("$", "?"))
          .all(...(params as readonly SQLInputValue[]));
    },
  ],
];

describe.each(databases)("jobs in %s", (_name, connect) => {
  function setup(query = connect()) {
    const time = { at: Date.UTC(2024, 0, 1, 8, 30) };
    const errors: unknown[] = [];
    const worker = () =>
      new Jobs({
        driver: sqlDriver(query),
        clock: { now: () => time.at, every: () => () => {} },
        baseDelayMs: 0,
        onError: (error) => errors.push(error),
      });
    return { query, time, errors, worker };
  }

  it("stores, deduplicates, retries, and finishes jobs", async () => {
    const { query, worker } = setup();
    const jobs = worker();
    let fails = 0;
    jobs.handle("send", () => {
      fails += 1;
      if (fails === 1) throw new Error("later");
    });
    const first = await jobs.enqueue("send", { n: 1 }, { idempotencyKey: "once", maxAttempts: 2 });
    expect((await jobs.enqueue("send", { n: 2 }, { idempotencyKey: "once" })).id).toBe(first.id);
    await jobs.tick();
    expect(fails).toBe(2);
    jobs.handle("once", () => {
      throw new Error("stop");
    });
    await jobs.enqueue("once", { n: 3 }, { maxAttempts: 1 });
    await jobs.tick();
    const stored = await query("SELECT status FROM vibe_jobs");
    expect(stored.map((item) => item.status).sort()).toEqual(["dead", "done"]);
  });

  it("keeps the same idempotency key of two job names apart", async () => {
    const jobs = setup().worker();
    const ran: string[] = [];
    for (const name of ["charge", "receipt"]) jobs.handle(name, () => void ran.push(name));
    const charge = await jobs.enqueue("charge", {}, { idempotencyKey: "order-1" });
    const receipt = await jobs.enqueue("receipt", {}, { idempotencyKey: "order-1" });
    expect(receipt.id).not.toBe(charge.id);
    await jobs.tick();
    expect(ran.sort()).toEqual(["charge", "receipt"]);
  });

  it("runs the job of a dead worker again, and ignores what that worker still reports", async () => {
    const { query, time, worker } = setup();
    const lost = worker();
    const slow = Promise.withResolvers<void>();
    lost.handle("send", () => slow.promise);
    await lost.enqueue("send", { n: 1 });
    const tick = lost.tick();
    const status = async () => (await query("SELECT status FROM vibe_jobs"))[0]?.status;
    await expect.poll(status).toBe("running");

    const next = worker();
    const ran: unknown[] = [];
    const running = Promise.withResolvers<void>();
    next.handle("send", async (payload) => {
      ran.push(payload);
      await running.promise;
    });
    time.at += 59_999;
    await next.tick();
    expect(ran).toEqual([]);
    time.at += 1;
    const retry = next.tick();
    await expect.poll(() => ran).toEqual([{ n: 1 }]);
    slow.reject(new Error("late"));
    await tick;
    expect(await status()).toBe("running");
    running.resolve();
    await retry;
    expect(await status()).toBe("done");
  });

  it("keeps two schedules of one name apart, and one schedule of two workers together", async () => {
    const { query, worker } = setup();
    const workers = [worker(), worker()];
    for (const jobs of workers) {
      jobs.handle("report", () => {});
      jobs.schedule("30 8 * * *", "report", { team: "a" });
      jobs.schedule("30 8 * * *", "report", { team: "b" });
      jobs.schedule("* * * * *", "report", { team: "a" });
      await jobs.tick();
    }
    const stored = await query("SELECT payload FROM vibe_jobs");
    expect(stored.map((item) => item.payload).sort()).toEqual([
      '{"team":"a"}',
      '{"team":"a"}',
      '{"team":"b"}',
    ]);
  });
});

it.each<[string, () => JobDriver]>([
  ["memory", memoryDriver],
  ...databases.map(([name, connect]): [string, () => JobDriver] => [
    name,
    () => sqlDriver(connect()),
  ]),
])("changes a job only for the worker that holds it (%s)", async (_name, create) => {
  const driver = create();
  await driver.put(base);
  const first = await driver.claim(10, 20);
  if (first === undefined) throw new Error("nothing claimed");
  await driver.renew(first, 30);
  expect(await driver.claim(20, 40)).toBeUndefined();
  const second = await driver.claim(30, 40);
  if (second === undefined) throw new Error("nothing claimed again");
  expect(second.attempts).toBe(2);
  await driver.renew(first, 99);
  await driver.complete(first);
  await driver.dead(first, "late");
  await driver.reschedule(first, 1, "late");
  await driver.reschedule(second, 35, "again");
  await driver.renew(second, 99);
  const third = await driver.claim(35, 50);
  if (third === undefined) throw new Error("nothing claimed after the retry");
  expect(third).toMatchObject({ attempts: 3, lastError: "again" });
  await driver.dead(third, "stop");
  await driver.complete(third);
  expect(await driver.claim(99, 100)).toBeUndefined();
});

it("prepares the storage when another server creates it at the same moment", async () => {
  const lost = new Set<string>();
  const driver = sqlDriver(async (statement) => {
    if (statement.startsWith("CREATE") && !lost.has(statement)) {
      lost.add(statement);
      throw new Error("duplicate key value violates unique constraint");
    }
    return [];
  });
  await driver.setup();
  expect(lost.size).toBe(2);
});

it("maps driver failures and bad rows", async () => {
  let mode = "setup-fail";
  let claimRow = row();
  const inserted: unknown[][] = [];
  const query: QueryFn = async (statement, params) => {
    if (mode === "setup-fail" || mode === "query-fail") throw new Error("offline");
    if (statement.startsWith("CREATE")) return [];
    if (statement.startsWith("SELECT")) {
      if (mode === "existing" || mode === "recover") return [row()];
      return [];
    }
    if (statement.startsWith("INSERT")) {
      if (mode === "duplicate-code" || mode === "duplicate-message" || mode === "duplicate-miss") {
        const current = mode;
        if (current !== "duplicate-miss") mode = "recover";
        if (current === "duplicate-message") throw new Error("unique constraint vibe_jobs");
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }
      if (mode === "insert-string") throw "nope";
      if (mode === "insert-null") throw null;
      if (mode === "insert-object") throw { code: "999" };
      if (mode === "insert-error") throw new Error("connection lost");
      inserted.push([...(params ?? [])]);
      return [];
    }
    if (statement.includes("RETURNING")) return mode === "claim" ? [claimRow] : [];
    return [];
  };
  const driver = sqlDriver(query);
  await expect(driver.setup()).rejects.toMatchObject({ code: JOBS_QUERY_FAILED });
  mode = "ok";
  await driver.setup();
  await driver.setup();
  mode = "with-key";
  expect((await driver.put({ ...base, idempotencyKey: "k" })).id).toBe("job-1");
  expect(inserted[0]?.[3]).toBe("k");
  expect(inserted[0]?.[8]).toBeNull();
  mode = "existing";
  expect((await driver.put({ ...base, id: "other", idempotencyKey: "k" })).status).toBe("pending");
  mode = "duplicate-code";
  expect((await driver.put({ ...base, idempotencyKey: "k" })).idempotencyKey).toBe("k");
  mode = "duplicate-message";
  expect((await driver.put({ ...base, idempotencyKey: "k" })).name).toBe("send");
  mode = "duplicate-miss";
  await expect(driver.put({ ...base, idempotencyKey: "k" })).rejects.toMatchObject({
    code: JOBS_QUERY_FAILED,
  });
  mode = "insert-error";
  await expect(driver.put({ ...base, idempotencyKey: "k" })).rejects.toMatchObject({
    code: JOBS_QUERY_FAILED,
  });
  mode = "insert-error";
  await expect(driver.put(base)).rejects.toMatchObject({ code: JOBS_QUERY_FAILED });
  for (const failing of ["insert-string", "insert-null", "insert-object"] as const) {
    mode = failing;
    await expect(driver.put({ ...base, idempotencyKey: "k" })).rejects.toMatchObject({
      code: JOBS_QUERY_FAILED,
    });
  }
  mode = "with-error";
  await driver.put({ ...base, lastError: "boom" });
  expect(inserted.at(-1)?.[8]).toBe("boom");
  mode = "ok";
  await driver.put(base);
  expect(inserted.at(-1)?.[3]).toBeNull();
  mode = "query-fail";
  await expect(driver.claim(10, 20)).rejects.toMatchObject({ code: JOBS_QUERY_FAILED });
  mode = "claim";
  for (const status of ["pending", "running", "done", "dead"] as const) {
    claimRow = row({ status });
    expect((await driver.claim(10, 20))?.status).toBe(status);
  }
  claimRow = row({ attempts: 4, idempotency_key: null, last_error: null, status: "running" });
  const mapped = await driver.claim(10, 20);
  expect(mapped?.attempts).toBe(4);
  expect(mapped?.idempotencyKey).toBeUndefined();
  expect(mapped?.lastError).toBeUndefined();
  claimRow = row({ attempts: "nope" });
  await expect(driver.claim(10, 20)).rejects.toMatchObject({ code: JOBS_QUERY_FAILED });
  claimRow = row({ attempts: Number.POSITIVE_INFINITY });
  await expect(driver.claim(10, 20)).rejects.toMatchObject({ code: JOBS_QUERY_FAILED });
  for (const bad of [
    row({ attempts: "  " }),
    row({ id: "" }),
    row({ payload: "{" }),
    row({ payload: 1 }),
    row({ status: "nope" }),
    row({ name: 1 }),
  ]) {
    claimRow = bad;
    await expect(driver.claim(10, 20)).rejects.toMatchObject({ code: JOBS_QUERY_FAILED });
  }
  mode = "ok";
  expect(await driver.claim(10, 20)).toBeUndefined();
});
