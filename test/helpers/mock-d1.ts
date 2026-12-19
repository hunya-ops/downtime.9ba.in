import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

type SQLParam = string | number | bigint | Uint8Array | null;

function validateD1BindParam(value: unknown, idx: number): SQLParam {
  if (value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError(
    `D1 bind parameter at index ${idx} has unsupported type '${typeof value}'. Expected string, number, bigint, boolean, Uint8Array, or null.`
  );
}

function isRowReturningQuery(query: string): boolean {
  const trimmed = query.trim().replace(/^(?:--.*\n\s*)+/, "").toUpperCase();
  return (
    trimmed.startsWith("SELECT") ||
    trimmed.startsWith("WITH") ||
    trimmed.startsWith("PRAGMA") ||
    trimmed.startsWith("EXPLAIN") ||
    /\bRETURNING\b/.test(trimmed)
  );
}

class MockPreparedStatement {
  private readonly db: DatabaseSync;
  private readonly query: string;
  private readonly params: SQLParam[];

  constructor(db: DatabaseSync, query: string, params: SQLParam[] = []) {
    this.db = db;
    this.query = query;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    const normalized = values.map((v, i) => validateD1BindParam(v, i));
    return new MockPreparedStatement(
      this.db,
      this.query,
      normalized
    ) as unknown as D1PreparedStatement;
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.query);
    const row = stmt.get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] ?? null) as T | null;
    }
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.params) as T[];
    return {
      success: true,
      results: rows,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: rows.length,
        rows_written: 0,
        last_row_id: 0,
        changed_db: false,
        changes: 0
      }
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.query);
    const info = stmt.run(...this.params);
    return {
      success: true,
      results: [],
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0),
        changed_db: Number(info.changes ?? 0) > 0,
        changes: Number(info.changes ?? 0)
      }
    };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.params) as Record<string, unknown>[];
    return rows.map((row) => Object.values(row) as T);
  }

  executeForBatch<T = Record<string, unknown>>(): D1Result<T> {
    const stmt = this.db.prepare(this.query);
    if (isRowReturningQuery(this.query)) {
      const upper = this.query.trim().toUpperCase();
      const isMutationReturning =
        /\bRETURNING\b/.test(upper) &&
        (upper.startsWith("DELETE") ||
          upper.startsWith("INSERT") ||
          upper.startsWith("UPDATE"));
      const rows = stmt.all(...this.params) as T[];
      return {
        success: true,
        results: rows,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: isMutationReturning ? 0 : rows.length,
          rows_written: isMutationReturning ? rows.length : 0,
          last_row_id: 0,
          changed_db: isMutationReturning && rows.length > 0,
          changes: isMutationReturning ? rows.length : 0
        }
      };
    }
    const info = stmt.run(...this.params);
    const changes = Number(info.changes ?? 0);
    return {
      success: true,
      results: [],
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: changes,
        last_row_id: Number(info.lastInsertRowid ?? 0),
        changed_db: changes > 0,
        changes
      }
    };
  }
}

export function createMockD1(options?: { migrations?: string[] }): {
  db: D1Database;
  sqlite: DatabaseSync;
  applyMigration: (filename: string) => void;
  close: () => void;
} {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  const migrationsDir = resolve(process.cwd(), "migrations");
  const migrationFiles =
    options?.migrations ??
    readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

  const applyMigration = (filename: string) => {
    const sql = readFileSync(join(migrationsDir, filename), "utf8");
    sqlite.exec(sql);
  };

  for (const file of migrationFiles) {
    applyMigration(file);
  }

  const mock = {
    prepare(query: string): D1PreparedStatement {
      return new MockPreparedStatement(sqlite, query) as unknown as D1PreparedStatement;
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN TRANSACTION");
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          if (stmt instanceof MockPreparedStatement) {
            results.push(stmt.executeForBatch<T>());
          } else {
            results.push(await stmt.run<T>());
          }
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    }
  };

  return {
    db: mock as unknown as D1Database,
    sqlite,
    applyMigration,
    close: () => sqlite.close()
  };
}

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png"
};

export function createMockAssets(): Fetcher {
  const publicDir = resolve(process.cwd(), "public");
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const pathname = new URL(rawUrl).pathname;
      if (pathname === "/_headers" || pathname.includes("..")) {
        return new Response("Not Found", { status: 404 });
      }
      const normalized = pathname.endsWith("/")
        ? `${pathname}index.html`
        : pathname;
      const candidate = resolve(publicDir, normalized.replace(/^\/+/, ""));
      if (!candidate.startsWith(publicDir + "/")) {
        return new Response("Not Found", { status: 404 });
      }
      if (!existsSync(candidate) || statSync(candidate).isDirectory()) {
        return new Response("Not Found", { status: 404 });
      }
      const contentType =
        MIME_MAP[extname(candidate)] ?? "application/octet-stream";
      return new Response(readFileSync(candidate), {
        status: 200,
        headers: { "Content-Type": contentType }
      });
    }
  } as unknown as Fetcher;
}
