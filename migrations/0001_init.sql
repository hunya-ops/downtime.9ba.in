-- Global Service Outage Timeline (downtime.9ba.in)
-- Initial Cloudflare D1 schema

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY NOT NULL,
  service TEXT NOT NULL,
  provider TEXT NOT NULL,
  category TEXT NOT NULL,
  year INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  started_at_precision TEXT NOT NULL DEFAULT 'minute',
  started_at_label TEXT,
  ended_at TEXT,
  recovery_status TEXT NOT NULL,
  duration_basis TEXT NOT NULL,
  actual_duration_minutes INTEGER,
  actual_duration_text TEXT,
  announcement_span_minutes INTEGER,
  announcement_span_text TEXT,
  duration_note TEXT,
  affected_regions_json TEXT NOT NULL DEFAULT '[]',
  affected_features_json TEXT NOT NULL DEFAULT '[]',
  impact_summary TEXT,
  root_cause TEXT,
  root_cause_status TEXT NOT NULL DEFAULT 'unknown',
  upstream_note TEXT,
  downstream_impacts_json TEXT NOT NULL DEFAULT '[]',
  downstream_providers_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  search_text TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_incidents_started_at
  ON incidents (started_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_year
  ON incidents (year DESC, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_provider
  ON incidents (provider);

CREATE INDEX IF NOT EXISTS idx_incidents_category
  ON incidents (category);

CREATE INDEX IF NOT EXISTS idx_incidents_status
  ON incidents (recovery_status);

CREATE INDEX IF NOT EXISTS idx_incidents_duration_basis
  ON incidents (duration_basis);

CREATE TABLE IF NOT EXISTS timeline_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO timeline_meta (key, value, updated_at)
VALUES ('revision', '0', '1970-01-01T00:00:00Z');

INSERT OR IGNORE INTO timeline_meta (key, value, updated_at)
VALUES ('last_updated_at', '', '1970-01-01T00:00:00Z');
