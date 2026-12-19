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
      inferredPrecision: "day",
      epochSeconds: Date.UTC(2025, 5, 10, 0, 0, 0) / 1000,
      nanos: 0
    });
  });

  it("converts offset timestamps to UTC and validates year after UTC conversion", () => {
    const res = parseIsoTimestamp("2025-11-18T19:20:00+08:00");
    expect(res).toEqual({
      isoUtc: "2025-11-18T11:20:00Z",
      year: 2025,
      inferredPrecision: "minute",
      epochSeconds: Date.UTC(2025, 10, 18, 11, 20, 0) / 1000,
      nanos: 0
    });

    // Cross-year: 2023-12-31T20:00:00-05:00 -> 2024-01-01T01:00:00Z (allowed)
    const crossIn = parseIsoTimestamp("2023-12-31T20:00:00-05:00");
    expect(crossIn?.isoUtc).toBe("2024-01-01T01:00:00Z");
    expect(crossIn?.year).toBe(2024);

    // Cross-year: 2024-01-01T02:00:00+08:00 -> 2023-12-31T18:00:00Z (rejected)
    expect(parseIsoTimestamp("2024-01-01T02:00:00+08:00")).toBeNull();

    // Upper cross-year boundary: 2101-01-01T02:00:00+08:00 -> 2100-12-31T18:00:00Z (allowed)
    const crossUpperIn = parseIsoTimestamp("2101-01-01T02:00:00+08:00");
    expect(crossUpperIn?.isoUtc).toBe("2100-12-31T18:00:00Z");
    expect(crossUpperIn?.year).toBe(2100);

    // Upper cross-year boundary: 2100-12-31T20:00:00-05:00 -> 2101-01-01T01:00:00Z (rejected)
    expect(parseIsoTimestamp("2100-12-31T20:00:00-05:00")).toBeNull();

    // Date-only checks calendar year directly
    expect(parseIsoTimestamp("2023-12-31")).toBeNull();
    expect(parseIsoTimestamp("2101-01-01")).toBeNull();
  });

  it("preserves nanosecond precision for ordering checks", () => {
    const t9 = parseIsoTimestamp("2025-06-10T10:00:00.000000009Z");
    const t1 = parseIsoTimestamp("2025-06-10T10:00:00.000000001Z");
    expect(t9?.isoUtc).toBe("2025-06-10T10:00:00Z");
    expect(t9?.nanos).toBe(9);
    expect(t1?.nanos).toBe(1);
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

  it("rejects contradictory duration_basis combinations for top-level and downstream", async () => {
    const unknownWithActual = await validateIncidentInput(
      validBaseIncident({
        duration_basis: "unknown",
        actual_duration_minutes: 30,
        actual_duration_text: null
      }),
      0
    );
    expect(unknownWithActual.ok).toBe(false);

    const actualWithSpan = await validateIncidentInput(
      validBaseIncident({
        duration_basis: "actual",
        announcement_span_minutes: 60
      }),
      0
    );
    expect(actualWithSpan.ok).toBe(false);

    const spanWithActual = await validateIncidentInput(
      validBaseIncident({
        duration_basis: "announcement_span",
        actual_duration_minutes: 10,
        announcement_span_minutes: 60
      }),
      0
    );
    expect(spanWithActual.ok).toBe(false);

    const downstreamUnknownWithMinutes = await validateIncidentInput(
      validBaseIncident({
        downstream_impacts: [
          {
            service: "Downstream App",
            duration_basis: "unknown",
            duration_minutes: 15
          }
        ]
      }),
      0
    );
    expect(downstreamUnknownWithMinutes.ok).toBe(false);

    const downstreamActualWithoutDuration = await validateIncidentInput(
      validBaseIncident({
        downstream_impacts: [
          {
            service: "Downstream App",
            duration_basis: "actual"
          }
        ]
      }),
      0
    );
    expect(downstreamActualWithoutDuration.ok).toBe(false);
  });

  it("rejects ended_at earlier than started_at including sub-second/nanosecond ordering", async () => {
    const res = await validateIncidentInput(
      validBaseIncident({
        started_at: "2025-06-10T10:00:00Z",
        ended_at: "2025-06-10T09:00:00Z"
      }),
      0
    );
    expect(res.ok).toBe(false);

    const msReversed = await validateIncidentInput(
      validBaseIncident({
        started_at: "2025-06-10T10:00:00.900Z",
        ended_at: "2025-06-10T10:00:00.100Z"
      }),
      0
    );
    expect(msReversed.ok).toBe(false);

    const nsReversed = await validateIncidentInput(
      validBaseIncident({
        started_at: "2025-06-10T10:00:00.000000009Z",
        ended_at: "2025-06-10T10:00:00.000000001Z"
      }),
      0
    );
    expect(nsReversed.ok).toBe(false);

    const nsEqualHashA = await validateIncidentInput(
      validBaseIncident({
        started_at: "2025-06-10T10:00:00.100Z",
        ended_at: "2025-06-10T10:00:00.200Z"
      }),
      0
    );
    const nsEqualHashB = await validateIncidentInput(
      validBaseIncident({
        started_at: "2025-06-10T10:00:00Z",
        ended_at: "2025-06-10T10:00:00Z"
      }),
      0
    );
    expect(nsEqualHashA.ok).toBe(true);
    expect(nsEqualHashB.ok).toBe(true);
    if (nsEqualHashA.ok && nsEqualHashB.ok) {
      expect(nsEqualHashA.value.content_hash).toBe(nsEqualHashB.value.content_hash);
    }
  });

  it("rejects non-string or empty ended_at/verified_at while allowing omitted or null", async () => {
    for (const badVal of [123, true, false, "", "   ", {}]) {
      const badEnd = await validateIncidentInput(
        validBaseIncident({ ended_at: badVal }),
        0
      );
      expect(badEnd.ok).toBe(false);

      const badVerified = await validateIncidentInput(
        validBaseIncident({ verified_at: badVal }),
        0
      );
      expect(badVerified.ok).toBe(false);
    }

    const withNulls = await validateIncidentInput(
      validBaseIncident({ ended_at: null, verified_at: null }),
      0
    );
    expect(withNulls.ok).toBe(true);
    if (withNulls.ok) {
      expect(withNulls.value.ended_at).toBeNull();
      expect(withNulls.value.ended_at_precision).toBeNull();
      expect(withNulls.value.verified_at).toBeNull();
      expect(withNulls.value.verified_at_precision).toBeNull();
    }
  });

  it("includes ended_at_precision and verified_at_precision in content_hash", async () => {
    const dayEnd = await validateIncidentInput(
      validBaseIncident({
        started_at: "2025-06-10",
        ended_at: "2025-06-11",
        verified_at: "2025-06-12"
      }),
      0
    );
    const midnightEnd = await validateIncidentInput(
      validBaseIncident({
        started_at: "2025-06-10",
        ended_at: "2025-06-11T00:00:00Z",
        verified_at: "2025-06-12"
      }),
      0
    );
    expect(dayEnd.ok && midnightEnd.ok).toBe(true);
    if (dayEnd.ok && midnightEnd.ok) {
      expect(dayEnd.value.ended_at_precision).toBe("day");
      expect(midnightEnd.value.ended_at_precision).toBe("minute");
      expect(dayEnd.value.content_hash).not.toBe(midnightEnd.value.content_hash);
    }

    const orphanPrecision = await validateIncidentInput(
      validBaseIncident({ ended_at: null, ended_at_precision: "day" }),
      0
    );
    expect(orphanPrecision.ok).toBe(false);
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
