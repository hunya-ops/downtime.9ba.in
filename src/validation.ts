import {
  DOWNSTREAM_DURATION_BASES,
  DURATION_BASES,
  DownstreamDurationBasis,
  DownstreamImpact,
  DurationBasis,
  IncidentSource,
  MAX_BATCH_SIZE,
  NormalizedIncidentInput,
  RECOVERY_STATUSES,
  ROOT_CAUSE_STATUSES,
  RecoveryStatus,
  RootCauseStatus,
  SOURCE_TYPES,
  STARTED_AT_PRECISIONS,
  SourceType,
  StartedAtPrecision,
  TIMESTAMP_PRECISIONS,
  TimestampPrecision,
  ValidationIssue
} from "./types";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,95}$/;
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isOneOf<T extends string>(
  values: readonly T[],
  candidate: unknown
): candidate is T {
  return typeof candidate === "string" && (values as readonly string[]).includes(candidate);
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export interface ParsedTimestamp {
  isoUtc: string;
  year: number;
  inferredPrecision: TimestampPrecision;
  epochSeconds: number;
  nanos: number;
}

export function compareParsedTimestamps(a: ParsedTimestamp, b: ParsedTimestamp): number {
  if (a.epochSeconds !== b.epochSeconds) {
    return a.epochSeconds < b.epochSeconds ? -1 : 1;
  }
  if (a.nanos !== b.nanos) {
    return a.nanos < b.nanos ? -1 : 1;
  }
  return 0;
}

export function parseIsoTimestamp(raw: string): ParsedTimestamp | null {
  const trimmed = raw.trim();

  const dateOnly = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    if (year < 2024 || year > 2100) return null;
    const epochSeconds = Math.floor(Date.UTC(year, month - 1, day, 0, 0, 0) / 1000);
    const isoUtc = `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00Z`;
    return {
      isoUtc,
      year,
      inferredPrecision: "day",
      epochSeconds,
      nanos: 0
    };
  }

  const dtMatch = ISO_DATETIME_PATTERN.exec(trimmed);
  if (!dtMatch) return null;

  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = dtMatch[6] ? Number(dtMatch[6]) : 0;
  const fraction = dtMatch[7] ?? "";

  if (!isValidCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const tz = dtMatch[8];
  let offsetSeconds = 0;
  if (tz !== "Z") {
    const sign = tz[0] === "+" ? 1 : -1;
    const tzHours = Number(tz.slice(1, 3));
    const tzMinutes = Number(tz.slice(4, 6));
    if (tzHours > 23 || tzMinutes > 59) return null;
    offsetSeconds = sign * (tzHours * 3600 + tzMinutes * 60);
  }

  const epochSeconds =
    Math.floor(Date.UTC(year, month - 1, day, hour, minute, second) / 1000) -
    offsetSeconds;
  const nanos = fraction ? Number(fraction.padEnd(9, "0")) : 0;
  const utcDate = new Date(epochSeconds * 1000);
  if (Number.isNaN(utcDate.getTime())) return null;

  const utcYear = utcDate.getUTCFullYear();
  if (utcYear < 2024 || utcYear > 2100) return null;

  const isoUtc = utcDate.toISOString().replace(/\.\d{3}Z$/, "Z");
  return {
    isoUtc,
    year: utcYear,
    inferredPrecision: "minute",
    epochSeconds,
    nanos
  };
}

function validateStringArray(
  raw: unknown,
  field: string,
  maxItems: number,
  maxItemLen: number,
  issues: ValidationIssue[],
  index: number,
  id?: string
): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push({ index, id, field, message: "Must be an array of strings." });
    return [];
  }
  if (raw.length > maxItems) {
    issues.push({
      index,
      id,
      field,
      message: `Must contain at most ${maxItems} items.`
    });
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry !== "string") {
      issues.push({
        index,
        id,
        field: `${field}[${i}]`,
        message: "Must be a string."
      });
      continue;
    }
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > maxItemLen) {
      issues.push({
        index,
        id,
        field: `${field}[${i}]`,
        message: `Must be at most ${maxItemLen} characters.`
      });
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function validateOptionalText(
  raw: unknown,
  field: string,
  maxLen: number,
  issues: ValidationIssue[],
  index: number,
  id?: string
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    issues.push({ index, id, field, message: "Must be a string or null." });
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    issues.push({
      index,
      id,
      field,
      message: `Must be at most ${maxLen} characters.`
    });
    return null;
  }
  return trimmed;
}

