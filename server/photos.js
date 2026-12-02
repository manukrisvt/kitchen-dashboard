import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USE_PG = Boolean(process.env.DATABASE_URL);
const EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const MAX_BYTES = 8 * 1024 * 1024; // 8MB per photo

let pg = null;
let db = null; // SQLite fallback (local dev)

const PG_SCHEMA = `CREATE TABLE IF NOT EXISTS photos (
  id SERIAL PRIMARY KEY,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BYTEA NOT NULL,
  drive_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
const SQLITE_SCHEMA = `CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  drive_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;

if (USE_PG) {
  const { Pool } = await import('pg');
  pg = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost') ? undefined : { rejectUnauthorized: false },
    max: 5
  });
  await pg.query(PG_SCHEMA);
  await pg.query(`ALTER TABLE photos ADD COLUMN IF NOT EXISTS drive_id TEXT`).catch(() => {});
  await pg.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS photos_drive_id_uniq ON photos (drive_id) WHERE drive_id IS NOT NULL`
  ).catch(() => {});
} else {
  const { default: Database } = await import('better-sqlite3');
  const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new Database(path.join(DATA_DIR, 'photos.db'));
  db.exec(SQLITE_SCHEMA);
  // Migration for DBs created before drive_id existed
  const cols = db.prepare('PRAGMA table_info(photos)').all();
  if (!cols.some((c) => c.name === 'drive_id')) {
    db.exec('ALTER TABLE photos ADD COLUMN drive_id TEXT');
    db.exec('CREATE UNIQUE INDEX photos_drive_id_uniq ON photos (drive_id) WHERE drive_id IS NOT NULL');
  }
}

export const photosDb = {
  async list() {
    if (USE_PG) return (await pg.query('SELECT id, filename, mime, size FROM photos ORDER BY id')).rows;
    return db.prepare('SELECT id, filename, mime, size FROM photos ORDER BY id').all();
  },
  async get(id) {
    if (USE_PG) return (await pg.query('SELECT * FROM photos WHERE id = $1', [id])).rows[0] || null;
    return db.prepare('SELECT * FROM photos WHERE id = ?').get(id) || null;
  },
  async insert(filename, mime, size, buffer) {
    if (USE_PG) {
      const r = await pg.query(
        'INSERT INTO photos (filename, mime, size, data) VALUES ($1, $2, $3, $4) RETURNING id',
        [filename, mime, size, buffer]
      );
      return r.rows[0].id;
    }
    const info = db
      .prepare('INSERT INTO photos (filename, mime, size, data) VALUES (?, ?, ?, ?)')
      .run(filename, mime, size, buffer);
    return info.lastInsertRowid;
  },
  async remove(id) {
    if (USE_PG) return (await pg.query('DELETE FROM photos WHERE id = $1', [id])).rowCount > 0;
    return db.prepare('DELETE FROM photos WHERE id = ?').run(id).changes > 0;
  },
  async getByDriveId(driveId) {
    if (USE_PG)
      return (await pg.query('SELECT id FROM photos WHERE drive_id = $1', [driveId])).rows[0] || null;
    return db.prepare('SELECT id FROM photos WHERE drive_id = ?').get(driveId) || null;
  },
  async insertWithDriveId(filename, mime, size, buffer, driveId) {
    if (USE_PG) {
      const r = await pg.query(
        `INSERT INTO photos (filename, mime, size, data, drive_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (drive_id) WHERE drive_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [filename, mime, size, buffer, driveId]
      );
      return r.rows[0]?.id ?? null;
    }
    try {
      const info = db
        .prepare('INSERT INTO photos (filename, mime, size, data, drive_id) VALUES (?, ?, ?, ?, ?)')
        .run(filename, mime, size, buffer, driveId);
      return info.lastInsertRowid;
    } catch {
      return null; // duplicate drive_id — already synced
    }
  },
  async removeDriveOrphans(currentDriveIds) {
    // Delete photos that came from Drive but are no longer in the folder
    if (currentDriveIds.length === 0) return 0;
    const placeholders = currentDriveIds.map((_, i) => (USE_PG ? `\$${i + 1}` : '?')).join(',');
    if (USE_PG) {
      const r = await pg.query(
        `DELETE FROM photos WHERE drive_id IS NOT NULL AND drive_id NOT IN (${placeholders})`,
        currentDriveIds
      );
      return r.rowCount;
    }
    return db
      .prepare(`DELETE FROM photos WHERE drive_id IS NOT NULL AND drive_id NOT IN (${placeholders})`)
      .run(...currentDriveIds).changes;
  }
};

export function isAllowedPhoto(filename) {
  return EXTENSIONS.has(path.extname(filename).toLowerCase());
}

export function maxPhotoBytes() {
  return MAX_BYTES;
}

export default photosDb;