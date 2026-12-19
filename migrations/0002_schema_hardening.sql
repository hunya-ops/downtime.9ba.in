-- Schema hardening:
-- 1. Preserve date/datetime granularity for ended_at and verified_at.
-- 2. Maintain deduplicated incident_providers lookup table via triggers so
--    provider filtering & facets avoid scanning json_each(downstream_providers_json)
--    and stay consistent across legacy and new write paths.

ALTER TABLE incidents ADD COLUMN ended_at_precision TEXT;
ALTER TABLE incidents ADD COLUMN verified_at_precision TEXT;

CREATE TABLE IF NOT EXISTS incident_providers (
  provider TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  PRIMARY KEY (provider, incident_id),
  FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_incident_providers_incident_id
  ON incident_providers (incident_id);

-- Idempotent backfill for existing rows from migration 0001.
INSERT OR IGNORE INTO incident_providers (provider, incident_id)
SELECT provider, id FROM incidents WHERE provider != '';

INSERT OR IGNORE INTO incident_providers (provider, incident_id)
SELECT j.value, i.id
FROM incidents i, json_each(i.downstream_providers_json) j
WHERE j.value != '';

-- Keep incident_providers synchronized automatically on insert/update/delete.
-- Use UNION deduplication instead of INSERT OR IGNORE because SQLite propagates
-- outer INSERT ... ON CONFLICT DO UPDATE conflict resolution into triggers.
-- Unchanged rows or updates not touching provider columns do not touch the lookup table.
DROP TRIGGER IF EXISTS trg_incidents_ai_providers;
CREATE TRIGGER trg_incidents_ai_providers
AFTER INSERT ON incidents
BEGIN
  INSERT INTO incident_providers (provider, incident_id)
  SELECT NEW.provider, NEW.id WHERE NEW.provider != ''
  UNION
  SELECT j.value, NEW.id FROM json_each(NEW.downstream_providers_json) j WHERE j.value != '';
END;

DROP TRIGGER IF EXISTS trg_incidents_au_providers;
CREATE TRIGGER trg_incidents_au_providers
AFTER UPDATE OF provider, downstream_providers_json ON incidents
WHEN OLD.provider != NEW.provider OR OLD.downstream_providers_json != NEW.downstream_providers_json
BEGIN
  DELETE FROM incident_providers WHERE incident_id = NEW.id;
  INSERT INTO incident_providers (provider, incident_id)
  SELECT NEW.provider, NEW.id WHERE NEW.provider != ''
  UNION
  SELECT j.value, NEW.id FROM json_each(NEW.downstream_providers_json) j WHERE j.value != '';
END;

DROP TRIGGER IF EXISTS trg_incidents_ad_providers;
CREATE TRIGGER trg_incidents_ad_providers
AFTER DELETE ON incidents
BEGIN
  DELETE FROM incident_providers WHERE incident_id = OLD.id;
END;
