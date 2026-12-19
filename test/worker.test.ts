import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { Env } from "../src/types";
import { createMockAssets, createMockD1 } from "./helpers/mock-d1";

const API_KEY = "unit-test-secret-key-9876543210abcdef";

describe("Worker API end-to-end", () => {
  let mock: {
    db: D1Database;
    sqlite: import("node:sqlite").DatabaseSync;
    applyMigration: (filename: string) => void;
    close: () => void;
  };
  let env: Env;

  beforeEach(() => {
    mock = createMockD1();
    env = {
      DB: mock.db,
      ASSETS: createMockAssets(),
      INGEST_API_KEY: API_KEY
    };
  });

  afterEach(() => {
    mock.close();
  });

  const sampleBatch = {
    incidents: [
      {
        id: "base-006",
        service: "Cloudflare；下游 ChatGPT 网页等",
        provider: "Cloudflare",
        category: "云与网络",
        started_at: "2025-11-18T11:20:00Z",
        started_at_precision: "minute",
        ended_at: "2025-11-18T17:06:00Z",
        recovery_status: "resolved",
        duration_basis: "both",
        actual_duration_minutes: 190,
        actual_duration_text: "核心流量 3 小时 10 分",
        announcement_span_minutes: 346,
        announcement_span_text: "完全结案 5 小时 46 分",
        affected_regions: ["全球"],
        affected_features: ["HTTP 代理", "ChatGPT 网页端"],
        impact_summary: "配置生成异常引发边缘故障。",
        root_cause: "Bot Management 配置文件异常。",
        root_cause_status: "confirmed",
        upstream_note: "合并 OpenAI 网页端下游影响，计 1 起。",
        downstream_impacts: [
          {
            service: "ChatGPT 网页端",
            provider: "OpenAI",
            duration_basis: "actual",
            duration_minutes: 190,
            duration_text: "约 3 小时 10 分",
            affected_scope: "网页端受影响，API 正常",
            source_label: "OpenAI 复盘",
            source_url: "https://status.openai.com/incidents/example"
          }
        ],
        sources: [
          {
            label: "Cloudflare 复盘",
            url: "https://blog.cloudflare.com/18-november-2025-outage/",
            type: "official_postmortem"
          }
        ],
        verified_at: "2026-12-19"
      },
      {
        id: "base-009",
        service: "AWS 阿联酋区域",
        provider: "AWS",
        category: "云与网络",
        started_at: "2026-03-01",
        started_at_precision: "day",
        started_at_label: "2026-03-01 起",
        recovery_status: "ongoing",
        duration_basis: "unknown",
        affected_regions: ["阿联酋"],
        impact_summary: "区域基础设施受损。",
        root_cause_status: "unknown",
        sources: [
          {
            label: "AWS 状态页",
            url: "https://health.aws.amazon.com/health/status",
            type: "status_page"
          }
        ]
      }
    ]
  };

  function postJson(path: string, body: unknown, token?: string) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json"
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return worker.fetch(
      new Request(`https://downtime.9ba.in${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      }),
      env
    );
  }

  it("starts with empty DB and reports healthy status", async () => {
    const healthRes = await worker.fetch(
      new Request("https://downtime.9ba.in/api/health"),
      env
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("Cache-Control")).toBe("no-store");
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);
    expect(health.incident_count).toBe(0);
    expect(health.revision).toBe(0);

    const listRes = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents"),
      env
    );
    const list = (await listRes.json()) as {
      total: number;
      incidents: unknown[];
      meta: { stats: { total_incidents: number } };
    };
    expect(list.total).toBe(0);
    expect(list.incidents).toHaveLength(0);
    expect(list.meta.stats.total_incidents).toBe(0);
  });

  it("rejects unauthenticated writes and never leaks secrets", async () => {
    const res = await postJson("/api/incidents", sampleBatch);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(API_KEY);
    expect(JSON.parse(text).error.code).toBe("UNAUTHORIZED");
  });

  it("supports batch upsert, idempotency, updates, reverse sorting, filtering, and deletion", async () => {
    // 1. Insert 2 incidents
    const w1 = await postJson("/api/incidents", sampleBatch, API_KEY);
    expect(w1.status).toBe(200);
    const w1Json = (await w1.json()) as {
      revision: number;
      summary: { received: number; inserted: number; updated: number; unchanged: number };
    };
    expect(w1Json.summary).toEqual({
      received: 2,
      inserted: 2,
      updated: 0,
      unchanged: 0
    });
    expect(w1Json.revision).toBe(1);

    // 2. Re-submit identical payload -> unchanged, revision stays 1
    const w2 = await postJson("/api/incidents", sampleBatch, API_KEY);
    const w2Json = (await w2.json()) as {
      revision: number;
      summary: { inserted: number; updated: number; unchanged: number };
    };
    expect(w2Json.summary).toEqual({
      received: 2,
      inserted: 0,
      updated: 0,
      unchanged: 2
    });
    expect(w2Json.revision).toBe(1);

    // 3. List returns reverse chronological order (2026-03-01 before 2025-11-18)
    const listRes = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents"),
      env
    );
    const list = (await listRes.json()) as {
      total: number;
      incidents: Array<{ id: string; created_at: string; is_merged_upstream: boolean }>;
      meta: {
        stats: { total_incidents: number; merged_upstream_count: number; ongoing_count: number };
        filters: { providers: Array<{ value: string; count: number }> };
      };
    };
    expect(list.total).toBe(2);
    expect(list.incidents.map((i) => i.id)).toEqual(["base-009", "base-006"]);
    expect(list.meta.stats.merged_upstream_count).toBe(1);
    expect(list.meta.stats.ongoing_count).toBe(1);
    // Downstream provider OpenAI appears in provider facet once
    expect(list.meta.filters.providers).toContainEqual({ value: "OpenAI", count: 1 });

    // 4. Filter by downstream provider finds merged upstream incident once
    const byDownstream = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?provider=OpenAI"),
      env
    );
    const byDownstreamJson = (await byDownstream.json()) as {
      total: number;
      incidents: Array<{ id: string }>;
    };
    expect(byDownstreamJson.total).toBe(1);
    expect(byDownstreamJson.incidents[0].id).toBe("base-006");

    // 5. Filter by keyword, year, duration_basis, merged_only
    const byQuery = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?q=bot%20management"),
      env
    );
    expect(((await byQuery.json()) as { total: number }).total).toBe(1);

    const byYear = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?year=2026"),
      env
    );
    expect(((await byYear.json()) as { total: number }).total).toBe(1);

    const byActual = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?duration_basis=actual"),
      env
    );
    expect(((await byActual.json()) as { total: number }).total).toBe(1);

    const byUnknown = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?duration_basis=unknown"),
      env
    );
    expect(((await byUnknown.json()) as { total: number }).total).toBe(1);

    const byMerged = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?merged_only=1"),
      env
    );
    expect(((await byMerged.json()) as { total: number }).total).toBe(1);

    // 6. Update via PUT preserves created_at and bumps revision
    const originalCreatedAt = list.incidents.find((i) => i.id === "base-009")!.created_at;
    const putRes = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/base-009", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          ...sampleBatch.incidents[1],
          recovery_status: "partial",
          impact_summary: "部分服务恢复，其余仍在处置。"
        })
      }),
      env
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      action: string;
      revision: number;
      incident: { recovery_status: string; created_at: string };
    };
    expect(putJson.action).toBe("updated");
    expect(putJson.revision).toBe(2);
    expect(putJson.incident.recovery_status).toBe("partial");
    expect(putJson.incident.created_at).toBe(originalCreatedAt);

    // 7. PUT mismatch ID rejected
    const mismatchRes = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/base-009", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          ...sampleBatch.incidents[1],
          id: "different-id"
        })
      }),
      env
    );
    expect(mismatchRes.status).toBe(400);

    // 8. DELETE removes record and returns 404 afterward
    const delRes = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/base-009", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${API_KEY}` }
      }),
      env
    );
    expect(delRes.status).toBe(200);

    const getDeleted = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/base-009"),
      env
    );
    expect(getDeleted.status).toBe(404);
  });

  it("handles SQL LIKE wildcards safely in keyword search", async () => {
    await postJson("/api/incidents", sampleBatch, API_KEY);
    const res = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?q=%25%25%25"),
      env
    );
    const data = (await res.json()) as { total: number };
    expect(data.total).toBe(0);
  });

  it("serves real static files from ASSETS binding and 404s unknown paths", async () => {
    const docsRes = await worker.fetch(
      new Request("https://downtime.9ba.in/docs/"),
      env
    );
    expect(docsRes.status).toBe(200);
    expect(await docsRes.text()).toContain("API 接口文档");

    const missingRes = await worker.fetch(
      new Request("https://downtime.9ba.in/does-not-exist.html"),
      env
    );
    expect(missingRes.status).toBe(404);
  });

  it("enforces strict Content-Type, UTF-8, PUT id type, safe query params, and read error CORS", async () => {
    // Non-exact media type rejected
    const badCt = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json-seq"
        },
        body: JSON.stringify(sampleBatch)
      }),
      env
    );
    expect(badCt.status).toBe(415);

    // Invalid UTF-8 rejected with 400 INVALID_JSON
    const badUtf8 = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json; charset=utf-8"
        },
        body: new Uint8Array([0xff, 0xfe, 0xfd])
      }),
      env
    );
    expect(badUtf8.status).toBe(400);
    expect(((await badUtf8.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_JSON"
    );

    // PUT non-string id rejected
    for (const badId of [null, 123, true, {}]) {
      const res = await worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents/base-009", {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ ...sampleBatch.incidents[1], id: badId })
        }),
        env
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("VALIDATION_ERROR");
    }

    // Oversized / unsafe offset returns 400 WITH CORS header
    const badOffset = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?offset=10000000000000000000"),
      env
    );
    expect(badOffset.status).toBe(400);
    expect(badOffset.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const tooLargeOffset = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?offset=100001"),
      env
    );
    expect(tooLargeOffset.status).toBe(400);
    expect(tooLargeOffset.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // Invalid cursor and cursor+offset combination return 400 with CORS
    const badCursor = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents?cursor=not-valid"),
      env
    );
    expect(badCursor.status).toBe(400);
    expect(badCursor.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // Overlong q parameter rejected with CORS
    const longQ = await worker.fetch(
      new Request(`https://downtime.9ba.in/api/incidents?q=${"a".repeat(201)}`),
      env
    );
    expect(longQ.status).toBe(400);
    expect(longQ.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // GET 404 and invalid ID include CORS
    const notFound = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/nonexistent-id"),
      env
    );
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const invalidPathId = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/bad%20id"),
      env
    );
    expect(invalidPathId.status).toBe(400);
    expect(invalidPathId.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // OPTIONS CORS methods must not advertise HEAD (HEAD returns 405)
    const opts = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents", { method: "OPTIONS" }),
      env
    );
    expect(opts.status).toBe(204);
    expect(opts.headers.get("Access-Control-Allow-Methods")).not.toContain("HEAD");
    const headRes = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents", { method: "HEAD" }),
      env
    );
    expect(headRes.status).toBe(405);
  });

  it("handles updating an incident to add/remove a downstream matching its primary provider", async () => {
    const basePrimary = {
      ...sampleBatch.incidents[1],
      id: "same-prov-001",
      provider: "Primary",
      downstream_impacts: []
    };
    const put1 = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/same-prov-001", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(basePrimary)
      }),
      env
    );
    expect(put1.status).toBe(201);

    const updatedWithDup = {
      ...basePrimary,
      downstream_impacts: [
        { service: "Primary App", provider: "Primary", duration_basis: "unknown" },
        { service: "Secondary App", provider: "Secondary", duration_basis: "unknown" }
      ]
    };
    const sibling = {
      ...sampleBatch.incidents[1],
      id: "same-prov-sibling",
      provider: "Tertiary"
    };
    const batchRes = await postJson(
      "/api/incidents",
      { incidents: [sibling, updatedWithDup] },
      API_KEY
    );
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

    const rowsAfterAdd = mock.sqlite
      .prepare(
        "SELECT provider FROM incident_providers WHERE incident_id = 'same-prov-001' ORDER BY provider"
      )
      .all() as Array<{ provider: string }>;
    expect(rowsAfterAdd.map((r) => r.provider)).toEqual(["Primary", "Secondary"]);

    // Replay identical batch -> unchanged, revision stays equal
    const replayRes = await postJson(
      "/api/incidents",
      { incidents: [sibling, updatedWithDup] },
      API_KEY
    );
    const replayJson = (await replayRes.json()) as {
      revision: number;
      summary: { unchanged: number };
    };
    expect(replayJson.summary.unchanged).toBe(2);
    expect(replayJson.revision).toBe(batchJson.revision);

    // Remove Secondary while keeping Primary downstream -> succeeds, only Primary remains
    const removedSecondary = {
      ...basePrimary,
      downstream_impacts: [
        { service: "Primary App", provider: "Primary", duration_basis: "unknown" }
      ]
    };
    const put2 = await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/same-prov-001", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(removedSecondary)
      }),
      env
    );
    expect(put2.status).toBe(200);

    const rowsAfterRemove = mock.sqlite
      .prepare(
        "SELECT provider FROM incident_providers WHERE incident_id = 'same-prov-001' ORDER BY provider"
      )
      .all() as Array<{ provider: string }>;
    expect(rowsAfterRemove.map((r) => r.provider)).toEqual(["Primary"]);
  });

  it("keeps mutually exclusive duration_bases facets while actual/announcement_span both match 'both'", async () => {
    const res = await postJson("/api/incidents", { incidents: [sampleBatch.incidents[0]] }, API_KEY);
    expect(res.status).toBe(200);

    const actual = await (
      await worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents?duration_basis=actual"),
        env
      )
    ).json() as { total: number };
    const span = await (
      await worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents?duration_basis=announcement_span"),
        env
      )
    ).json() as { total: number };
    const meta = await (
      await worker.fetch(new Request("https://downtime.9ba.in/api/meta"), env)
    ).json() as { filters: { duration_bases: Array<{ value: string; count: number }> } };

    expect(actual.total).toBe(1);
    expect(span.total).toBe(1);
    expect(meta.filters.duration_bases).toEqual([{ value: "both", count: 1 }]);
    const totalSum = meta.filters.duration_bases.reduce((acc, item) => acc + item.count, 0);
    expect(totalSum).toBe(1);
  });

  it("paginates stably with keyset cursor across same-second rows and supports include_meta=0", async () => {
    const sameTime = "2026-05-01T12:00:00Z";
    const items = ["inc-a", "inc-b", "inc-c", "inc-d"].map((id) => ({
      ...sampleBatch.incidents[1],
      id,
      started_at: sameTime,
      started_at_precision: "minute"
    }));
    await postJson("/api/incidents", { incidents: items }, API_KEY);

    const p1 = (await (
      await worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents?limit=2"),
        env
      )
    ).json()) as {
      total: number;
      next_cursor: string | null;
      revision: number;
      incidents: Array<{ id: string }>;
      meta?: unknown;
    };
    expect(p1.total).toBe(4);
    expect(p1.incidents.map((i) => i.id)).toEqual(["inc-d", "inc-c"]);
    expect(p1.next_cursor).toBeTruthy();
    expect(p1.meta).toBeDefined();

    // Insert a newer item before fetching page 2 with cursor; page 2 must NOT repeat inc-c or inc-d
    await postJson(
      "/api/incidents",
      {
        incidents: [
          {
            ...sampleBatch.incidents[1],
            id: "inc-newest",
            started_at: "2026-06-01T12:00:00Z",
            started_at_precision: "minute"
          }
        ]
      },
      API_KEY
    );

    const p2 = (await (
      await worker.fetch(
        new Request(
          `https://downtime.9ba.in/api/incidents?limit=2&cursor=${encodeURIComponent(p1.next_cursor!)}&include_meta=0`
        ),
        env
      )
    ).json()) as {
      total: number;
      next_cursor: string | null;
      revision: number;
      incidents: Array<{ id: string }>;
      meta?: unknown;
    };
    expect(p2.total).toBe(5);
    expect(p2.revision).toBe(p1.revision + 1);
    expect(p2.meta).toBeUndefined();
    expect(p2.incidents.map((i) => i.id)).toEqual(["inc-b", "inc-a"]);
    expect(p2.next_cursor).toBeNull();

    // cursor + non-zero offset rejected
    const mixed = await worker.fetch(
      new Request(
        `https://downtime.9ba.in/api/incidents?cursor=${encodeURIComponent(p1.next_cursor!)}&offset=2`
      ),
      env
    );
    expect(mixed.status).toBe(400);
  });

  it("syncs incident_providers across primary/downstream duplicates, removals, and deletes", async () => {
    const first = {
      ...sampleBatch.incidents[0],
      downstream_impacts: [
        { service: "Same Co App", provider: "Cloudflare", duration_basis: "unknown" },
        { service: "OpenAI Web", provider: "OpenAI", duration_basis: "unknown" },
        { service: "OpenAI API", provider: "OpenAI", duration_basis: "unknown" }
      ]
    };
    await postJson("/api/incidents", { incidents: [first] }, API_KEY);

    const providers1 = mock.sqlite
      .prepare("SELECT provider, incident_id FROM incident_providers ORDER BY provider")
      .all() as Array<{ provider: string; incident_id: string }>;
    expect(providers1).toEqual([
      { provider: "Cloudflare", incident_id: "base-006" },
      { provider: "OpenAI", incident_id: "base-006" }
    ]);

    // Remove OpenAI downstream impact -> lookup table updates immediately
    await postJson(
      "/api/incidents",
      {
        incidents: [
          {
            ...first,
            downstream_impacts: [
              { service: "GitHub Web", provider: "GitHub", duration_basis: "unknown" }
            ]
          }
        ]
      },
      API_KEY
    );

    const openAiSearch = (await (
      await worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents?provider=OpenAI"),
        env
      )
    ).json()) as { total: number };
    expect(openAiSearch.total).toBe(0);

    const ghSearch = (await (
      await worker.fetch(
        new Request("https://downtime.9ba.in/api/incidents?provider=GitHub"),
        env
      )
    ).json()) as { total: number };
    expect(ghSearch.total).toBe(1);

    // Delete removes lookup rows
    await worker.fetch(
      new Request("https://downtime.9ba.in/api/incidents/base-006", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${API_KEY}` }
      }),
      env
    );
    const providersAfterDel = mock.sqlite
      .prepare("SELECT * FROM incident_providers")
      .all();
    expect(providersAfterDel).toHaveLength(0);
  });

  it("rolls back incidents, incident_providers, revision, and last_updated_at on mid-batch failure", async () => {
    await postJson("/api/incidents", { incidents: [sampleBatch.incidents[0]] }, API_KEY);
    const beforeHealth = (await (
      await worker.fetch(new Request("https://downtime.9ba.in/api/health"), env)
    ).json()) as { revision: number; last_updated_at: string; incident_count: number };

    mock.sqlite.exec(`
      CREATE TRIGGER fail_sentinel BEFORE INSERT ON incidents
      WHEN NEW.id = 'boom-item'
      BEGIN
        SELECT RAISE(ABORT, 'simulated failure');
      END;
    `);

    const failingRes = await postJson(
      "/api/incidents",
      {
        incidents: [
          { ...sampleBatch.incidents[1], id: "ok-before-boom", provider: "Vercel" },
          { ...sampleBatch.incidents[1], id: "boom-item", provider: "Fastly" }
        ]
      },
      API_KEY
    );
    expect(failingRes.status).toBe(500);
    expect(failingRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const afterHealth = (await (
      await worker.fetch(new Request("https://downtime.9ba.in/api/health"), env)
    ).json()) as { revision: number; last_updated_at: string; incident_count: number };
    expect(afterHealth.revision).toBe(beforeHealth.revision);
    expect(afterHealth.last_updated_at).toBe(beforeHealth.last_updated_at);
    expect(afterHealth.incident_count).toBe(beforeHealth.incident_count);

    const leaked = mock.sqlite
      .prepare("SELECT * FROM incidents WHERE id = 'ok-before-boom'")
      .all();
    expect(leaked).toHaveLength(0);

    const leakedProviders = mock.sqlite
      .prepare("SELECT * FROM incident_providers WHERE provider IN ('Vercel', 'Fastly')")
      .all();
    expect(leakedProviders).toHaveLength(0);
  });

  it("upgrades cleanly from migration 0001 -> 0002 with provider backfill and one-time replay hash refresh", async () => {
    const upgradeDb = createMockD1({ migrations: ["0001_init.sql"] });
    try {
      // Seed a legacy row using the 0001 schema
      upgradeDb.sqlite
        .prepare(
          `INSERT INTO incidents (
            id, service, provider, category, year, started_at, started_at_precision,
            ended_at, recovery_status, duration_basis, actual_duration_minutes,
            downstream_impacts_json, downstream_providers_json, sources_json,
            search_text, content_hash, verified_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          "legacy-001",
          "Legacy Cloud",
          "AWS",
          "云与网络",
          2025,
          "2025-10-01",
          "day",
          "2025-10-02T00:00:00Z",
          "resolved",
          "actual",
          60,
          JSON.stringify([{ service: "Slack", provider: "Slack", duration_basis: "unknown" }]),
          JSON.stringify(["Slack"]),
          JSON.stringify([{ label: "AWS", url: "https://example.com/aws", type: "status_page" }]),
          "legacy cloud aws slack",
          "old-hash-from-0001",
          "2025-10-03T00:00:00Z",
          "2025-10-01T00:00:00Z",
          "2025-10-01T00:00:00Z"
        );
      upgradeDb.sqlite
        .prepare("UPDATE timeline_meta SET value = '1', updated_at = '2025-10-01T00:00:00Z' WHERE key = 'revision'")
        .run();

      upgradeDb.applyMigration("0002_schema_hardening.sql");

      const upgradeEnv: Env = {
        DB: upgradeDb.db,
        ASSETS: createMockAssets(),
        INGEST_API_KEY: API_KEY
      };

      // Backfill worked
      const bySlack = (await (
        await worker.fetch(
          new Request("https://downtime.9ba.in/api/incidents?provider=Slack"),
          upgradeEnv
        )
      ).json()) as {
        total: number;
        incidents: Array<{ ended_at_precision: string | null; verified_at_precision: string | null }>;
      };
      expect(bySlack.total).toBe(1);
      expect(bySlack.incidents[0].ended_at_precision).toBeNull();
      expect(bySlack.incidents[0].verified_at_precision).toBeNull();

      // First replay refreshes precision & hash -> updated (rev 2)
      const replayPayload = {
        incidents: [
          {
            id: "legacy-001",
            service: "Legacy Cloud",
            provider: "AWS",
            category: "云与网络",
            started_at: "2025-10-01",
            ended_at: "2025-10-02",
            recovery_status: "resolved",
            duration_basis: "actual",
            actual_duration_minutes: 60,
            downstream_impacts: [{ service: "Slack", provider: "Slack", duration_basis: "unknown" }],
            sources: [{ label: "AWS", url: "https://example.com/aws", type: "status_page" }],
            verified_at: "2025-10-03"
          }
        ]
      };
      const replay1 = (await (
        await worker.fetch(
          new Request("https://downtime.9ba.in/api/incidents", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${API_KEY}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify(replayPayload)
          }),
          upgradeEnv
        )
      ).json()) as { revision: number; summary: { updated: number } };
      expect(replay1.summary.updated).toBe(1);
      expect(replay1.revision).toBe(2);

      // Second replay is strictly unchanged (rev stays 2)
      const replay2 = (await (
        await worker.fetch(
          new Request("https://downtime.9ba.in/api/incidents", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${API_KEY}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify(replayPayload)
          }),
          upgradeEnv
        )
      ).json()) as { revision: number; summary: { unchanged: number } };
      expect(replay2.summary.unchanged).toBe(1);
      expect(replay2.revision).toBe(2);
    } finally {
      upgradeDb.close();
    }
  });
});