function validateOptionalMinutes(
  raw: unknown,
  field: string,
  issues: ValidationIssue[],
  index: number,
  id?: string
): number | null {
  if (raw === undefined || raw === null) return null;
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > 5_256_000
  ) {
    issues.push({
      index,
      id,
      field,
      message: "Must be a non-negative integer (0 to 5256000 minutes) or null."
    });
    return null;
  }
  return raw;
}

function buildSearchText(item: {
  id: string;
  service: string;
  provider: string;
  category: string;
  year: number;
  started_at: string;
  started_at_label: string | null;
  actual_duration_text: string | null;
  announcement_span_text: string | null;
  duration_note: string | null;
  affected_regions: string[];
  affected_features: string[];
  impact_summary: string | null;
  root_cause: string | null;
  upstream_note: string | null;
  downstream_impacts: DownstreamImpact[];
  sources: IncidentSource[];
}): string {
  const parts: string[] = [
    item.id,
    item.service,
    item.provider,
    item.category,
    String(item.year),
    item.started_at,
    item.started_at_label ?? "",
    item.actual_duration_text ?? "",
    item.announcement_span_text ?? "",
    item.duration_note ?? "",
    ...item.affected_regions,
    ...item.affected_features,
    item.impact_summary ?? "",
    item.root_cause ?? "",
    item.upstream_note ?? ""
  ];

  for (const ds of item.downstream_impacts) {
    parts.push(
      ds.service,
      ds.provider ?? "",
      ds.duration_text ?? "",
      ds.affected_scope ?? "",
      ds.source_label ?? ""
    );
  }

  for (const src of item.sources) {
    parts.push(src.label);
  }

  return parts.join(" ").toLowerCase().replace(/\s+/g, " ").trim();
}

export async function computeContentHash(
  item: Omit<NormalizedIncidentInput, "content_hash" | "search_text">
): Promise<string> {
  const canonicalPayload = JSON.stringify({
    id: item.id,
    service: item.service,
    provider: item.provider,
    category: item.category,
    year: item.year,
    started_at: item.started_at,
    started_at_precision: item.started_at_precision,
    started_at_label: item.started_at_label,
    ended_at: item.ended_at,
    ended_at_precision: item.ended_at_precision,
    recovery_status: item.recovery_status,
    duration_basis: item.duration_basis,
    actual_duration_minutes: item.actual_duration_minutes,
    actual_duration_text: item.actual_duration_text,
    announcement_span_minutes: item.announcement_span_minutes,
    announcement_span_text: item.announcement_span_text,
    duration_note: item.duration_note,
    affected_regions: item.affected_regions,
    affected_features: item.affected_features,
    impact_summary: item.impact_summary,
    root_cause: item.root_cause,
    root_cause_status: item.root_cause_status,
    upstream_note: item.upstream_note,
    downstream_impacts: item.downstream_impacts.map((d) => ({
      service: d.service,
      provider: d.provider,
      duration_basis: d.duration_basis,
      duration_minutes: d.duration_minutes,
      duration_text: d.duration_text,
      affected_scope: d.affected_scope,
      source_label: d.source_label,
      source_url: d.source_url
    })),
    downstream_providers: item.downstream_providers,
    sources: item.sources.map((s) => ({
      label: s.label,
      url: s.url,
      type: s.type
    })),
    verified_at: item.verified_at,
    verified_at_precision: item.verified_at_precision
  });

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalPayload)
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function isValidIncidentId(id: string): boolean {
  return ID_PATTERN.test(id);
}

export async function validateIncidentInput(
  raw: unknown,
  index: number,
  forcedId?: string
): Promise<
  | { ok: true; value: NormalizedIncidentInput }
  | { ok: false; issues: ValidationIssue[] }
