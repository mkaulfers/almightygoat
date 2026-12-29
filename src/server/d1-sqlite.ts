// SQLite storage for the self-hosted server. Gives the Worker code the small part of
// the Cloudflare D1 API it uses (prepare/bind/first/all/run and batch) on top of bun:sqlite.

import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

type Param = unknown

function cleanParam(value: Param): Param {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value === undefined) return null
  return value
}

class SqliteStatement {
  constructor(
    private readonly db: Database,
    private readonly sql: string,
    private readonly params: Param[] = [],
  ) {}

  bind(...values: Param[]): SqliteStatement {
    return new SqliteStatement(this.db, this.sql, values.map(cleanParam))
  }

  private statement() {
    return this.db.prepare(this.sql)
  }

  executeSync(): { changes: number; lastInsertRowid: number | bigint } {
    return this.statement().run(...(this.params as never[]))
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.statement().get(...(this.params as never[])) as Record<string, unknown> | null
    if (!row) return null
    if (column !== undefined) return (row[column] ?? null) as T | null
    return row as T
  }

  async all<T = Record<string, unknown>>() {
    const results = this.statement().all(...(this.params as never[])) as T[]
    return {
      results,
      success: true,
      meta: { changes: 0, last_row_id: 0, duration: 0, served_by: 'sqlite' },
    }
  }

  async run() {
    const info = this.executeSync()
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
        duration: 0,
        served_by: 'sqlite',
      },
    }
  }
}

export class SqliteD1 {
  private readonly db: Database

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true })
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
  }

  prepare(sql: string): SqliteStatement {
    return new SqliteStatement(this.db, sql)
  }

  async batch(statements: SqliteStatement[]) {
    const run = this.db.transaction(() =>
      statements.map((statement) => {
        statement.executeSync()
        return { results: [], success: true }
      }),
    )
    return run()
  }

  close(): void {
    this.db.close()
  }
}
