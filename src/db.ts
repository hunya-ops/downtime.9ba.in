import {
  DownstreamImpact,
  DurationBasis,
  FacetCount,
  IncidentCursor,
  IncidentRecord,
  IncidentSelectRow,
  IncidentSource,
  ListIncidentsQuery,
  NormalizedIncidentInput,
  RECOMMENDED_CATEGORIES,
  RecoveryStatus,
  RootCauseStatus,
  StartedAtPrecision,
  TimelineMeta,
  TimestampPrecision,
  UpsertItemResult,
  UpsertResponse
} from "./types";
import { isValidIncidentId } from "./validation";

const INCIDENT_SELECT_COLUMNS = `
  id, service, provider, category, year,
  started_at, started_at_precision, started_at_label,
  ended_at, ended_at_precision,
  recovery_status, duration_basis,
  actual_duration_minutes, actual_duration_text,
  announcement_span_minutes, announcement_span_text, duration_note,
  affected_regions_json, affected_features_json, impact_summary,
  root_cause, root_cause_status, upstream_note,
  downstream_impacts_json, downstream_providers_json, sources_json,
  verified_at, verified_at_precision,
  created_at, updated_at
`;

const CURSOR_ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function normalizePrecision(raw: string | null | undefined): TimestampPrecision | null {
  return raw === "day" || raw === "minute" ? raw : null;
}

export function rowToIncident(row: IncidentSelectRow): IncidentRecord {
  const downstreamImpacts = parseJsonArray<DownstreamImpact>(
    row.downstream_impacts_json
  );
  const downstreamProviders = parseJsonArray<string>(
    row.downstream_providers_json
  );
  const affectedRegions = parseJsonArray<string>(row.affected_regions_json);
  const affectedFeatures = parseJsonArray<string>(row.affected_features_json);
  const sources = parseJsonArray<IncidentSource>(row.sources_json);

  return {
    id: row.id,
    service: row.service,
    provider: row.provider,
    category: row.category,
    year: row.year,
    started_at: row.started_at,
    started_at_precision: row.started_at_precision as StartedAtPrecision,
    started_at_label: row.started_at_label,
    ended_at: row.ended_at,
    ended_at_precision: normalizePrecision(row.ended_at_precision),
    recovery_status: row.recovery_status as RecoveryStatus,
    duration_basis: row.duration_basis as DurationBasis,
    actual_duration_minutes: row.actual_duration_minutes,
    actual_duration_text: row.actual_duration_text,
    announcement_span_minutes: row.announcement_span_minutes,
    announcement_span_text: row.announcement_span_text,
    duration_note: row.duration_note,
    affected_regions: affectedRegions,
    affected_features: affectedFeatures,
    impact_summary: row.impact_summary,
    root_cause: row.root_cause,
    root_cause_status: row.root_cause_status as RootCauseStatus,
    upstream_note: row.upstream_note,
    is_merged_upstream: downstreamImpacts.length > 0,
    downstream_impacts: downstreamImpacts,
    downstream_providers: downstreamProviders,
    sources,
    verified_at: row.verified_at,
    verified_at_precision: normalizePrecision(row.verified_at_precision),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export function encodeCursor(startedAt: string, id: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ s: startedAt, i: id }));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeCursor(raw: string): IncidentCursor | null {
  if (!raw || raw.length > 512) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const binary = atob(padded + "=".repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = JSON.parse(text) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.s !== "string" || typeof obj.i !== "string") return null;
    if (!CURSOR_ISO_UTC_PATTERN.test(obj.s) || !isValidIncidentId(obj.i)) {
      return null;
    }
    return { started_at: obj.s, id: obj.i };
  } catch {
    return null;
  }
}

function escapeLikeToken(token: string): string {
  return token.replace(/[\\%_]/g, "\\$&");
}

interface MetaRow {
  key: string;
  value: string;
}

