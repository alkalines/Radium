import { beforeAll, describe, expect, test } from "bun:test";
import type { MachineMetricSnapshot } from "contracts/worker/metrics";
import { WORKER_MACHINE_METRICS_MAX_CORES } from "contracts/worker/metrics";
import { eq, sql } from "drizzle-orm";

import { notifications } from "observability/db/schema/notifications";
import { workerMetricSamples } from "agent-runtime/db/schema/metrics";
import {
  pruneMachineMetrics,
  WORKER_METRIC_SAMPLE_RETENTION_MS,
  WORKER_METRIC_SAMPLES_PER_WORKER_MAX,
} from "agent-runtime/workers/metrics";
import type { Services } from "../http/services";
import { getTestServices } from "../test/auth";
import { keyedTeam } from "../test/chats";
import { enroll } from "../test/workers";

let services: Services;

beforeAll(async () => {
  services = await getTestServices();
});

/** A bounded snapshot for `workerId` with every section measured, sampled at `observedAt`. */
function snapshot(workerId: string, observedAt: number): MachineMetricSnapshot {
  return {
    workerId,
    observedAt,
    cpu: {
      available: true,
      utilizationPercent: 42,
      perCorePercent: [10, 20],
      coresTotal: 2,
      coresTruncated: false,
    },
    memory: { available: true, totalBytes: 16_000, usedBytes: 6_000, availableBytes: 9_000 },
    disk: {
      available: true,
      readBytesPerSecond: 1_000,
      writeBytesPerSecond: 2_000,
      mounts: [{ mountPoint: "/", totalBytes: 100_000, freeBytes: 40_000 }],
      mountsTruncated: false,
    },
    gpu: {
      available: true,
      devices: [
        {
          index: 0,
          vendor: "NVIDIA",
          model: "Test GPU",
          utilizationPercent: 55,
          vramUsedBytes: 3_000,
          vramTotalBytes: 8_000,
        },
      ],
    },
  };
}

/** The standard snapshot with CPU aggregate utilization replaced (band/alert tests). */
function snapshotWithCpu(
  workerId: string,
  observedAt: number,
  utilizationPercent: number,
): MachineMetricSnapshot {
  const base = snapshot(workerId, observedAt);
  if (!base.cpu.available) throw new Error("Expected an available CPU section");
  return { ...base, cpu: { ...base.cpu, utilizationPercent } };
}

/** Worker-load notification rows for one user, oldest first. */
async function loadNotifications(userId: string) {
  const rows = await services.ports.db
    .select()
    .from(notifications)
    .where(eq(notifications.userId, userId))
    .orderBy(notifications.createdAt);
  return rows.filter((row) => row.kind === "worker_high_load");
}

/** A keyed team with a plain enrolled Worker (metrics need no pairing or certification). */
async function metricsTeam() {
  const setup = await keyedTeam();
  const worker = await enroll(setup);
  return { setup, worker };
}

