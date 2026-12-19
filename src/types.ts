export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  INGEST_API_KEY?: string;
}

export type RecoveryStatus = "resolved" | "partial" | "ongoing" | "unknown";

export type DurationBasis = "actual" | "announcement_span" | "both" | "unknown";

export type DownstreamDurationBasis = "actual" | "announcement_span" | "unknown";

export type TimestampPrecision = "day" | "minute";

export type StartedAtPrecision =
  | "minute"
  | "hour"
  | "day"
  | "approximate"
  | "first_report"
  | "unknown";

export type RootCauseStatus = "confirmed" | "preliminary" | "unknown";

export type SourceType =
  | "official_postmortem"
  | "status_page"
  | "media"
  | "third_party";

export interface DownstreamImpact {
  service: string;
  provider: string | null;
  duration_basis: DownstreamDurationBasis;
  duration_minutes: number | null;
  duration_text: string | null;
  affected_scope: string | null;
  source_label: string | null;
  source_url: string | null;
}

export interface IncidentSource {
  label: string;
  url: string;
  type: SourceType;
}

export interface IncidentRecord {
  id: string;
  service: string;
  provider: string;
  category: string;
  year: number;
  started_at: string;
  started_at_precision: StartedAtPrecision;
  started_at_label: string | null;
  ended_at: string | null;
  ended_at_precision: TimestampPrecision | null;
  recovery_status: RecoveryStatus;
  duration_basis: DurationBasis;
  actual_duration_minutes: number | null;
  actual_duration_text: string | null;
  announcement_span_minutes: number | null;
  announcement_span_text: string | null;
  duration_note: string | null;
  affected_regions: string[];
  affected_features: string[];
  impact_summary: string | null;
  root_cause: string | null;
  root_cause_status: RootCauseStatus;
  upstream_note: string | null;
  is_merged_upstream: boolean;
  downstream_impacts: DownstreamImpact[];
  downstream_providers: string[];
  sources: IncidentSource[];
  verified_at: string | null;
  verified_at_precision: TimestampPrecision | null;
  created_at: string;
  updated_at: string;
}

export interface NormalizedIncidentInput {
  id: string;
  service: string;
  provider: string;
  category: string;
  year: number;
  started_at: string;
  started_at_precision: StartedAtPrecision;
  started_at_label: string | null;
  ended_at: string | null;
  ended_at_precision: TimestampPrecision | null;
  recovery_status: RecoveryStatus;
  duration_basis: DurationBasis;
  actual_duration_minutes: number | null;
  actual_duration_text: string | null;
  announcement_span_minutes: number | null;
  announcement_span_text: string | null;
  duration_note: string | null;
  affected_regions: string[];
  affected_features: string[];
  impact_summary: string | null;
  root_cause: string | null;
  root_cause_status: RootCauseStatus;
  upstream_note: string | null;
  downstream_impacts: DownstreamImpact[];
  downstream_providers: string[];
  sources: IncidentSource[];
  search_text: string;
  content_hash: string;
  verified_at: string | null;
  verified_at_precision: TimestampPrecision | null;
}

export interface IncidentRow {
  id: string;
  service: string;
  provider: string;
  category: string;
  year: number;
  started_at: string;
  started_at_precision: string;
  started_at_label: string | null;
  ended_at: string | null;
  ended_at_precision: string | null;
  recovery_status: string;
  duration_basis: string;
  actual_duration_minutes: number | null;
  actual_duration_text: string | null;
  announcement_span_minutes: number | null;
  announcement_span_text: string | null;
  duration_note: string | null;
  affected_regions_json: string;
  affected_features_json: string;
  impact_summary: string | null;
  root_cause: string | null;
  root_cause_status: string;
  upstream_note: string | null;
  downstream_impacts_json: string;
  downstream_providers_json: string;
  sources_json: string;
  search_text: string;
  content_hash: string;
  verified_at: string | null;
  verified_at_precision: string | null;
  created_at: string;
  updated_at: string;
}

