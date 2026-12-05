import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { jobs } from "../db/schema/jobs";
import { createBunPorts } from "../ports/bun";
import { createNodePorts } from "../ports/node";
import type { Database, Ports } from "../ports/types";
import { migrateTestDatabase } from "../testkit/database";
import { testEnv, uniqueKey } from "../testkit/services";
import { drainJobs, retryDelayMs } from "./drain";
import { enqueue, wakeJobRunners } from "./enqueue";
import { pruneJobs } from "./prune";
import { defineJob } from "./registry";
import { startJobWorker } from "./worker";

const adapters = { bun: createBunPorts, node: createNodePorts };

const payloadSchema = z.object({ n: z.number() });

async function rowOf(db: Database, id: string) {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (!row) throw new Error(`job ${id} does not exist`);
  return row;
}

/** Seconds from the database's now() until `run_at`; negative when already due. */
async function secondsUntilDue(db: Database, id: string): Promise<number> {
  const [row] = await db.execute<{ seconds: number }>(
    sql`select extract(epoch from run_at - now())::float8 as seconds from jobs where id = ${id}`,
  );
  return row?.seconds ?? Number.NaN;
}

async function drainAll(db: Database, options: Parameters<typeof drainJobs>[1] = {}) {
  while (await drainJobs(db, options)) {
    // Keep going while batches come back full.
  }
}

