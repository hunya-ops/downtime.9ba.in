import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

type SQLParam = string | number | bigint | Uint8Array | null;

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
    const normalized = values.map((v) => {
      if (v === undefined || v === null) return null;
      if (typeof v === "boolean") return v ? 1 : 0;
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "bigint" ||
        v instanceof Uint8Array
      ) {
        return v;
      }
      return String(v);
    });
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
}

export function createMockD1(): { db: D1Database; close: () => void } {
  const sqlite = new DatabaseSync(":memory:");
  const migrationSql = readFileSync(
    resolve(process.cwd(), "migrations/0001_init.sql"),
    "utf8"
  );
  sqlite.exec(migrationSql);

  const mock = {
    prepare(query: string): D1PreparedStatement {
      return new MockPreparedStatement(sqlite, query) as unknown as D1PreparedStatement;
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN TRANSACTION");
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          const res = await stmt.run<T>();
          results.push(res);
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
    close: () => sqlite.close()
  };
}

export function createMockAssets(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Response(`<html><body>Asset: ${url}</body></html>`, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    }
  } as unknown as Fetcher;
}