describe("worker machine metrics reports", () => {
  test("report stores latest and history; owner reads them fresh", async () => {
    const { setup, worker } = await metricsTeam();
    const now = Date.now();
    await worker.caller.worker.machineMetrics.report(snapshot(worker.id, now - 20_000));
    await worker.caller.worker.machineMetrics.report(snapshot(worker.id, now));

    const cached = await services.ports.kv.get(`worker:machine-metrics:${worker.id}`);
    if (!cached) throw new Error("Expected the latest snapshot in Valkey");
    expect(JSON.parse(cached)).toMatchObject({ workerId: worker.id, observedAt: now });

    const latest = await setup.owner.caller.workers.machineMetrics.latest({
      workspace: setup.workspace,
      workerId: worker.id,
    });
    expect(latest.stale).toBe(false);
    expect(latest.observedAt).toBe(now);
    expect(latest.snapshot?.gpu).toMatchObject({
      available: true,
      devices: [{ model: "Test GPU", vramUsedBytes: 3_000 }],
    });

    const history = await setup.owner.caller.workers.machineMetrics.history({
      workspace: setup.workspace,
      workerId: worker.id,
    });
    expect(history.map((sample) => sample.observedAt)).toEqual([now, now - 20_000]);
  });

  test("a report naming another Worker is refused and stores nothing", async () => {
    const { setup, worker } = await metricsTeam();
    await expect(
      worker.caller.worker.machineMetrics.report(snapshot(crypto.randomUUID(), Date.now())),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await setup.owner.caller.workers.machineMetrics.latest({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).toEqual({ snapshot: null, observedAt: null, stale: true });
  });

  test("an oversized snapshot is refused and the previous latest remains", async () => {
    const { setup, worker } = await metricsTeam();
    const now = Date.now();
    await worker.caller.worker.machineMetrics.report(snapshot(worker.id, now));
    const swollen = snapshot(worker.id, now + 1_000);
    if (!swollen.cpu.available) throw new Error("Expected an available CPU section");
    swollen.cpu = {
      ...swollen.cpu,
      perCorePercent: Array.from({ length: WORKER_MACHINE_METRICS_MAX_CORES + 1 }, () => 1),
      coresTotal: WORKER_MACHINE_METRICS_MAX_CORES + 1,
      coresTruncated: true,
    };
    await expect(worker.caller.worker.machineMetrics.report(swollen)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    const latest = await setup.owner.caller.workers.machineMetrics.latest({
      workspace: setup.workspace,
      workerId: worker.id,
    });
    expect(latest.observedAt).toBe(now);
  });

  test("implausibly frequent reports are refused by the named rate limit", async () => {
    const { worker } = await metricsTeam();
    const now = Date.now();
    // Burst capacity is 6; the seventh rapid report is refused and stores nothing.
    for (let index = 0; index < 6; index += 1) {
      await worker.caller.worker.machineMetrics.report(snapshot(worker.id, now + index));
    }
    await expect(
      worker.caller.worker.machineMetrics.report(snapshot(worker.id, now + 6)),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    const rows = await services.ports.db
      .select({ id: workerMetricSamples.id })
      .from(workerMetricSamples)
      .where(eq(workerMetricSamples.workerId, worker.id));
    expect(rows).toHaveLength(6);
  });

  test("revocation refuses the next report", async () => {
    const { setup, worker } = await metricsTeam();
    await setup.owner.caller.workers.revoke({ workspace: setup.workspace, workerId: worker.id });
    await expect(
      worker.caller.worker.machineMetrics.report(snapshot(worker.id, Date.now())),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("worker machine metrics reads", () => {
  test("members are refused, strangers and unknown Workers read as not found", async () => {
    const { setup, worker } = await metricsTeam();
    await worker.caller.worker.machineMetrics.report(snapshot(worker.id, Date.now()));
    await expect(
      setup.member.caller.workers.machineMetrics.latest({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      setup.member.caller.workers.machineMetrics.history({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      setup.stranger.caller.workers.machineMetrics.latest({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      setup.owner.caller.workers.machineMetrics.latest({
        workspace: setup.workspace,
        workerId: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("an offline Worker's snapshot stays readable as stale from history", async () => {
    const { setup, worker } = await metricsTeam();
    const observedAt = Date.now() - 10 * 60_000;
    await worker.caller.worker.machineMetrics.report(snapshot(worker.id, observedAt));
    // The Valkey latest cache expires while a Worker is offline; the read must fall back to the
    // newest history row and present it as last-reported, never as live.
    await services.ports.kv.delete(`worker:machine-metrics:${worker.id}`);
    const latest = await setup.owner.caller.workers.machineMetrics.latest({
      workspace: setup.workspace,
      workerId: worker.id,
    });
    expect(latest.stale).toBe(true);
    expect(latest.observedAt).toBe(observedAt);
    expect(latest.snapshot?.memory).toMatchObject({ available: true, usedBytes: 6_000 });
  });

  test("future observedAt clamps to the server clock", async () => {
    const { setup, worker } = await metricsTeam();
    const before = Date.now();
    await worker.caller.worker.machineMetrics.report(snapshot(worker.id, before + 3_600_000));
    const latest = await setup.owner.caller.workers.machineMetrics.latest({
      workspace: setup.workspace,
      workerId: worker.id,
    });
    expect(latest.observedAt).not.toBeNull();
    if (latest.observedAt === null) throw new Error("Expected an observedAt");
    expect(latest.observedAt).toBeGreaterThanOrEqual(before);
    expect(latest.observedAt).toBeLessThanOrEqual(Date.now());
    expect(latest.stale).toBe(false);
  });
});

describe("worker machine metrics high-load notifications", () => {
  test("entering the critical band notifies only the owner, once per episode", async () => {
    const { setup, worker } = await metricsTeam();
    const now = Date.now();
    const report = (index: number, cpu: number) =>
      worker.caller.worker.machineMetrics.report(
        snapshotWithCpu(worker.id, now + index * 20_000, cpu),
      );

    await report(0, 42);
    await report(1, 85); // Elevated band alone never notifies.
    expect(await loadNotifications(setup.owner.id)).toHaveLength(0);

    await report(2, 96); // Entering critical: one owner notification.
    const afterCrossing = await loadNotifications(setup.owner.id);
    expect(afterCrossing).toHaveLength(1);
    expect(afterCrossing[0]).toMatchObject({
      workspaceId: setup.workspace,
      kind: "worker_high_load",
    });
    expect(await loadNotifications(setup.member.id)).toHaveLength(0);

    await report(3, 97); // Staying critical stays silent.
    expect(await loadNotifications(setup.owner.id)).toHaveLength(1);

    await report(4, 40); // Leaving the band re-arms the edge.
    await report(5, 95);
    expect(await loadNotifications(setup.owner.id)).toHaveLength(2);
  });

  test("a first-ever critical snapshot notifies the owner", async () => {
    const { setup, worker } = await metricsTeam();
    await worker.caller.worker.machineMetrics.report(snapshotWithCpu(worker.id, Date.now(), 99));
    expect(await loadNotifications(setup.owner.id)).toHaveLength(1);
  });

  test("a disabled workers category creates no row but the report still stores", async () => {
    const { setup, worker } = await metricsTeam();
    await setup.owner.caller.notifications.setPreference({
      category: "workers",
      enabled: false,
      sound: false,
    });
    const now = Date.now();
    await worker.caller.worker.machineMetrics.report(snapshotWithCpu(worker.id, now, 42));
    await worker.caller.worker.machineMetrics.report(snapshotWithCpu(worker.id, now + 20_000, 96));
    expect(await loadNotifications(setup.owner.id)).toHaveLength(0);
    const latest = await setup.owner.caller.workers.machineMetrics.latest({
      workspace: setup.workspace,
      workerId: worker.id,
    });
    expect(latest.snapshot?.cpu).toMatchObject({ utilizationPercent: 96 });
  });
});

describe("worker machine metrics retention", () => {
  test("prune deletes aged samples and keeps the newest per-Worker bound", async () => {
    const { setup, worker } = await metricsTeam();
    const db = services.ports.db;
    const now = Date.now();
    await db.insert(workerMetricSamples).values([
      {
        id: crypto.randomUUID(),
        workspaceId: setup.workspace,
        workerId: worker.id,
        snapshot: snapshot(worker.id, now - WORKER_METRIC_SAMPLE_RETENTION_MS - 1_000),
        observedAt: new Date(now - WORKER_METRIC_SAMPLE_RETENTION_MS - 1_000),
      },
      {
        id: crypto.randomUUID(),
        workspaceId: setup.workspace,
        workerId: worker.id,
        snapshot: snapshot(worker.id, now - 1_000),
        observedAt: new Date(now - 1_000),
      },
    ]);
    // Seed the count bound in one statement: 20 s apart, all inside the age bound.
    const excess = 5;
    await db.execute(sql`
      insert into worker_metric_samples (id, workspace_id, worker_id, snapshot, observed_at)
      select
        gen_random_uuid()::text,
        ${setup.workspace},
        ${worker.id},
        ${JSON.stringify(snapshot(worker.id, now))}::text::jsonb,
        to_timestamp(${now / 1000} - g * 20)
      from generate_series(1, ${WORKER_METRIC_SAMPLES_PER_WORKER_MAX + excess}) as g
    `);

    const result = await pruneMachineMetrics(db, now);
    expect(result.aged).toBe(1);
    // The manually seeded recent row counts toward the bound, so one extra bulk row is excess.
    expect(result.excess).toBe(excess + 1);

    const [count] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from worker_metric_samples where worker_id = ${worker.id}
    `);
    expect(count?.n).toBe(WORKER_METRIC_SAMPLES_PER_WORKER_MAX);
    // Idempotent: a second run finds nothing aged and keeps the newest samples readable.
    expect(await pruneMachineMetrics(db, now)).toEqual({ aged: 0, excess: 0 });
    const history = await setup.owner.caller.workers.machineMetrics.history({
      workspace: setup.workspace,
      workerId: worker.id,
      limit: 2,
    });
    expect(history).toHaveLength(2);
  });
});
