import {
  DownstreamImpact,
  DurationBasis,
  FacetCount,
  IncidentRecord,
  IncidentRow,
  IncidentSource,
  ListIncidentsQuery,
  NormalizedIncidentInput,
  RECOMMENDED_CATEGORIES,
  RecoveryStatus,
  RootCauseStatus,
  StartedAtPrecision,
  TimelineMeta,
  UpsertItemResult,
  UpsertResponse
} from "./types";

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function rowToIncident(row: IncidentRow): IncidentRecord {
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
    created_at: row.created_at,
    updated_at: row.updated_at
  };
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

export async function getHealthSnapshot(db: D1Database): Promise<{
  incident_count: number;
  revision: number;
  last_updated_at: string | null;
}> {
  const [countResult, metaResult] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS count FROM incidents").first<{ count: number }>(),
    db
      .prepare(
        "SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at')"
      )
      .all<MetaRow>()
  ]);

  let revision = 0;
  let lastUpdatedAt: string | null = null;
  for (const row of metaResult.results ?? []) {
    if (row.key === "revision") {
      const parsed = Number(row.value);
      revision = Number.isFinite(parsed) ? parsed : 0;
    } else if (row.key === "last_updated_at") {
      lastUpdatedAt = row.value || null;
    }
  }

  return {
    incident_count: Number(countResult?.count ?? 0),
    revision,
    last_updated_at: lastUpdatedAt
  };
}

export async function getTimelineMeta(db: D1Database): Promise<TimelineMeta> {
  const [metaRows, statsRow, yearRows, providerRows, categoryRows, statusRows, basisRows] =
    await Promise.all([
      db
        .prepare(
          "SELECT key, value FROM timeline_meta WHERE key IN ('revision', 'last_updated_at')"
        )
        .all<MetaRow>(),
      db
        .prepare(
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
        )
        .first<StatsRow>(),
      db
        .prepare(
          "SELECT year AS value, COUNT(*) AS count FROM incidents GROUP BY year ORDER BY year DESC"
        )
        .all<FacetCount<number>>(),
      db
        .prepare(
          `SELECT provider AS value, COUNT(*) AS count FROM (
            SELECT id, provider FROM incidents
            UNION
            SELECT i.id, j.value AS provider
            FROM incidents i, json_each(i.downstream_providers_json) j
            WHERE j.value != ''
          )
          GROUP BY provider
          ORDER BY count DESC, provider ASC`
        )
        .all<FacetCount<string>>(),
      db
        .prepare(
          "SELECT category AS value, COUNT(*) AS count FROM incidents GROUP BY category ORDER BY count DESC, category ASC"
        )
        .all<FacetCount<string>>(),
      db
        .prepare(
          "SELECT recovery_status AS value, COUNT(*) AS count FROM incidents GROUP BY recovery_status ORDER BY count DESC, recovery_status ASC"
        )
        .all<FacetCount<RecoveryStatus>>(),
      db
        .prepare(
          "SELECT duration_basis AS value, COUNT(*) AS count FROM incidents GROUP BY duration_basis ORDER BY count DESC, duration_basis ASC"
        )
        .all<FacetCount<DurationBasis>>()
    ]);

  let revision = 0;
  let lastUpdatedAt: string | null = null;
  for (const row of metaRows.results ?? []) {
    if (row.key === "revision") {
      const parsed = Number(row.value);
      revision = Number.isFinite(parsed) ? parsed : 0;
    } else if (row.key === "last_updated_at") {
      lastUpdatedAt = row.value || null;
    }
  }

  return {
    revision,
    last_updated_at: lastUpdatedAt,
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
      years: (yearRows.results ?? []).map((r) => ({
        value: Number(r.value),
        count: Number(r.count)
      })),
      providers: (providerRows.results ?? []).map((r) => ({
        value: r.value,
        count: Number(r.count)
      })),
      categories: (categoryRows.results ?? []).map((r) => ({
        value: r.value,
        count: Number(r.count)
      })),
      statuses: (statusRows.results ?? []).map((r) => ({
        value: r.value,
        count: Number(r.count)
      })),
      duration_bases: (basisRows.results ?? []).map((r) => ({
        value: r.value,
        count: Number(r.count)
      }))
    },
    recommended_categories: RECOMMENDED_CATEGORIES
  };
}

export async function listIncidents(
  db: D1Database,
  query: ListIncidentsQuery
): Promise<{
  total: number;
  limit: number;
  offset: number;
  incidents: IncidentRecord[];
  meta: TimelineMeta;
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
      "(provider = ? OR EXISTS (SELECT 1 FROM json_each(downstream_providers_json) WHERE value = ?))"
    );
    params.push(query.provider, query.provider);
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

  const whereSql =
    whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  const countStmt = db
    .prepare(`SELECT COUNT(*) AS total FROM incidents ${whereSql}`)
    .bind(...params);

  const listStmt = db
    .prepare(
      `SELECT * FROM incidents ${whereSql} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`
    )
    .bind(...params, query.limit, query.offset);

  const [countRow, listRows, meta] = await Promise.all([
    countStmt.first<{ total: number }>(),
    listStmt.all<IncidentRow>(),
    getTimelineMeta(db)
  ]);

  return {
    total: Number(countRow?.total ?? 0),
    limit: query.limit,
    offset: query.offset,
    incidents: (listRows.results ?? []).map(rowToIncident),
    meta
  };
}