export type IncidentSelectRow = Omit<IncidentRow, "search_text" | "content_hash">;

export interface IncidentCursor {
  started_at: string;
  id: string;
}

export interface ValidationIssue {
  index?: number;
  id?: string;
  field: string;
  message: string;
}

export type ApiErrorCode =
  | "INVALID_JSON"
  | "INVALID_CONTENT_TYPE"
  | "PAYLOAD_TOO_LARGE"
  | "BATCH_TOO_LARGE"
  | "DUPLICATE_ID_IN_BATCH"
  | "ID_MISMATCH"
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "HTTPS_REQUIRED"
  | "NOT_FOUND"
  | "METHOD_NOT_ALLOWED"
  | "INGEST_NOT_CONFIGURED"
  | "INTERNAL_ERROR";

export interface FacetCount<T = string> {
  value: T;
  count: number;
}

export interface TimelineStats {
  total_incidents: number;
  ongoing_count: number;
  partial_count: number;
  resolved_count: number;
  unknown_status_count: number;
  merged_upstream_count: number;
  actual_duration_count: number;
  announcement_span_only_count: number;
  unknown_duration_count: number;
}

export interface TimelineFiltersMeta {
  years: FacetCount<number>[];
  providers: FacetCount<string>[];
  categories: FacetCount<string>[];
  statuses: FacetCount<RecoveryStatus>[];
  duration_bases: FacetCount<DurationBasis>[];
}

export interface TimelineMeta {
  revision: number;
  last_updated_at: string | null;
  stats: TimelineStats;
  filters: TimelineFiltersMeta;
  recommended_categories: readonly string[];
}

export interface ListIncidentsQuery {
  q?: string;
  year?: number;
  provider?: string;
  category?: string;
  status?: RecoveryStatus;
  duration_basis?: DurationBasis;
  merged_only?: boolean;
  limit: number;
  offset: number;
  cursor?: IncidentCursor;
  include_meta?: boolean;
}

export interface UpsertItemResult {
  id: string;
  action: "inserted" | "updated" | "unchanged";
  updated_at: string;
}

export interface UpsertResponse {
  revision: number;
  last_updated_at: string | null;
  summary: {
    received: number;
    inserted: number;
    updated: number;
    unchanged: number;
  };
  results: UpsertItemResult[];
}

export const MAX_BATCH_SIZE = 200;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MIN_SECRET_LENGTH = 16;
export const MAX_OFFSET = 100_000;
export const MAX_QUERY_PARAM_LENGTH = 200;

export const TIMESTAMP_PRECISIONS: readonly TimestampPrecision[] = [
  "day",
  "minute"
];

export const RECOVERY_STATUSES: readonly RecoveryStatus[] = [
  "resolved",
  "partial",
  "ongoing",
  "unknown"
];

export const DURATION_BASES: readonly DurationBasis[] = [
  "actual",
  "announcement_span",
  "both",
  "unknown"
];

export const DOWNSTREAM_DURATION_BASES: readonly DownstreamDurationBasis[] = [
  "actual",
  "announcement_span",
  "unknown"
];

export const STARTED_AT_PRECISIONS: readonly StartedAtPrecision[] = [
  "minute",
  "hour",
  "day",
  "approximate",
  "first_report",
  "unknown"
];

export const ROOT_CAUSE_STATUSES: readonly RootCauseStatus[] = [
  "confirmed",
  "preliminary",
  "unknown"
];

export const SOURCE_TYPES: readonly SourceType[] = [
  "official_postmortem",
  "status_page",
  "media",
  "third_party"
];

export const RECOMMENDED_CATEGORIES: readonly string[] = [
  "云与网络",
  "AI",
  "办公与通信",
  "开发与 SaaS",
  "支付",
  "社交与内容",
  "其他"
];