> {
  const issues: ValidationIssue[] = [];

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [{ index, field: "incident", message: "Each incident must be a JSON object." }]
    };
  }

  const rawId = asTrimmedString(raw.id);
  const id = forcedId ?? rawId ?? "";

  if (!id || !ID_PATTERN.test(id)) {
    issues.push({
      index,
      id: rawId ?? undefined,
      field: "id",
      message: "Required stable ID matching ^[A-Za-z0-9][A-Za-z0-9._:-]{1,95}$."
    });
  }

  const service = asTrimmedString(raw.service);
  if (!service || service.length > 160) {
    issues.push({
      index,
      id: id || undefined,
      field: "service",
      message: "Required non-empty string (max 160 chars)."
    });
  }

  const provider = asTrimmedString(raw.provider);
  if (!provider || provider.length > 80) {
    issues.push({
      index,
      id: id || undefined,
      field: "provider",
      message: "Required non-empty string (max 80 chars)."
    });
  }

  const category = asTrimmedString(raw.category);
  if (!category || category.length > 40) {
    issues.push({
      index,
      id: id || undefined,
      field: "category",
      message: "Required non-empty string (max 40 chars)."
    });
  }

  let parsedStart: ParsedTimestamp | null = null;
  const startedAtRaw = asTrimmedString(raw.started_at);
  if (!startedAtRaw) {
    issues.push({
      index,
      id: id || undefined,
      field: "started_at",
      message: "Required ISO 8601 date (YYYY-MM-DD) or datetime with timezone (e.g. 2025-11-18T11:20:00Z)."
    });
  } else {
    parsedStart = parseIsoTimestamp(startedAtRaw);
    if (!parsedStart) {
      issues.push({
        index,
        id: id || undefined,
        field: "started_at",
        message: "Invalid date/datetime. Use YYYY-MM-DD or ISO 8601 with Z / +HH:MM / -HH:MM (years 2024-2100)."
      });
    }
  }

  let startedAtPrecision: StartedAtPrecision = parsedStart?.inferredPrecision ?? "unknown";
  if (raw.started_at_precision !== undefined && raw.started_at_precision !== null) {
    if (!isOneOf(STARTED_AT_PRECISIONS, raw.started_at_precision)) {
      issues.push({
        index,
        id: id || undefined,
        field: "started_at_precision",
        message: `Must be one of: ${STARTED_AT_PRECISIONS.join(", ")}.`
      });
    } else {
      startedAtPrecision = raw.started_at_precision;
    }
  }

  const startedAtLabel = validateOptionalText(
    raw.started_at_label,
    "started_at_label",
    80,
    issues,
    index,
    id || undefined
  );

  let parsedEnd: ParsedTimestamp | null = null;
  let endedAtIso: string | null = null;
  if (raw.ended_at !== undefined && raw.ended_at !== null) {
    const endedAtRaw = asTrimmedString(raw.ended_at);
    if (!endedAtRaw) {
      issues.push({
        index,
        id: id || undefined,
        field: "ended_at",
        message: "Must be a non-empty ISO 8601 date/datetime string or null."
      });
    } else {
      parsedEnd = parseIsoTimestamp(endedAtRaw);
      if (!parsedEnd) {
        issues.push({
          index,
          id: id || undefined,
          field: "ended_at",
          message: "Invalid date/datetime. Use YYYY-MM-DD or ISO 8601 with timezone."
        });
      } else {
        endedAtIso = parsedEnd.isoUtc;
        if (parsedStart && compareParsedTimestamps(parsedEnd, parsedStart) < 0) {
          issues.push({
            index,
            id: id || undefined,
            field: "ended_at",
            message: "ended_at cannot be earlier than started_at."
          });
        }
      }
    }
  }

  let endedAtPrecision: TimestampPrecision | null = parsedEnd?.inferredPrecision ?? null;
  if (raw.ended_at_precision !== undefined && raw.ended_at_precision !== null) {
    if (!isOneOf(TIMESTAMP_PRECISIONS, raw.ended_at_precision)) {
      issues.push({
        index,
        id: id || undefined,
        field: "ended_at_precision",
        message: `Must be one of: ${TIMESTAMP_PRECISIONS.join(", ")}, or null.`
      });
    } else if (!endedAtIso) {
      issues.push({
        index,
        id: id || undefined,
        field: "ended_at_precision",
        message: "ended_at_precision cannot be set when ended_at is null."
      });
    } else {
      endedAtPrecision = raw.ended_at_precision;
    }
  }

  let recoveryStatus: RecoveryStatus = "unknown";
  if (!isOneOf(RECOVERY_STATUSES, raw.recovery_status)) {
    issues.push({
      index,
      id: id || undefined,
      field: "recovery_status",
      message: `Required. Must be one of: ${RECOVERY_STATUSES.join(", ")}.`
    });
  } else {
    recoveryStatus = raw.recovery_status;
  }

  let durationBasis: DurationBasis = "unknown";
  if (!isOneOf(DURATION_BASES, raw.duration_basis)) {
    issues.push({
      index,
      id: id || undefined,
      field: "duration_basis",
      message: `Required. Must be one of: ${DURATION_BASES.join(", ")}.`
    });
  } else {
    durationBasis = raw.duration_basis;
  }

  const actualDurationMinutes = validateOptionalMinutes(
    raw.actual_duration_minutes,
    "actual_duration_minutes",
    issues,
    index,
    id || undefined
  );
  const actualDurationText = validateOptionalText(
    raw.actual_duration_text,
    "actual_duration_text",
    160,
    issues,
    index,
    id || undefined
  );
  const announcementSpanMinutes = validateOptionalMinutes(
    raw.announcement_span_minutes,
    "announcement_span_minutes",
    issues,
    index,
    id || undefined
  );
  const announcementSpanText = validateOptionalText(
    raw.announcement_span_text,
    "announcement_span_text",
    160,
    issues,
    index,
    id || undefined
  );
  const durationNote = validateOptionalText(
    raw.duration_note,
    "duration_note",
    400,
    issues,
    index,
    id || undefined
  );

  const hasActual = actualDurationMinutes !== null || actualDurationText !== null;
  const hasAnnouncement =
    announcementSpanMinutes !== null || announcementSpanText !== null;

  if (durationBasis === "actual") {
    if (!hasActual) {
      issues.push({
        index,
        id: id || undefined,
        field: "actual_duration_minutes",
        message: "When duration_basis is 'actual', provide actual_duration_minutes or actual_duration_text."
      });
    }
    if (hasAnnouncement) {
      issues.push({
        index,
        id: id || undefined,
        field: "duration_basis",
        message: "When duration_basis is 'actual', announcement_span_* fields must be omitted or null (use 'both' instead)."
      });
    }
  } else if (durationBasis === "announcement_span") {
    if (!hasAnnouncement) {
      issues.push({
        index,
        id: id || undefined,
        field: "announcement_span_minutes",
        message: "When duration_basis is 'announcement_span', provide announcement_span_minutes or announcement_span_text."
      });
    }
    if (hasActual) {
      issues.push({
        index,
        id: id || undefined,
        field: "duration_basis",
        message: "When duration_basis is 'announcement_span', actual_duration_* fields must be omitted or null (use 'both' instead)."
      });
    }
  } else if (durationBasis === "both" && (!hasActual || !hasAnnouncement)) {
    issues.push({
      index,
      id: id || undefined,
      field: "duration_basis",
      message: "When duration_basis is 'both', provide both actual duration and announcement span fields."
    });
  } else if (durationBasis === "unknown" && (hasActual || hasAnnouncement)) {
    issues.push({
      index,
      id: id || undefined,
      field: "duration_basis",
      message: "When duration_basis is 'unknown', actual_duration_* and announcement_span_* fields must be omitted or null."
    });
  }

  const affectedRegions = validateStringArray(
    raw.affected_regions,
    "affected_regions",
    30,
    80,
    issues,
    index,
    id || undefined
  );
  const affectedFeatures = validateStringArray(
    raw.affected_features,
    "affected_features",
    30,
    120,
    issues,
    index,
    id || undefined
  );
  const impactSummary = validateOptionalText(
    raw.impact_summary,
    "impact_summary",
    600,
    issues,
    index,
    id || undefined
  );
  const rootCause = validateOptionalText(
    raw.root_cause,
    "root_cause",
    800,
    issues,
    index,
    id || undefined
  );

  let rootCauseStatus: RootCauseStatus = rootCause ? "confirmed" : "unknown";
  if (raw.root_cause_status !== undefined && raw.root_cause_status !== null) {
    if (!isOneOf(ROOT_CAUSE_STATUSES, raw.root_cause_status)) {
      issues.push({
        index,
        id: id || undefined,
        field: "root_cause_status",
        message: `Must be one of: ${ROOT_CAUSE_STATUSES.join(", ")}.`
      });
    } else {
      rootCauseStatus = raw.root_cause_status;
    }
  }

  const upstreamNote = validateOptionalText(
    raw.upstream_note,
    "upstream_note",
    400,
    issues,
    index,
    id || undefined
  );

  const downstreamImpacts: DownstreamImpact[] = [];
  if (raw.downstream_impacts !== undefined && raw.downstream_impacts !== null) {
    if (!Array.isArray(raw.downstream_impacts)) {
      issues.push({
        index,
        id: id || undefined,
        field: "downstream_impacts",
        message: "Must be an array."
      });
    } else if (raw.downstream_impacts.length > 50) {
      issues.push({
        index,
        id: id || undefined,
        field: "downstream_impacts",
        message: "Must contain at most 50 items."
      });
    } else {
      for (let i = 0; i < raw.downstream_impacts.length; i += 1) {
        const entry = raw.downstream_impacts[i];
        const prefix = `downstream_impacts[${i}]`;
        if (!isPlainObject(entry)) {
          issues.push({
            index,
            id: id || undefined,
            field: prefix,
            message: "Must be an object."
          });
          continue;
        }
        const dsService = asTrimmedString(entry.service);
        if (!dsService || dsService.length > 160) {
          issues.push({
            index,
            id: id || undefined,
            field: `${prefix}.service`,
            message: "Required non-empty string (max 160 chars)."
          });
        }
        const dsProvider = validateOptionalText(
          entry.provider,
          `${prefix}.provider`,
          80,
          issues,
          index,
          id || undefined
        );
        let dsBasis: DownstreamDurationBasis = "unknown";
        if (entry.duration_basis !== undefined && entry.duration_basis !== null) {
          if (!isOneOf(DOWNSTREAM_DURATION_BASES, entry.duration_basis)) {
            issues.push({
              index,
              id: id || undefined,
              field: `${prefix}.duration_basis`,
              message: `Must be one of: ${DOWNSTREAM_DURATION_BASES.join(", ")}.`
            });
          } else {
            dsBasis = entry.duration_basis;
          }
        }
        const dsMinutes = validateOptionalMinutes(
          entry.duration_minutes,
          `${prefix}.duration_minutes`,
          issues,
          index,
          id || undefined
        );
        const dsDurationText = validateOptionalText(
          entry.duration_text,
          `${prefix}.duration_text`,
          160,
          issues,
          index,
          id || undefined
        );
        const hasDsDuration = dsMinutes !== null || dsDurationText !== null;
        if (dsBasis === "unknown" && hasDsDuration) {
          issues.push({
            index,
            id: id || undefined,
            field: `${prefix}.duration_basis`,
            message: "When duration_basis is 'unknown', duration_minutes and duration_text must be omitted or null."
          });
        } else if (
          (dsBasis === "actual" || dsBasis === "announcement_span") &&
          !hasDsDuration
        ) {
          issues.push({
            index,
            id: id || undefined,
            field: `${prefix}.duration_minutes`,
            message: `When duration_basis is '${dsBasis}', provide duration_minutes or duration_text.`
          });
        }
        const dsScope = validateOptionalText(
          entry.affected_scope,
          `${prefix}.affected_scope`,
          300,
          issues,
          index,
          id || undefined
        );
        const dsSourceLabel = validateOptionalText(
          entry.source_label,
          `${prefix}.source_label`,
          120,
          issues,
          index,
          id || undefined
        );
        const dsSourceUrl = validateOptionalText(
          entry.source_url,
          `${prefix}.source_url`,
          1000,
          issues,
          index,
          id || undefined
        );
        if (dsSourceUrl && !isValidHttpUrl(dsSourceUrl)) {
          issues.push({
            index,
            id: id || undefined,
            field: `${prefix}.source_url`,
            message: "Must be a valid http:// or https:// URL."
          });
        }
        if (dsService) {
          downstreamImpacts.push({
            service: dsService,
            provider: dsProvider,
            duration_basis: dsBasis,
            duration_minutes: dsMinutes,
            duration_text: dsDurationText,
            affected_scope: dsScope,
            source_label: dsSourceLabel,
            source_url: dsSourceUrl
          });
        }
      }
    }
  }

  const sources: IncidentSource[] = [];
  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    issues.push({
      index,
      id: id || undefined,
      field: "sources",
      message: "Required non-empty array of source objects (1 to 10 items)."
    });
  } else if (raw.sources.length > 10) {
    issues.push({
      index,
      id: id || undefined,
      field: "sources",
      message: "Must contain at most 10 sources."
    });
  } else {
    for (let i = 0; i < raw.sources.length; i += 1) {
      const entry = raw.sources[i];
      const prefix = `sources[${i}]`;
      if (!isPlainObject(entry)) {
        issues.push({
          index,
          id: id || undefined,
          field: prefix,
          message: "Must be an object with label and url."
        });
        continue;
      }
      const label = asTrimmedString(entry.label);
      if (!label || label.length > 120) {
        issues.push({
          index,
          id: id || undefined,
          field: `${prefix}.label`,
          message: "Required non-empty string (max 120 chars)."
        });
      }
      const url = asTrimmedString(entry.url);
      if (!url || url.length > 1000 || !isValidHttpUrl(url)) {
        issues.push({
          index,
          id: id || undefined,
          field: `${prefix}.url`,
          message: "Required valid http:// or https:// URL (max 1000 chars)."
        });
      }
      let sourceType: SourceType = "status_page";
      if (entry.type !== undefined && entry.type !== null) {
        if (!isOneOf(SOURCE_TYPES, entry.type)) {
          issues.push({
            index,
            id: id || undefined,
            field: `${prefix}.type`,
            message: `Must be one of: ${SOURCE_TYPES.join(", ")}.`
          });
        } else {
          sourceType = entry.type;
        }
      }
      if (label && url && isValidHttpUrl(url)) {
        sources.push({ label, url, type: sourceType });
      }
    }
  }

  let parsedVerified: ParsedTimestamp | null = null;
  let verifiedAtIso: string | null = null;
  if (raw.verified_at !== undefined && raw.verified_at !== null) {
    const verifiedRaw = asTrimmedString(raw.verified_at);
    if (!verifiedRaw) {
      issues.push({
        index,
        id: id || undefined,
        field: "verified_at",
        message: "Must be a non-empty ISO 8601 date/datetime string or null."
      });
    } else {
      parsedVerified = parseIsoTimestamp(verifiedRaw);
      if (!parsedVerified) {
        issues.push({
          index,
          id: id || undefined,
          field: "verified_at",
          message: "Invalid date/datetime. Use YYYY-MM-DD or ISO 8601 with timezone."
        });
      } else {
        verifiedAtIso = parsedVerified.isoUtc;
      }
    }
  }

  let verifiedAtPrecision: TimestampPrecision | null =
    parsedVerified?.inferredPrecision ?? null;
  if (raw.verified_at_precision !== undefined && raw.verified_at_precision !== null) {
    if (!isOneOf(TIMESTAMP_PRECISIONS, raw.verified_at_precision)) {
      issues.push({
        index,
        id: id || undefined,
        field: "verified_at_precision",
        message: `Must be one of: ${TIMESTAMP_PRECISIONS.join(", ")}, or null.`
      });
    } else if (!verifiedAtIso) {
      issues.push({
        index,
        id: id || undefined,
        field: "verified_at_precision",
        message: "verified_at_precision cannot be set when verified_at is null."
      });
    } else {
      verifiedAtPrecision = raw.verified_at_precision;
    }
  }

  if (issues.length > 0 || !service || !provider || !category || !parsedStart) {
    return { ok: false, issues };
  }

  const downstreamProviderSet = new Set<string>();
  for (const ds of downstreamImpacts) {
    if (ds.provider) downstreamProviderSet.add(ds.provider);
  }
  const downstreamProviders = Array.from(downstreamProviderSet).sort((a, b) =>
    a.localeCompare(b)
  );

  const baseRecord = {
    id,
    service,
    provider,
    category,
    year: parsedStart.year,
    started_at: parsedStart.isoUtc,
    started_at_precision: startedAtPrecision,
    started_at_label: startedAtLabel,
    ended_at: endedAtIso,
    ended_at_precision: endedAtPrecision,
    recovery_status: recoveryStatus,
    duration_basis: durationBasis,
    actual_duration_minutes: actualDurationMinutes,
    actual_duration_text: actualDurationText,
    announcement_span_minutes: announcementSpanMinutes,
    announcement_span_text: announcementSpanText,
    duration_note: durationNote,
    affected_regions: affectedRegions,
    affected_features: affectedFeatures,
    impact_summary: impactSummary,
    root_cause: rootCause,
    root_cause_status: rootCauseStatus,
    upstream_note: upstreamNote,
    downstream_impacts: downstreamImpacts,
    downstream_providers: downstreamProviders,
    sources,
    verified_at: verifiedAtIso,
    verified_at_precision: verifiedAtPrecision
  };

  const [contentHash] = await Promise.all([computeContentHash(baseRecord)]);
  const searchText = buildSearchText(baseRecord);

  return {
    ok: true,
    value: {
      ...baseRecord,
      search_text: searchText,
      content_hash: contentHash
    }
  };
}