interface StatsRow {
  total_incidents: number;
  ongoing_count: number | null;
  partial_count: number | null;
  resolved_count: number | null;
  unknown_status_count: number | null;
  merged_upstream_count: number | null;
  actual_duration_count: number | null;
  announcement_span_only_count: number | null;
  unknown_duration_count: number | null;
}

function parseMetaRows(rows: MetaRow[] | undefined): {
  revision: number;
  last_updated_at: string | null;
} {
  let revision = 0;
  let lastUpdatedAt: string | null = null;
  for (const row of rows ?? []) {
    if (row.key === "revision") {
      const parsed = Number(row.value);
      revision = Number.isFinite(parsed) ? parsed : 0;
    } else if (row.key === "last_updated_at") {
      lastUpdatedAt = row.value || null;
    }
  }
  return { revision, last_updated_at: lastUpdatedAt };
}

function prepareMetaStatements(db: D1Database): D1PreparedStatement[] {
  return [
    db.prepare(
      "SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at')"
    ),
    db.prepare(
      `SELECT
        COUNT(*) AS total_incidents,
        SUM(CASE WHEN recovery_status = 'ongoing' THEN 1 ELSE 0 END) AS ongoing_count,
        SUM(CASE WHEN recovery_status = 'partial' THEN 1 ELSE 0 END) AS partial_count,
        SUM(CASE WHEN recovery_status = 'resolved' THEN 1 ELSE 0 END) AS resolved_count,
        SUM(CASE WHEN recovery_status = 'unknown' THEN 1 ELSE 0 END) AS unknown_status_count,
        SUM(CASE WHEN downstream_impacts_json != '[]' THEN 1 ELSE 0 END) AS merged_upstream_count,
        SUM(CASE WHEN duration_basis IN ('actual', 'both') THEN 1 ELSE 0 END) AS actual_duration_count,
        SUM(CASE WHEN duration_basis = 'announcement_span' THEN 1 ELSE 0 END) AS announcement_span_only_count,
        SUM(CASE WHEN duration_basis = 'unknown' THEN 1 ELSE 0 END) AS unknown_duration_count
      FROM incidents`
    ),
    db.prepare(
      "SELECT year AS value, COUNT(*) AS count FROM incidents GROUP BY year ORDER BY year DESC"
    ),
    db.prepare(
      `SELECT provider AS value, COUNT(*) AS count
       FROM incident_providers
       GROUP BY provider
       ORDER BY count DESC, provider ASC`
    ),
    db.prepare(
      "SELECT category AS value, COUNT(*) AS count FROM incidents GROUP BY category ORDER BY count DESC, category ASC"
    ),
    db.prepare(
      "SELECT recovery_status AS value, COUNT(*) AS count FROM incidents GROUP BY recovery_status ORDER BY count DESC, recovery_status ASC"
    ),
    // Mutually exclusive distribution across duration_basis enum values.
    db.prepare(
      "SELECT duration_basis AS value, COUNT(*) AS count FROM incidents GROUP BY duration_basis ORDER BY count DESC, duration_basis ASC"
    )
  ];
}

