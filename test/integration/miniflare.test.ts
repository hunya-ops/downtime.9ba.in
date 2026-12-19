import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, unstable_dev } from "wrangler";
import { listIncidents } from "../../src/db";
import worker from "../../src/index";
import { Env, MAX_BODY_BYTES } from "../../src/types";

const API_KEY = "miniflare-integration-secret-token-123456";

function baseIncident(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    service: `Service ${id}`,
    provider: "Cloudflare",
    category: "云与网络",
    started_at: "2026-05-01T12:00:00Z",
    started_at_precision: "minute",
    recovery_status: "resolved",
    duration_basis: "actual",
    actual_duration_minutes: 30,
    actual_duration_text: "30 分钟",
    downstream_impacts: [
      { service: "Downstream App", provider: "OpenAI", duration_basis: "unknown" }
    ],
    sources: [
      {
        label: "Status Page",
        url: "https://example.com/status",
        type: "status_page"
      }
    ],
    ...overrides
  };
}

function makeInterleavedD1(db: D1Database, onPreSnapshotDone: () => Promise<void>): D1Database {
  const wrap = (stmt: D1PreparedStatement) => stmt;
  return {
    prepare: (q: string) => wrap(db.prepare(q)),
    exec: (q: string) => db.exec(q),
    dump: () => db.dump(),
    withSession: (db as unknown as { withSession?: unknown }).withSession,
    async batch<T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      await onPreSnapshotDone();
      return db.batch<T>(stmts);
    }
  } as unknown as D1Database;
}

