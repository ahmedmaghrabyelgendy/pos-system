// SQLite setup: Node's built-in node:sqlite (DatabaseSync) — zero native
// dependencies, zero downloads. Opens (and creates) data/pos.db and applies
// schema.sql. WAL mode + foreign keys on.
// (better-sqlite3 was the first choice, but its install fails in this
// environment: node-gyp cannot download the Node headers tarball.)
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.POS_DB_PATH || path.join(__dirname, '..', 'data', 'pos.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// Schema is idempotent (CREATE TABLE IF NOT EXISTS), safe to re-apply.
db.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));

// Small helper: run fn inside a transaction, roll back on error.
function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { db, transaction };