function buildTimelineMeta(results: D1Result<unknown>[]): TimelineMeta {
  const metaRows = results[0]?.results as MetaRow[] | undefined;
  const statsRow = (results[1]?.results?.[0] as StatsRow | undefined) ?? undefined;
  const yearRows = results[2]?.results as FacetCount<number>[] | undefined;
  const providerRows = results[3]?.results as FacetCount<string>[] | undefined;
  const categoryRows = results[4]?.results as FacetCount<string>[] | undefined;
  const statusRows = results[5]?.results as FacetCount<RecoveryStatus>[] | undefined;
  const basisRows = results[6]?.results as FacetCount<DurationBasis>[] | undefined;

  const { revision, last_updated_at } = parseMetaRows(metaRows);

  return {
    revision,
    last_updated_at,
    stats: {
      total_incidents: Number(statsRow?.total_incidents ?? 0),
      ongoing_count: Number(statsRow?.ongoing_count ?? 0),
      partial_count: Number(statsRow?.partial_count ?? 0),
      resolved_count: Number(statsRow?.resolved_count ?? 0),
      unknown_status_count: Number(statsRow?.unknown_status_count ?? 0),
      merged_upstream_count: Number(statsRow?.merged_upstream_count ?? 0),
      actual_duration_count: Number(statsRow?.actual_duration_count ?? 0),
      announcement_span_only_count: Number(
        statsRow?.announcement_span_only_count ?? 0
      ),
      unknown_duration_count: Number(statsRow?.unknown_duration_count ?? 0)
    },
    filters: {
      years: (yearRows ?? []).map((r) => ({
        value: Number(r.value),
        count: Number(r.count)
      })),
      providers: (providerRows ?? []).map((r) => ({
        value: r.value,
        count: Number(r.count)
      })),
      categories: (categoryRows ?? []).map((r) => ({
        value: r.value,
        count: Number(r.count)
      })),
      statuses: (statusRows ?? []).map((r) => ({
        value: r.value,
        count: Number(r.count)
      })),
      duration_bases: (basisRows ?? []).map((r) => ({
        value: r.value,
        count: Number(r.count)
      }))
    },
    recommended_categories: RECOMMENDED_CATEGORIES
  };
}

export async function getHealthSnapshot(db: D1Database): Promise<{
  incident_count: number;
  revision: number;
  last_updated_at: string | null;
}> {
  const results = await db.batch([
    db.prepare("SELECT COUNT(*) AS count FROM incidents"),
    db.prepare(
      "SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at')"
    )
  ]);

  const countRow = results[0]?.results?.[0] as { count: number } | undefined;
  const metaRows = results[1]?.results as MetaRow[] | undefined;
  const { revision, last_updated_at } = parseMetaRows(metaRows);

  return {
    incident_count: Number(countRow?.count ?? 0),
    revision,
    last_updated_at
  };
}

export async function getTimelineMeta(db: D1Database): Promise<TimelineMeta> {
  const results = await db.batch(prepareMetaStatements(db));
  return buildTimelineMeta(results);
}

