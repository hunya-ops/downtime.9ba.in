import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { Env } from "../src/types";
import { createMockAssets, createMockD1 } from "./helpers/mock-d1";

const API_KEY = "unit-test-secret-key-9876543210abcdef";

describe("Worker API end-to-end", () => {
  let mock: { db: D1Database; close: () => void };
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

  it("serves non-API routes from ASSETS binding", async () => {
    const res = await worker.fetch(
      new Request("https://downtime.9ba.in/docs/"),
      env
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Asset:");
  });
});