for (const [name, create] of Object.entries(adapters)) {
  describe(`jobs on the ${name} adapter`, () => {
    let ports: Ports;
    let db: Database;
    const types: string[] = [];

    /** A unique job type, so tests sharing the table never run each other's rows. */
    function newType() {
      const type = uniqueKey("job");
      types.push(type);
      return type;
    }

    beforeAll(async () => {
      await migrateTestDatabase();
      ports = await create(testEnv);
      db = ports.db;
    });

    afterEach(async () => {
      await db.delete(jobs).where(inArray(jobs.type, types));
      types.length = 0;
    });

    afterAll(async () => {
      await ports.close();
    });

    test("an enqueue rolled back with its transaction never runs; a committed one runs once", async () => {
      const type = newType();
      const runs: number[] = [];
      defineJob(type, payloadSchema, ({ n }) => void runs.push(n));

      await db
        .transaction(async (tx) => {
          await enqueue(tx, { type, payload: { n: 1 } });
          throw new Error("rollback");
        })
        .catch(() => {});
      const committed = await db.transaction((tx) => enqueue(tx, { type, payload: { n: 2 } }));

      await drainAll(db);
      await drainAll(db);

      expect(runs).toEqual([2]);
      expect(committed).toBeString();
      const row = await rowOf(db, committed!);
      expect(row.state).toBe("done");
      expect(row.attempts).toBe(1);
      expect(row.finishedAt).toBeInstanceOf(Date);
      expect(row.leaseOwner).toBeNull();
    });

    test("enqueue rejects unknown types and invalid payloads", async () => {
      const type = newType();
      defineJob(type, payloadSchema, () => {});

      await expect(
        db.transaction((tx) => enqueue(tx, { type: newType(), payload: {} })),
      ).rejects.toThrow("unknown job type");
      await expect(
        db.transaction((tx) => enqueue(tx, { type, payload: { n: "x" } })),
      ).rejects.toThrow("Invalid payload");
    });

    test("dedupeKey skips a still-queued duplicate but not one enqueued while running", async () => {
      const type = newType();
      const dedupeKey = uniqueKey("dedupe");
      let enqueueWhileRunning: Promise<string | null> | undefined;
      defineJob(type, payloadSchema, () => {
        enqueueWhileRunning = db.transaction((tx) =>
          enqueue(tx, { type, payload: { n: 2 }, dedupeKey }),
        );
      });

      const first = await db.transaction((tx) =>
        enqueue(tx, { type, payload: { n: 1 }, dedupeKey }),
      );
      const duplicate = await db.transaction((tx) =>
        enqueue(tx, { type, payload: { n: 1 }, dedupeKey }),
      );
      expect(first).toBeString();
      expect(duplicate).toBeNull();

      await drainJobs(db);
      expect(await enqueueWhileRunning).toBeString();
    });

    test("concurrent drains from separate connections never run a job twice", async () => {
      const type = newType();
      const seen = new Map<string, number>();
      defineJob(type, payloadSchema, (_payload, { jobId }) => {
        seen.set(jobId, (seen.get(jobId) ?? 0) + 1);
      });

      const other = await create(testEnv);
      try {
        const ids = await db.transaction(async (tx) => {
          const created: string[] = [];
          for (let n = 0; n < 60; n++) {
            created.push((await enqueue(tx, { type, payload: { n } }))!);
          }
          return created;
        });

        await Promise.all([
          drainAll(db, { batchSize: 7 }),
          drainAll(other.db, { batchSize: 5 }),
          drainAll(db, { batchSize: 3 }),
        ]);

        expect(seen.size).toBe(60);
        expect([...seen.values()].every((count) => count === 1)).toBe(true);
        const rows = await db.select({ state: jobs.state }).from(jobs).where(inArray(jobs.id, ids));
        expect(rows.every((row) => row.state === "done")).toBe(true);
      } finally {
        await other.close();
      }
    });

    test("a failing job is retried with backoff, then dead-lettered with its error kept", async () => {
      const type = newType();
      const failures: boolean[] = [];
      defineJob(
        type,
        payloadSchema,
        () => {
          throw new Error("boom");
        },
        { maxAttempts: 3 },
      );
      const id = (await db.transaction((tx) => enqueue(tx, { type, payload: { n: 1 } })))!;
      const onFailure = (failure: { willRetry: boolean }) => void failures.push(failure.willRetry);

      await drainJobs(db, { onFailure });
      let row = await rowOf(db, id);
      expect(row.state).toBe("queued");
      expect(row.attempts).toBe(1);
      expect(row.lastError).toContain("boom");
      // Attempt 1 waits 2.5-5 s.
      const wait = await secondsUntilDue(db, id);
      expect(wait).toBeGreaterThan(2);
      expect(wait).toBeLessThanOrEqual(5);

      // Not yet due: a drain leaves it alone.
      await drainJobs(db, { onFailure });
      expect((await rowOf(db, id)).attempts).toBe(1);

      for (const expectedAttempts of [2, 3]) {
        await db
          .update(jobs)
          .set({ runAt: sql`now()` })
          .where(eq(jobs.id, id));
        await drainJobs(db, { onFailure });
        row = await rowOf(db, id);
        expect(row.attempts).toBe(expectedAttempts);
      }

      expect(row.state).toBe("dead");
      expect(row.lastError).toContain("boom");
      expect(row.finishedAt).toBeInstanceOf(Date);
      expect(failures).toEqual([true, true, false]);

      // Dead jobs are never claimed again.
      await db
        .update(jobs)
        .set({ runAt: sql`now()` })
        .where(eq(jobs.id, id));
      await drainJobs(db);
      expect((await rowOf(db, id)).attempts).toBe(3);
    });

    test("a payload that no longer matches its schema is dead-lettered without retry", async () => {
      const type = newType();
      let ran = false;
      defineJob(type, payloadSchema, () => void (ran = true));
      const id = (await db.transaction((tx) => enqueue(tx, { type, payload: { n: 1 } })))!;
      await db
        .update(jobs)
        .set({ payload: { n: "stale" } })
        .where(eq(jobs.id, id));

      await drainJobs(db);

      const row = await rowOf(db, id);
      expect(ran).toBe(false);
      expect(row.state).toBe("dead");
      expect(row.attempts).toBe(1);
      expect(row.lastError).toContain("no longer matches");
    });

    test("a job without a registered handler fails visibly and is retried", async () => {
      const type = newType();
      const id = (
        await db
          .insert(jobs)
          .values({ id: `${type}:row`, type, payload: {}, maxAttempts: 2 })
          .returning({ id: jobs.id })
      )[0]!.id;

      await drainJobs(db);
      let row = await rowOf(db, id);
      expect(row.state).toBe("queued");
      expect(row.lastError).toContain("No handler is registered");

      await db
        .update(jobs)
        .set({ runAt: sql`now()` })
        .where(eq(jobs.id, id));
      await drainJobs(db);
      row = await rowOf(db, id);
      expect(row.state).toBe("dead");
    });

    test("an expired lease is reclaimed; a live lease is left alone", async () => {
      const type = newType();
      const runs: string[] = [];
      defineJob(
        type,
        payloadSchema,
        (_payload, { attempt }) => void runs.push(`attempt ${attempt}`),
      );
      const id = (await db.transaction((tx) => enqueue(tx, { type, payload: { n: 1 } })))!;

      // A process claimed the job and died: it is running under a lease that is still valid.
      await db
        .update(jobs)
        .set({
          state: "running",
          attempts: 1,
          leaseOwner: "dead-process",
          lockedUntil: sql`now() + interval '1 minute'`,
        })
        .where(eq(jobs.id, id));
      await drainJobs(db);
      expect(runs).toEqual([]);
      expect((await rowOf(db, id)).leaseOwner).toBe("dead-process");

      await db
        .update(jobs)
        .set({ lockedUntil: sql`now() - interval '1 second'` })
        .where(eq(jobs.id, id));
      await drainJobs(db);

      const row = await rowOf(db, id);
      expect(runs).toEqual(["attempt 2"]);
      expect(row.state).toBe("done");
      expect(row.attempts).toBe(2);
    });

    test("a job whose lease expired on its final attempt is dead-lettered, not rerun", async () => {
      const type = newType();
      let ran = false;
      defineJob(type, payloadSchema, () => void (ran = true), { maxAttempts: 2 });
      const id = (await db.transaction((tx) => enqueue(tx, { type, payload: { n: 1 } })))!;
      await db
        .update(jobs)
        .set({
          state: "running",
          attempts: 2,
          leaseOwner: "dead-process",
          lockedUntil: sql`now() - interval '1 second'`,
        })
        .where(eq(jobs.id, id));

      await drainJobs(db);

      const row = await rowOf(db, id);
      expect(ran).toBe(false);
      expect(row.state).toBe("dead");
      expect(row.lastError).toContain("Lease expired");
    });

    test("a run that lost its lease cannot overwrite the new owner's state", async () => {
      const type = newType();
      let id = "";
      defineJob(type, payloadSchema, async () => {
        // Another drain took the job over while this (stalled) run was still going.
        await db.update(jobs).set({ leaseOwner: "new-owner", attempts: 2 }).where(eq(jobs.id, id));
      });
      id = (await db.transaction((tx) => enqueue(tx, { type, payload: { n: 1 } })))!;

      await drainJobs(db);

      const row = await rowOf(db, id);
      expect(row.state).toBe("running");
      expect(row.leaseOwner).toBe("new-owner");
    });

    test("the worker drains promptly on a wake, long before its poll interval", async () => {
      const type = newType();
      const probe = Promise.withResolvers<void>();
      const woken = Promise.withResolvers<number>();
      defineJob(type, payloadSchema, ({ n }) => (n === 0 ? probe.resolve() : woken.resolve(n)));
      await db.transaction((tx) => enqueue(tx, { type, payload: { n: 0 } }));
      const worker = startJobWorker(async () => ports, {
        idleMs: 60_000,
        onError: (error) => woken.reject(error),
      });

      try {
        // The first drain subscribes to wakes before claiming, then the runner idles for a
        // minute: once the probe job it finds has run, only a wake can start the next drain
        // within the test's time limit.
        await probe.promise;
        await db.transaction((tx) => enqueue(tx, { type, payload: { n: 7 } }));
        await wakeJobRunners(ports.bus);

        expect(await woken.promise).toBe(7);
      } finally {
        await worker.stop();
      }
    }, 5_000);
  });
}

