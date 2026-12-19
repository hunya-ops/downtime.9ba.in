import { describe, expect, it } from "vitest";
import {
  parseIsoTimestamp,
  validateBatchPayload,
  validateIncidentInput
} from "../src/validation";

function validBaseIncident(overrides: Record<string, unknown> = {}) {
  return {
    id: "base-001",
    service: "ChatGPT / OpenAI API",
    provider: "OpenAI",
    category: "AI",
    started_at: "2025-06-10",
    recovery_status: "resolved",
    duration_basis: "actual",
    actual_duration_minutes: 924,
    actual_duration_text: "15 小时 24 分",
    sources: [
      {
        label: "OpenAI 复盘",
        url: "https://status.openai.com/incidents/01JXCAW3K3JAE0EP56AEZ7CBG3/write-up",
        type: "official_postmortem"
      }
    ],
    ...overrides
  };
}

describe("parseIsoTimestamp", () => {
  it("normalizes date-only strings to UTC midnight with day precision", () => {
    const res = parseIsoTimestamp("2025-06-10");
    expect(res).toEqual({
      isoUtc: "2025-06-10T00:00:00Z",
      year: 2025,
      inferredPrecision: "day"
    });
  });

  it("converts offset timestamps to UTC", () => {
    const res = parseIsoTimestamp("2025-11-18T19:20:00+08:00");
    expect(res).toEqual({
      isoUtc: "2025-11-18T11:20:00Z",
      year: 2025,
      inferredPrecision: "minute"
    });
  });

  it("rejects impossible calendar dates", () => {
    expect(parseIsoTimestamp("2025-02-30")).toBeNull();
    expect(parseIsoTimestamp("2025-13-01")).toBeNull();
    expect(parseIsoTimestamp("2025-06-10T25:00:00Z")).toBeNull();
  });
});

describe("validateIncidentInput", () => {
  it("validates a well-formed incident and builds hash & search text", async () => {
    const res = await validateIncidentInput(validBaseIncident(), 0);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.year).toBe(2025);
      expect(res.value.content_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(res.value.search_text).toContain("chatgpt");
    }
  });

  it("enforces duration basis consistency rules", async () => {
    const missingActual = await validateIncidentInput(
      validBaseIncident({
        duration_basis: "actual",
        actual_duration_minutes: null,
        actual_duration_text: null
      }),
      0
    );
    expect(missingActual.ok).toBe(false);

    const missingBoth = await validateIncidentInput(
      validBaseIncident({
        duration_basis: "both",
        actual_duration_minutes: 60,
        announcement_span_minutes: null,
        announcement_span_text: null
      }),
      0
    );
    expect(missingBoth.ok).toBe(false);

    const unknownAllowed = await validateIncidentInput(
      validBaseIncident({
        duration_basis: "unknown",
        actual_duration_minutes: null,
        actual_duration_text: null
      }),
      0
    );
    expect(unknownAllowed.ok).toBe(true);
  });

  it("blocks javascript: and data: URLs in sources and downstream impacts", async () => {
    const badSrc = await validateIncidentInput(
      validBaseIncident({
        sources: [{ label: "bad", url: "javascript:alert(1)" }]
      }),
      0
    );
    expect(badSrc.ok).toBe(false);

    const badDownstream = await validateIncidentInput(
      validBaseIncident({
        downstream_impacts: [
          {
            service: "Downstream App",
            source_url: "data:text/html,<script>alert(1)</script>"
          }
        ]
      }),
      0
    );
    expect(badDownstream.ok).toBe(false);
  });

  it("rejects ended_at earlier than started_at", async () => {
    const res = await validateIncidentInput(
      validBaseIncident({
        started_at: "2025-06-10T10:00:00Z",
        ended_at: "2025-06-10T09:00:00Z"
      }),
      0
    );
    expect(res.ok).toBe(false);
  });

  it("rejects invalid ID format", async () => {
    const res = await validateIncidentInput(
      validBaseIncident({ id: "bad id with spaces" }),
      0
    );
    expect(res.ok).toBe(false);
  });
});

describe("validateBatchPayload", () => {
  it("accepts a single incident object or wrapped array", async () => {
    const single = await validateBatchPayload(validBaseIncident());
    expect(single.ok).toBe(true);
    if (single.ok) expect(single.items).toHaveLength(1);

    const batch = await validateBatchPayload({
      incidents: [validBaseIncident({ id: "inc-1" }), validBaseIncident({ id: "inc-2" })]
    });
    expect(batch.ok).toBe(true);
    if (batch.ok) expect(batch.items).toHaveLength(2);
  });

  it("rejects duplicate IDs inside a single batch", async () => {
    const res = await validateBatchPayload({
      incidents: [
        validBaseIncident({ id: "dup-1" }),
        validBaseIncident({ id: "dup-1" })
      ]
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("DUPLICATE_ID_IN_BATCH");
    }
  });

  it("enforces max batch size of 200", async () => {
    const items = Array.from({ length: 201 }, (_, i) =>
      validBaseIncident({ id: `inc-${i}` })
    );
    const res = await validateBatchPayload({ incidents: items });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("BATCH_TOO_LARGE");
    }
  });
});