export async function listIncidents(
  db: D1Database,
  query: ListIncidentsQuery
): Promise<{
  total: number;
  limit: number;
  offset: number;
  next_cursor: string | null;
  revision: number;
  last_updated_at: string | null;
  incidents: IncidentRecord[];
  meta?: TimelineMeta;
}> {
  const whereClauses: string[] = [];
  const params: (string | number)[] = [];

  if (query.year !== undefined) {
    whereClauses.push("year = ?");
    params.push(query.year);
  }

  if (query.category) {
    whereClauses.push("category = ?");
    params.push(query.category);
  }

  if (query.status) {
    whereClauses.push("recovery_status = ?");
    params.push(query.status);
  }

  if (query.duration_basis) {
    if (query.duration_basis === "actual") {
      whereClauses.push("duration_basis IN ('actual', 'both')");
    } else if (query.duration_basis === "announcement_span") {
      whereClauses.push("duration_basis IN ('announcement_span', 'both')");
    } else {
      whereClauses.push("duration_basis = ?");
      params.push(query.duration_basis);
    }
  }

  if (query.merged_only) {
    whereClauses.push("downstream_impacts_json != '[]'");
  }

  if (query.provider) {
    whereClauses.push(
      "id IN (SELECT incident_id FROM incident_providers WHERE provider = ?)"
    );
    params.push(query.provider);
  }

  if (query.q) {
    const tokens = query.q
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .slice(0, 8);
    for (const token of tokens) {
      whereClauses.push("search_text LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikeToken(token)}%`);
    }
  }

  const baseWhereSql =
    whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  const countStmt = db
    .prepare(`SELECT COUNT(*) AS total FROM incidents ${baseWhereSql}`)
    .bind(...params);

  const pageClauses = [...whereClauses];
  const pageParams = [...params];
  if (query.cursor) {
    pageClauses.push("(started_at, id) < (?, ?)");
    pageParams.push(query.cursor.started_at, query.cursor.id);
  }
  const pageWhereSql =
    pageClauses.length > 0 ? `WHERE ${pageClauses.join(" AND ")}` : "";

  const fetchLimit = query.limit + 1;
  const listStmt = query.cursor
    ? db
        .prepare(
          `SELECT ${INCIDENT_SELECT_COLUMNS}
           FROM incidents ${pageWhereSql}
           ORDER BY started_at DESC, id DESC
           LIMIT ?`
        )
        .bind(...pageParams, fetchLimit)
    : db
        .prepare(
          `SELECT ${INCIDENT_SELECT_COLUMNS}
           FROM incidents ${pageWhereSql}
           ORDER BY started_at DESC, id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...pageParams, fetchLimit, query.offset);

  const includeMeta = query.include_meta !== false;

  if (!includeMeta) {
    const results = await db.batch([
      countStmt,
      listStmt,
      db.prepare(
        "SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at')"
      )
    ]);
    const countRow = results[0]?.results?.[0] as { total: number } | undefined;
    const rawRows = (results[1]?.results as IncidentSelectRow[] | undefined) ?? [];
    const metaRows = results[2]?.results as MetaRow[] | undefined;
    const { revision, last_updated_at } = parseMetaRows(metaRows);

    const hasMore = rawRows.length > query.limit;
    const pageRows = hasMore ? rawRows.slice(0, query.limit) : rawRows;
    const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;

    return {
      total: Number(countRow?.total ?? 0),
      limit: query.limit,
      offset: query.cursor ? 0 : query.offset,
      next_cursor:
        hasMore && lastRow ? encodeCursor(lastRow.started_at, lastRow.id) : null,
      revision,
      last_updated_at,
      incidents: pageRows.map(rowToIncident)
    };
  }

  const results = await db.batch([
    countStmt,
    listStmt,
    ...prepareMetaStatements(db)
  ]);

  const countRow = results[0]?.results?.[0] as { total: number } | undefined;
  const rawRows = (results[1]?.results as IncidentSelectRow[] | undefined) ?? [];
  const meta = buildTimelineMeta(results.slice(2));

  const hasMore = rawRows.length > query.limit;
  const pageRows = hasMore ? rawRows.slice(0, query.limit) : rawRows;
  const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;

  return {
    total: Number(countRow?.total ?? 0),
    limit: query.limit,
    offset: query.cursor ? 0 : query.offset,
    next_cursor:
      hasMore && lastRow ? encodeCursor(lastRow.started_at, lastRow.id) : null,
    revision: meta.revision,
    last_updated_at: meta.last_updated_at,
    incidents: pageRows.map(rowToIncident),
    meta
  };
}

export async function getIncidentById(
  db: D1Database,
  id: string
): Promise<IncidentRecord | null> {
  const row = await db
    .prepare(`SELECT ${INCIDENT_SELECT_COLUMNS} FROM incidents WHERE id = ?`)
    .bind(id)
    .first<IncidentSelectRow>();
  return row ? rowToIncident(row) : null;
}

export async function getIncidentWithMeta(
  db: D1Database,
  id: string
): Promise<{
  incident: IncidentRecord | null;
  revision: number;
  last_updated_at: string | null;
}> {
  const results = await db.batch([
    db
      .prepare(`SELECT ${INCIDENT_SELECT_COLUMNS} FROM incidents WHERE id = ?`)
      .bind(id),
    db.prepare(
      "SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at')"
    )
  ]);
  const row = results[0]?.results?.[0] as IncidentSelectRow | undefined;
  const metaRows = results[1]?.results as MetaRow[] | undefined;
  const { revision, last_updated_at } = parseMetaRows(metaRows);
  return {
    incident: row ? rowToIncident(row) : null,
    revision,
    last_updated_at
  };
}

interface ExistingHashRow {
  id: string;
  content_hash: string;
  updated_at: string;
}

export async function upsertIncidents(
  db: D1Database,
  items: NormalizedIncidentInput[],
  options?: { returnSingleId?: string }
): Promise<UpsertResponse & { incident?: IncidentRecord | null }> {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const idsJson = JSON.stringify(items.map((item) => item.id));
  const incomingPairsJson = JSON.stringify(
    items.map((item) => [item.id, item.content_hash])
  );

  const hasChangesCondition = `(
    SELECT COUNT(*)
    FROM json_each(?) AS incoming
    JOIN incidents i
      ON i.id = json_extract(incoming.value, '$[0]')
     AND i.content_hash = json_extract(incoming.value, '$[1]')
  ) < ?`;

  // Execute pre-write snapshot, conditional metadata bump, conditional upserts,
  // and post-write readback in ONE atomic D1 batch so concurrent writes are strictly serializable.
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT id, content_hash, updated_at
         FROM incidents
         WHERE id IN (SELECT value FROM json_each(?))`
      )
      .bind(idsJson),
    db
      .prepare(
        `INSERT INTO timeline_meta (key, value, updated_at)
         SELECT 'revision', '1', ?
         WHERE ${hasChangesCondition}
         ON CONFLICT(key) DO UPDATE SET
           value = CAST(CAST(value AS INTEGER) + 1 AS TEXT),
           updated_at = excluded.updated_at`
      )
      .bind(now, incomingPairsJson, items.length),
    db
      .prepare(
        `INSERT INTO timeline_meta (key, value, updated_at)
         SELECT 'last_updated_at', ?, ?
         WHERE ${hasChangesCondition}
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`
      )
      .bind(now, now, incomingPairsJson, items.length)
  ];

  for (const item of items) {
    statements.push(
      db
        .prepare(
          `INSERT INTO incidents (
            id, service, provider, category, year,
            started_at, started_at_precision, started_at_label,
            ended_at, ended_at_precision,
            recovery_status, duration_basis,
            actual_duration_minutes, actual_duration_text,
            announcement_span_minutes, announcement_span_text, duration_note,
            affected_regions_json, affected_features_json, impact_summary,
            root_cause, root_cause_status, upstream_note,
            downstream_impacts_json, downstream_providers_json, sources_json,
            search_text, content_hash,
            verified_at, verified_at_precision,
            created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?,
            ?, ?,
            ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?,
            ?, ?,
            ?, ?
          )
          ON CONFLICT(id) DO UPDATE SET
            service = excluded.service,
            provider = excluded.provider,
            category = excluded.category,
            year = excluded.year,
            started_at = excluded.started_at,
            started_at_precision = excluded.started_at_precision,
            started_at_label = excluded.started_at_label,
            ended_at = excluded.ended_at,
            ended_at_precision = excluded.ended_at_precision,
            recovery_status = excluded.recovery_status,
            duration_basis = excluded.duration_basis,
            actual_duration_minutes = excluded.actual_duration_minutes,
            actual_duration_text = excluded.actual_duration_text,
            announcement_span_minutes = excluded.announcement_span_minutes,
            announcement_span_text = excluded.announcement_span_text,
            duration_note = excluded.duration_note,
            affected_regions_json = excluded.affected_regions_json,
            affected_features_json = excluded.affected_features_json,
            impact_summary = excluded.impact_summary,
            root_cause = excluded.root_cause,
            root_cause_status = excluded.root_cause_status,
            upstream_note = excluded.upstream_note,
            downstream_impacts_json = excluded.downstream_impacts_json,
            downstream_providers_json = excluded.downstream_providers_json,
            sources_json = excluded.sources_json,
            search_text = excluded.search_text,
            content_hash = excluded.content_hash,
            verified_at = excluded.verified_at,
            verified_at_precision = excluded.verified_at_precision,
            updated_at = excluded.updated_at
          WHERE incidents.content_hash != excluded.content_hash`
        )
        .bind(
          item.id,
          item.service,
          item.provider,
          item.category,
          item.year,
          item.started_at,
          item.started_at_precision,
          item.started_at_label,
          item.ended_at,
          item.ended_at_precision,
          item.recovery_status,
          item.duration_basis,
          item.actual_duration_minutes,
          item.actual_duration_text,
          item.announcement_span_minutes,
          item.announcement_span_text,
          item.duration_note,
          JSON.stringify(item.affected_regions),
          JSON.stringify(item.affected_features),
          item.impact_summary,
          item.root_cause,
          item.root_cause_status,
          item.upstream_note,
          JSON.stringify(item.downstream_impacts),
          JSON.stringify(item.downstream_providers),
          JSON.stringify(item.sources),
          item.search_text,
          item.content_hash,
          item.verified_at,
          item.verified_at_precision,
          now,
          now
        )
    );
  }

  const metaIndex = statements.length;
  statements.push(
    db.prepare(
      "SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at')"
    )
  );

  let singleIndex = -1;
  if (options?.returnSingleId) {
    singleIndex = statements.length;
    statements.push(
      db
        .prepare(`SELECT ${INCIDENT_SELECT_COLUMNS} FROM incidents WHERE id = ?`)
        .bind(options.returnSingleId)
    );
  }

  const batchResults = await db.batch(statements);

  const existingRows = (batchResults[0]?.results as ExistingHashRow[] | undefined) ?? [];
  const existingMap = new Map<string, ExistingHashRow>();
  for (const row of existingRows) {
    existingMap.set(row.id, row);
  }

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  const results: UpsertItemResult[] = [];

  for (const item of items) {
    const existing = existingMap.get(item.id);
    if (!existing) {
      inserted += 1;
      results.push({ id: item.id, action: "inserted", updated_at: now });
    } else if (existing.content_hash === item.content_hash) {
      unchanged += 1;
      results.push({
        id: item.id,
        action: "unchanged",
        updated_at: existing.updated_at
      });
    } else {
      updated += 1;
      results.push({ id: item.id, action: "updated", updated_at: now });
    }
  }

  const metaRows = batchResults[metaIndex]?.results as MetaRow[] | undefined;
  const { revision, last_updated_at } = parseMetaRows(metaRows);

  const response: UpsertResponse & { incident?: IncidentRecord | null } = {
    revision,
    last_updated_at,
    summary: {
      received: items.length,
      inserted,
      updated,
      unchanged
    },
    results
  };

  if (singleIndex >= 0) {
    const savedRow = batchResults[singleIndex]?.results?.[0] as
      | IncidentSelectRow
      | undefined;
    response.incident = savedRow ? rowToIncident(savedRow) : null;
  }

  return response;
}