describe("jobs without adapter variance", () => {
  let ports: Ports;

  beforeAll(async () => {
    await migrateTestDatabase();
    ports = await createBunPorts(testEnv);
  });

  afterAll(async () => {
    await ports.close();
  });

  test("retry delay doubles per attempt with jitter, and is capped", () => {
    expect(retryDelayMs(1, () => 0)).toBe(2_500);
    expect(retryDelayMs(1, () => 1)).toBe(5_000);
    expect(retryDelayMs(3, () => 1)).toBe(20_000);
    expect(retryDelayMs(30, () => 0)).toBe(1_800_000);
    expect(retryDelayMs(30, () => 1)).toBe(3_600_000);
  });

  test("pruning deletes only finished rows past their retention", async () => {
    const { db } = ports;
    const type = uniqueKey("prune");
    const row = (
      suffix: string,
      state: "queued" | "running" | "done" | "dead",
      age: string | null,
    ) =>
      db.insert(jobs).values({
        id: `${type}:${suffix}`,
        type,
        payload: {},
        maxAttempts: 1,
        state,
        finishedAt: age ? sql`now() - ${age}::interval` : null,
        runAt: sql`now() - interval '90 days'`,
        createdAt: sql`now() - interval '90 days'`,
      });

    await Promise.all([
      row("done-old", "done", "8 days"),
      row("done-new", "done", "1 day"),
      row("dead-old", "dead", "31 days"),
      row("dead-mid", "dead", "10 days"),
      row("queued-old", "queued", null),
      row("running-old", "running", null),
    ]);

    try {
      // Other rows may exist (other suites share the table); only assert on ours.
      const pruned = await pruneJobs(db);
      expect(pruned.done).toBeGreaterThanOrEqual(1);
      expect(pruned.dead).toBeGreaterThanOrEqual(1);

      const left = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.type, type));
      expect(left.map((each) => each.id.slice(type.length + 1)).sort()).toEqual([
        "dead-mid",
        "done-new",
        "queued-old",
        "running-old",
      ]);
    } finally {
      await db.delete(jobs).where(eq(jobs.type, type));
    }
  });
});
