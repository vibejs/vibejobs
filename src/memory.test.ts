import { expect, it } from "vitest";
import { memoryDriver } from "./memory.ts";
import type { JobRecord } from "./record.ts";

function pending(id: string, runAt: number, status: JobRecord["status"] = "pending"): JobRecord {
  return { id, name: "n", payload: { id }, attempts: 0, maxAttempts: 1, runAt, status };
}

it("claims the earliest due job", async () => {
  const driver = memoryDriver();
  await driver.setup();
  await driver.put(pending("b", 2));
  await driver.put(pending("a", 2));
  await driver.put(pending("z", 1));
  await driver.put(pending("c", 1, "done"));
  await driver.put(pending("d", 9));
  const again = await driver.put({ ...pending("e", 20), idempotencyKey: "same" });
  expect((await driver.put({ ...pending("f", 20), idempotencyKey: "same" })).id).toBe(again.id);
  const other = { ...pending("g", 20), name: "other", idempotencyKey: "same" };
  expect((await driver.put(other)).id).toBe("g");
  expect((await driver.claim(2, 30))?.id).toBe("z");
  expect((await driver.claim(2, 30))?.id).toBe("a");
  expect((await driver.claim(2, 30))?.id).toBe("b");
  expect(await driver.claim(2, 30)).toBeUndefined();
  expect((await driver.claim(9, 30))?.id).toBe("d");
});