describe("Miniflare/workerd real D1 & static assets integration", () => {
  let tempDir: string;
  let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
  let db: D1Database;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "dt-miniflare-"));
    process.env.XDG_CONFIG_HOME = join(tempDir, "xdg");
    proxy = await getPlatformProxy<Env>({
      persist: { path: join(tempDir, "d1-persist") }
    });
    db = proxy.env.DB;

    const m1 = readFileSync(resolve(process.cwd(), "migrations/0001_init.sql"), "utf8");
    const m2 = readFileSync(
      resolve(process.cwd(), "migrations/0002_schema_hardening.sql"),
      "utf8"
    );
    await db.exec(m1.replace(/--.*$/gm, "").replace(/\n/g, " "));
    await db.exec(m2.replace(/--.*$/gm, "").replace(/\n/g, " "));
  });

  afterAll(async () => {
    if (proxy) await proxy.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const makeEnv = (customDb = db): Env => ({
    DB: customDb,
    ASSETS: {
      fetch: async () => new Response("Not Found", { status: 404 })
    } as unknown as Fetcher,
    INGEST_API_KEY: API_KEY
  });

  const callPost = (body: unknown, targetDb = db) =>
    worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      }),
      makeEnv(targetDb)
    );

  it("serializes interleaved concurrent batches (A1/B0 vs A0/B1 never yields A1/B1)", async () => {
    // Seed A0, B0
    const a0 = baseIncident("race-a", { impact_summary: "A0" });
    const b0 = baseIncident("race-b", { impact_summary: "B0" });
    expect((await callPost({ incidents: [a0, b0] })).status).toBe(200);

    // Hold both batch() calls at a barrier so they start simultaneously
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const hookedDb = makeInterleavedD1(db, async () => {
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await barrier;
    });

    const a1 = baseIncident("race-a", { impact_summary: "A1" });
    const b1 = baseIncident("race-b", { impact_summary: "B1" });

    const [r1, r2] = await Promise.all([
      callPost({ incidents: [a1, b0] }, hookedDb),
      callPost({ incidents: [a0, b1] }, hookedDb)
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const rows = (
      await db
        .prepare("SELECT id, impact_summary FROM incidents WHERE id IN ('race-a', 'race-b') ORDER BY id")
        .all<{ id: string; impact_summary: string }>()
    ).results;
    const state = Object.fromEntries(rows.map((r) => [r.id, r.impact_summary]));
    // Serializable result must match either batch 1 last (A1/B0) or batch 2 last (A0/B1)
    expect(
      (state["race-a"] === "A1" && state["race-b"] === "B0") ||
        (state["race-a"] === "A0" && state["race-b"] === "B1")
    ).toBe(true);
  });

  it("serializes concurrent identical PUTs and duplicate DELETEs cleanly", async () => {
    const beforeMeta = await db
      .prepare("SELECT value FROM timeline_meta WHERE key = 'revision'")
      .first<{ value: string }>();
    const startRev = Number(beforeMeta?.value ?? 0);

    const payload = baseIncident("conc-put-1");
    const putReq = () =>
      worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents/conc-put-1", {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(payload)
        }),
        makeEnv()
      );

    const [p1, p2] = await Promise.all([putReq(), putReq()]);
    const pStatuses = [p1.status, p2.status].sort();
    expect(pStatuses).toEqual([200, 201]);

    const afterPutMeta = await db
      .prepare("SELECT value FROM timeline_meta WHERE key = 'revision'")
      .first<{ value: string }>();
    expect(Number(afterPutMeta?.value)).toBe(startRev + 1);

    const delReq = () =>
      worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents/conc-put-1", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_KEY}` }
        }),
        makeEnv()
      );
    const [d1, d2] = await Promise.all([delReq(), delReq()]);
    const dStatuses = [d1.status, d2.status].sort();
    expect(dStatuses).toEqual([200, 404]);

    const afterDelMeta = await db
      .prepare("SELECT value FROM timeline_meta WHERE key = 'revision'")
      .first<{ value: string }>();
    expect(Number(afterDelMeta?.value)).toBe(startRev + 2);
  });

  it("rolls back real D1 batch completely on mid-batch SQL abort", async () => {
    await db.exec(
      "CREATE TRIGGER test_abort_mid_batch BEFORE INSERT ON incidents WHEN NEW.id = 'mf-boom' BEGIN SELECT RAISE(ABORT, 'boom'); END;"
    );
    const before = await db
      .prepare("SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at') ORDER BY key")
      .all<{ key: string; value: string }>();

    const res = await callPost({
      incidents: [
        baseIncident("mf-ok-before-boom", { provider: "RollbackCo" }),
        baseIncident("mf-boom", { provider: "AbortCo" })
      ]
    });
    expect(res.status).toBe(500);

    const after = await db
      .prepare("SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at') ORDER BY key")
      .all<{ key: string; value: string }>();
    expect(after.results).toEqual(before.results);

    const leaked = await db
      .prepare("SELECT id FROM incidents WHERE id = 'mf-ok-before-boom'")
      .all();
    expect(leaked.results).toHaveLength(0);

    const leakedProviders = await db
      .prepare("SELECT * FROM incident_providers WHERE provider IN ('RollbackCo', 'AbortCo')")
      .all();
    expect(leakedProviders.results).toHaveLength(0);

    await db.exec("DROP TRIGGER test_abort_mid_batch;");
  });

  it("handles updating an incident to add/remove a downstream matching its primary provider in real D1", async () => {
    const basePrimary = baseIncident("mf-dup-prov", {
      provider: "Primary",
      downstream_impacts: []
    });
    const put1 = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/mf-dup-prov", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(basePrimary)
      }),
      makeEnv()
    );
    expect(put1.status).toBe(201);

    const updatedWithDup = {
      ...basePrimary,
      downstream_impacts: [
        { service: "Primary Web", provider: "Primary", duration_basis: "unknown" },
        { service: "Secondary Web", provider: "Secondary", duration_basis: "unknown" }
      ]
    };
    const sibling = baseIncident("mf-dup-sibling", {
      provider: "Tertiary",
      downstream_impacts: []
    });

    const batchRes = await callPost({ incidents: [sibling, updatedWithDup] });
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as {
      revision: number;
      summary: { inserted: number; updated: number; unchanged: number };
    };
    expect(batchJson.summary).toEqual({
      received: 2,
      inserted: 1,
      updated: 1,
      unchanged: 0
    });

    const replayRes = await callPost({ incidents: [sibling, updatedWithDup] });
    const replayJson = (await replayRes.json()) as {
      revision: number;
      summary: { unchanged: number };
    };
    expect(replayJson.summary.unchanged).toBe(2);
    expect(replayJson.revision).toBe(batchJson.revision);

    const removedSecondary = {
      ...basePrimary,
      downstream_impacts: [
        { service: "Primary Web", provider: "Primary", duration_basis: "unknown" }
      ]
    };
    const put2 = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/mf-dup-prov", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(removedSecondary)
      }),
      makeEnv()
    );
    expect(put2.status).toBe(200);

    const provRows = await db
      .prepare(
        "SELECT provider FROM incident_providers WHERE incident_id = 'mf-dup-prov' ORDER BY provider"
      )
      .all<{ provider: string }>();
    expect(provRows.results.map((r) => r.provider)).toEqual(["Primary"]);
  });

  it("enforces exact 1 MiB UTF-8 byte boundary (MAX-1: 200, MAX: 200, MAX+1: 413)", async () => {
    const encoder = new TextEncoder();
    const baseJson = JSON.stringify({
      incidents: [
        baseIncident("size-utf8-test", {
          impact_summary: "中文多字节边界测试：服务中断时间线校验。"
        })
      ]
    });
    const baseBytes = encoder.encode(baseJson).byteLength;
    const postRaw = (rawBody: string) =>
      worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "Content-Type": "application/json"
          },
          body: rawBody
        }),
        makeEnv()
      );

    const minus1 = baseJson + " ".repeat(MAX_BODY_BYTES - baseBytes - 1);
    const exact = baseJson + " ".repeat(MAX_BODY_BYTES - baseBytes);
    const plus1 = baseJson + " ".repeat(MAX_BODY_BYTES - baseBytes + 1);

    expect(encoder.encode(minus1).byteLength).toBe(MAX_BODY_BYTES - 1);
    expect(encoder.encode(exact).byteLength).toBe(MAX_BODY_BYTES);
    expect(encoder.encode(plus1).byteLength).toBe(MAX_BODY_BYTES + 1);

    expect((await postRaw(minus1)).status).toBe(200);
    expect((await postRaw(exact)).status).toBe(200);
    expect((await postRaw(plus1)).status).toBe(413);
  });

  it("handles 200-item batch insert, zero-write replay, and records D1 read/write metrics", async () => {
    const batch200 = {
      incidents: Array.from({ length: 200 }, (_, i) =>
        baseIncident(`bulk-${String(i).padStart(3, "0")}`, {
          provider: i % 2 === 0 ? "Cloudflare" : "AWS",
          started_at: `2025-10-${String((i % 28) + 1).padStart(2, "0")}T12:00:00Z`
        })
      )
    };

    const t0 = performance.now();
    const insertRes = await callPost(batch200);
    const insertMs = performance.now() - t0;
    expect(insertRes.status).toBe(200);
    const insertJson = (await insertRes.json()) as {
      summary: { inserted: number; updated: number; unchanged: number };
      revision: number;
    };
    expect(insertJson.summary.inserted).toBe(200);

    // Measure replay (must produce zero writes and leave revision unchanged)
    let replayRowsRead = 0;
    let replayRowsWritten = 0;
    const meteredDb = {
      prepare: (q: string) => db.prepare(q),
      exec: (q: string) => db.exec(q),
      dump: () => db.dump(),
      async batch<T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        const res = await db.batch<T>(stmts);
        replayRowsRead += res.reduce((a, r) => a + (r.meta?.rows_read ?? 0), 0);
        replayRowsWritten += res.reduce((a, r) => a + (r.meta?.rows_written ?? 0), 0);
        return res;
      }
    } as unknown as D1Database;

    const t1 = performance.now();
    const replayRes = await callPost(batch200, meteredDb);
    const replayMs = performance.now() - t1;
    const replayJson = (await replayRes.json()) as {
      summary: { inserted: number; updated: number; unchanged: number };
      revision: number;
    };
    expect(replayJson.summary.unchanged).toBe(200);
    expect(replayJson.revision).toBe(insertJson.revision);
    expect(replayRowsWritten).toBe(0);

    // Verify EXPLAIN QUERY PLAN uses SEARCH on idx_incidents_started_at for row-value cursor
    const cursorPlan = await db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM incidents WHERE (started_at, id) < (?, ?) ORDER BY started_at DESC, id DESC LIMIT 101"
      )
      .bind("2025-10-20T12:00:00Z", "bulk-050")
      .all<{ detail: string }>();
    const planText = cursorPlan.results.map((r) => r.detail).join(" | ");
    expect(planText).toContain("SEARCH");
    expect(planText).toContain("idx_incidents_started_at");

    // Measure actual listIncidents() calls (full meta, cursor page no meta, rare provider no meta)
    const runMeteredList = async (query: Parameters<typeof listIncidents>[1]) => {
      let rows_read = 0;
      let rows_written = 0;
      const mDb = {
        prepare: (q: string) => db.prepare(q),
        exec: (q: string) => db.exec(q),
        dump: () => db.dump(),
        async batch<T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> {
          const res = await db.batch<T>(stmts);
          rows_read += res.reduce((a, r) => a + (r.meta?.rows_read ?? 0), 0);
          rows_written += res.reduce((a, r) => a + (r.meta?.rows_written ?? 0), 0);
          return res;
        }
      } as unknown as D1Database;
      const tStart = performance.now();
      const result = await listIncidents(mDb, query);
      const ms = Number((performance.now() - tStart).toFixed(1));
      return { result, metrics: { ms, rows_read, rows_written } };
    };

    const fullPage = await runMeteredList({ limit: 100, offset: 0, include_meta: true });
    expect(fullPage.result.next_cursor).toBeTruthy();

    // Decode cursor from returned page 1 and meter real cursor page 2
    const cursorDecoded = JSON.parse(
      Buffer.from(fullPage.result.next_cursor!, "base64url").toString("utf8")
    ) as { s: string; i: string };
    const cursorPage = await runMeteredList({
      limit: 100,
      offset: 0,
      cursor: { started_at: cursorDecoded.s, id: cursorDecoded.i },
      include_meta: false
    });
    const rareProviderPage = await runMeteredList({
      provider: "Tertiary",
      limit: 100,
      offset: 0,
      include_meta: false
    });

    console.log("Miniflare D1 metrics (200+ items):", {
      insert200_ms: Number(insertMs.toFixed(1)),
      replay200_ms: Number(replayMs.toFixed(1)),
      replay200_d1: { rows_read: replayRowsRead, rows_written: replayRowsWritten },
      list_full_meta: fullPage.metrics,
      cursor_page_no_meta: cursorPage.metrics,
      rare_provider_no_meta: rareProviderPage.metrics,
      cursor_plan: planText
    });
  });

  it("serves real static assets with strict CSP and routes /api/health to Worker", async () => {
    const devPersistDir = join(tempDir, "dev-persist");
    execFileSync(
      "npx",
      [
        "wrangler",
        "d1",
        "migrations",
        "apply",
        "downtime-9ba-in",
        "--local",
        "--persist-to",
        devPersistDir
      ],
      {
        env: { ...process.env, XDG_CONFIG_HOME: join(tempDir, "xdg") },
        stdio: "pipe"
      }
    );

    const dev = await unstable_dev("src/index.ts", {
      config: "wrangler.jsonc",
      persist: true,
      persistTo: devPersistDir,
      vars: { INGEST_API_KEY: API_KEY },
      experimental: { disableExperimentalWarning: true },
      logLevel: "error"
    });
    try {
      const home = await dev.fetch("/");
      expect(home.status).toBe(200);
      expect(home.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
      expect(home.headers.get("Content-Security-Policy")).toContain("style-src 'self'");
      expect(home.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(home.headers.get("X-Frame-Options")).toBe("DENY");

      const docs = await dev.fetch("/docs/");
      expect(docs.status).toBe(200);
      expect(docs.headers.get("Content-Security-Policy")).toContain("default-src 'none'");

      const missing = await dev.fetch("/no-such-page");
      expect(missing.status).toBe(404);

      const health0 = await dev.fetch("/api/health");
      expect(health0.status).toBe(200);
      expect(health0.headers.get("Cache-Control")).toBe("no-store");
      expect(health0.headers.get("Access-Control-Allow-Origin")).toBe("*");
      const health0Json = (await health0.json()) as {
        ok: boolean;
        db: string;
        incident_count: number;
        revision: number;
      };
      expect(health0Json).toMatchObject({
        ok: true,
        db: "ok",
        incident_count: 0,
        revision: 0
      });

      const wrongAuth = await dev.fetch("/api/incidents", {
        method: "POST",
        headers: {
          Authorization: "Bearer wrong-token-value-1234567890",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ incidents: [baseIncident("dev-smoke-1")] })
      });
      expect(wrongAuth.status).toBe(401);
      const wrongAuthJson = (await wrongAuth.json()) as { error: { code: string } };
      expect(wrongAuthJson.error.code).toBe("UNAUTHORIZED");

      const writeRes = await dev.fetch("/api/incidents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ incidents: [baseIncident("dev-smoke-1")] })
      });
      expect(writeRes.status).toBe(200);
      const writeJson = (await writeRes.json()) as {
        summary: { inserted: number };
      };
      expect(writeJson.summary.inserted).toBe(1);

      const health1 = await dev.fetch("/api/health");
      expect(health1.status).toBe(200);
      const health1Json = (await health1.json()) as {
        incident_count: number;
        revision: number;
      };
      expect(health1Json.incident_count).toBe(1);
      expect(health1Json.revision).toBe(1);
    } finally {
      await dev.stop();
    }
  });
});
