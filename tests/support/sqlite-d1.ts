// A D1Database backed by an in-memory bun:sqlite database, so worker tests run the real SQL.
import { Database } from 'bun:sqlite'

type Bindable = string | number | bigint | boolean | null | Uint8Array

export function createSqliteD1(): { db: D1Database; sqlite: Database } {
  const sqlite = new Database(':memory:')

  const prepare = (sql: string) => {
    let args: Bindable[] = []
    const stmt = {
      bind(...params: unknown[]) {
        args = params.map((p) => (p === undefined ? null : (p as Bindable)))
        return stmt
      },
      async run() {
        const res = sqlite.query(sql).run(...args)
        return { success: true, meta: { changes: res.changes, last_row_id: Number(res.lastInsertRowid) } }
      },
      async first<T>(column?: string) {
        const row = sqlite.query(sql).get(...args) as Record<string, unknown> | null
        if (!row) return null
        return (column ? row[column] : row) as T
      },
      async all<T>() {
        return { success: true, results: sqlite.query(sql).all(...args) as T[] }
      },
    }
    return stmt
  }

  const db = {
    prepare,
    // D1 runs a batch as one transaction: all statements apply, or none do.
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const out = []
      sqlite.exec('BEGIN')
      try {
        for (const s of stmts) out.push(await s.run())
        sqlite.exec('COMMIT')
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw err
      }
      return out
    },
    async exec(sql: string) {
      sqlite.exec(sql)
      return { count: 1, duration: 0 }
    },
  }
  return { db: db as unknown as D1Database, sqlite }
}
