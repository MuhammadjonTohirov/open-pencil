import type { Database, SqlJsStatic } from 'sql.js'

export interface NativeSnapshot {
  revision: string
  parts: Map<string, Uint8Array>
}

// ASCII "OPNC", SQLite's application identifier at offset 68.
const APPLICATION_ID = 0x4f504e43
const VERSION = 1

export function encodeDatabase(
  sql: SqlJsStatic,
  snapshot: NativeSnapshot
): Uint8Array<ArrayBuffer> {
  const db = new sql.Database()
  try {
    db.run(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${VERSION};
      CREATE TABLE document (id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL);
      CREATE TABLE parts (name TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID;
      BEGIN`)
    db.run('INSERT INTO document VALUES(1, ?)', [snapshot.revision])
    const insert = db.prepare('INSERT INTO parts VALUES(?, ?)')
    try {
      for (const [name, data] of snapshot.parts) insert.run([name, data])
    } finally {
      insert.free()
    }
    db.run('COMMIT')
    const bytes = db.export()
    return bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : bytes.slice()
  } finally {
    db.close()
  }
}

function scalar(db: Database, query: string) {
  return db.exec(query)[0]?.values[0]?.[0]
}

export function decodeDatabase(sql: SqlJsStatic, bytes: Uint8Array): NativeSnapshot {
  const db = new sql.Database(bytes)
  try {
    db.run('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    if (scalar(db, 'PRAGMA application_id') !== APPLICATION_ID)
      throw new Error('This file is not an OpenPencil document')
    if (scalar(db, 'PRAGMA user_version') !== VERSION)
      throw new Error('Unsupported OpenPencil document version')
    const revision = scalar(db, 'SELECT revision FROM document WHERE id=1')
    if (typeof revision !== 'string' || !/^[a-f0-9]{32}$/.test(revision))
      throw new Error('Invalid OpenPencil revision')
    const parts = new Map<string, Uint8Array>()
    const rows = db.prepare('SELECT name,data FROM parts')
    try {
      while (rows.step()) {
        const [name, bytes] = rows.get()
        if (typeof name !== 'string' || !(bytes instanceof Uint8Array) || parts.has(name))
          throw new Error('Invalid OpenPencil document part')
        parts.set(name, bytes)
      }
    } finally {
      rows.free()
    }
    return { revision, parts }
  } finally {
    db.close()
  }
}