export async function getIncidentById(
  db: D1Database,
  id: string
): Promise<IncidentRecord | null> {
  const row = await db
    .prepare("SELECT * FROM incidents WHERE id = ?")
    .bind(id)
    .first<IncidentRow>();
  return row ? rowToIncident(row) : null;
}

interface ExistingHashRow {
  id: string;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

export async function upsertIncidents(
  db: D1Database,
  items: NormalizedIncidentInput[]
): Promise<UpsertResponse> {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const ids = items.map((item) => item.id);
  const existingMap = new Map<string, ExistingHashRow>();

  // D1/SQLite max bound params is well above 200; chunk by 100 for safety.
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const placeholders = chunk.map(() => "?").join(", ");
    const existingRows = await db
      .prepare(
        `SELECT id, content_hash, created_at, updated_at FROM incidents WHERE id IN (${placeholders})`
      )
      .bind(...chunk)
      .all<ExistingHashRow>();
    for (const row of existingRows.results ?? []) {
      existingMap.set(row.id, row);
    }
  }

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  const results: UpsertItemResult[] = [];
  const statements: D1PreparedStatement[] = [];

  for (const item of items) {
    const existing = existingMap.get(item.id);
    if (existing && existing.content_hash === item.content_hash) {
      unchanged += 1;
      results.push({
        id: item.id,
        action: "unchanged",
        updated_at: existing.updated_at
      });
      continue;
    }

    const action: "inserted" | "updated" = existing ? "updated" : "inserted";
    if (action === "inserted") inserted += 1;
    else updated += 1;

    results.push({
      id: item.id,
      action,
      updated_at: now
    });

    statements.push(
      db
        .prepare(
          `INSERT INTO incidents (
            id, service, provider, category, year,
            started_at, started_at_precision, started_at_label, ended_at,
            recovery_status, duration_basis,
            actual_duration_minutes, actual_duration_text,
            announcement_span_minutes, announcement_span_text, duration_note,
            affected_regions_json, affected_features_json, impact_summary,
            root_cause, root_cause_status, upstream_note,
            downstream_impacts_json, downstream_providers_json, sources_json,
            search_text, content_hash, verified_at, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?,
            ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?, ?, ?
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
            updated_at = excluded.updated_at`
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
          existing?.created_at ?? now,
          now
        )
    );
  }

  if (statements.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO timeline_meta (key, value, updated_at)
           VALUES ('revision', '1', ?)
           ON CONFLICT(key) DO UPDATE SET
             value = CAST(CAST(value AS INTEGER) + 1 AS TEXT),
             updated_at = excluded.updated_at`
        )
        .bind(now)
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO timeline_meta (key, value, updated_at)
           VALUES ('last_updated_at', ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             updated_at = excluded.updated_at`
        )
        .bind(now, now)
    );
    await db.batch(statements);
  }

  const snapshot = await getHealthSnapshot(db);

  return {
    revision: snapshot.revision,
    last_updated_at: snapshot.last_updated_at,
    summary: {
      received: items.length,
      inserted,
      updated,
      unchanged
    },
    results
  };
}

export async function deleteIncidentById(
  db: D1Database,
  id: string
): Promise<{ deleted: boolean; revision: number; last_updated_at: string | null }> {
  const existing = await db
    .prepare("SELECT id FROM incidents WHERE id = ?")
    .bind(id)
    .first<{ id: string }>();

  if (!existing) {
    const snapshot = await getHealthSnapshot(db);
    return {
      deleted: false,
      revision: snapshot.revision,
      last_updated_at: snapshot.last_updated_at
    };
  }

  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  await db.batch([
    db.prepare("DELETE FROM incidents WHERE id = ?").bind(id),
    db
      .prepare(
        `INSERT INTO timeline_meta (key, value, updated_at)
         VALUES ('revision', '1', ?)
         ON CONFLICT(key) DO UPDATE SET
           value = CAST(CAST(value AS INTEGER) + 1 AS TEXT),
           updated_at = excluded.updated_at`
      )
      .bind(now),
    db
      .prepare(
        `INSERT INTO timeline_meta (key, value, updated_at)
         VALUES ('last_updated_at', ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`
      )
      .bind(now, now)
  ]);

  const snapshot = await getHealthSnapshot(db);
  return {
    deleted: true,
    revision: snapshot.revision,
    last_updated_at: snapshot.last_updated_at
  };
}