export async function validateBatchPayload(raw: unknown): Promise<
  | { ok: true; items: NormalizedIncidentInput[] }
  | {
      ok: false;
      code: "BATCH_TOO_LARGE" | "DUPLICATE_ID_IN_BATCH" | "VALIDATION_ERROR";
      message: string;
      issues: ValidationIssue[];
    }
> {
  let rawItems: unknown[];
  if (isPlainObject(raw) && Array.isArray(raw.incidents)) {
    rawItems = raw.incidents;
  } else if (isPlainObject(raw) && "id" in raw && !("incidents" in raw)) {
    rawItems = [raw];
  } else {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message:
        "Request body must be { \"incidents\": [ ... ] } or a single incident object containing an \"id\".",
      issues: [
        {
          field: "incidents",
          message: "Expected an array under 'incidents' or a single incident object."
        }
      ]
    };
  }

  if (rawItems.length === 0) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: "incidents array must contain at least 1 item.",
      issues: [{ field: "incidents", message: "Must contain at least 1 incident." }]
    };
  }

  if (rawItems.length > MAX_BATCH_SIZE) {
    return {
      ok: false,
      code: "BATCH_TOO_LARGE",
      message: `Batch exceeds maximum allowed size of ${MAX_BATCH_SIZE} incidents.`,
      issues: [
        {
          field: "incidents",
          message: `Received ${rawItems.length} items; maximum is ${MAX_BATCH_SIZE}.`
        }
      ]
    };
  }

  const allIssues: ValidationIssue[] = [];
  const items: NormalizedIncidentInput[] = [];
  const seenIds = new Set<string>();
  const duplicateIds: ValidationIssue[] = [];

  for (let i = 0; i < rawItems.length; i += 1) {
    const validated = await validateIncidentInput(rawItems[i], i);
    if (!validated.ok) {
      allIssues.push(...validated.issues);
      continue;
    }
    if (seenIds.has(validated.value.id)) {
      duplicateIds.push({
        index: i,
        id: validated.value.id,
        field: "id",
        message: `Duplicate incident id '${validated.value.id}' within the same request batch.`
      });
      continue;
    }
    seenIds.add(validated.value.id);
    items.push(validated.value);
  }

  if (duplicateIds.length > 0) {
    return {
      ok: false,
      code: "DUPLICATE_ID_IN_BATCH",
      message: "Request batch contains duplicate incident IDs.",
      issues: [...duplicateIds, ...allIssues]
    };
  }

  if (allIssues.length > 0) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: `Validation failed with ${allIssues.length} issue(s). No records were written.`,
      issues: allIssues
    };
  }

  return { ok: true, items };
}