export async function deleteIncidentById(
  db: D1Database,
  id: string
): Promise<{ deleted: boolean; revision: number; last_updated_at: string | null }> {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const batchResults = await db.batch([
    db
      .prepare(
        `INSERT INTO timeline_meta (key, value, updated_at)
         SELECT 'revision', '1', ?
         WHERE EXISTS (SELECT 1 FROM incidents WHERE id = ?)
         ON CONFLICT(key) DO UPDATE SET
           value = CAST(CAST(value AS INTEGER) + 1 AS TEXT),
           updated_at = excluded.updated_at`
      )
      .bind(now, id),
    db
      .prepare(
        `INSERT INTO timeline_meta (key, value, updated_at)
         SELECT 'last_updated_at', ?, ?
         WHERE EXISTS (SELECT 1 FROM incidents WHERE id = ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`
      )
      .bind(now, now, id),
    db.prepare("DELETE FROM incidents WHERE id = ? RETURNING id").bind(id),
    db.prepare(
      "SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at')"
    )
  ]);

  const deletedRows = (batchResults[2]?.results as { id: string }[] | undefined) ?? [];
  const metaRows = batchResults[3]?.results as MetaRow[] | undefined;
  const { revision, last_updated_at } = parseMetaRows(metaRows);

  return {
    deleted: deletedRows.length > 0,
    revision,
    last_updated_at
  };
}
