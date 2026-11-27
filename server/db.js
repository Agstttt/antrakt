import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function openDB(path = process.env.DB_PATH || resolve('data/antrakt.sqlite')) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS catalog_meta (
      entity TEXT NOT NULL CHECK(entity IN ('venues','events','shows')), record_id INTEGER NOT NULL,
      external_key TEXT NOT NULL UNIQUE, source_url TEXT NOT NULL, verified_at TEXT NOT NULL, details TEXT NOT NULL,
      PRIMARY KEY(entity,record_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_hidden (
      entity TEXT NOT NULL CHECK(entity IN ('venues','events')), record_id INTEGER NOT NULL,
      PRIMARY KEY(entity,record_id)
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      csrf TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS venues (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('cinema','theatre','concert')),
      city TEXT NOT NULL, address TEXT NOT NULL, description TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS halls (
      id INTEGER PRIMARY KEY, venue_id INTEGER NOT NULL REFERENCES venues(id), name TEXT NOT NULL,
      rows_count INTEGER NOT NULL CHECK(rows_count BETWEEN 1 AND 20),
      seats_per_row INTEGER NOT NULL CHECK(seats_per_row BETWEEN 1 AND 30)
    );
    CREATE TABLE IF NOT EXISTS seats (
      id INTEGER PRIMARY KEY, hall_id INTEGER NOT NULL REFERENCES halls(id), row_number INTEGER NOT NULL CHECK(row_number>0),
      seat_number INTEGER NOT NULL CHECK(seat_number>0), UNIQUE(hall_id,row_number,seat_number), UNIQUE(id,hall_id)
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('cinema','theatre','concert')),
      description TEXT NOT NULL, duration INTEGER NOT NULL CHECK(duration BETWEEN 1 AND 600),
      age TEXT NOT NULL CHECK(age IN ('0+','6+','12+','16+','18+')), poster TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shows (
      id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id), hall_id INTEGER NOT NULL REFERENCES halls(id),
      starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, price INTEGER NOT NULL CHECK(price BETWEEN 0 AND 100000000),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','cancelled')),
      CHECK(ends_at>starts_at), UNIQUE(id,hall_id)
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), show_id INTEGER NOT NULL REFERENCES shows(id),
      code TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','cancelled')),
      created_at TEXT NOT NULL, total INTEGER NOT NULL CHECK(total>=0), idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, UNIQUE(user_id,idempotency_key), UNIQUE(id,show_id)
    );
    CREATE TABLE IF NOT EXISTS booking_items (
      id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL, show_id INTEGER NOT NULL, hall_id INTEGER NOT NULL,
      seat_id INTEGER NOT NULL, price INTEGER NOT NULL CHECK(price>=0), active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      FOREIGN KEY(booking_id,show_id) REFERENCES bookings(id,show_id),
      FOREIGN KEY(show_id,hall_id) REFERENCES shows(id,hall_id),
      FOREIGN KEY(seat_id,hall_id) REFERENCES seats(id,hall_id), UNIQUE(booking_id,seat_id)
    );
    CREATE TABLE IF NOT EXISTS seat_holds (
      show_id INTEGER NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
      seat_id INTEGER NOT NULL REFERENCES seats(id) ON DELETE CASCADE,
      holder TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(show_id,seat_id)
    );
    CREATE INDEX IF NOT EXISTS seat_holds_holder ON seat_holds(holder);
    CREATE TABLE IF NOT EXISTS password_resets (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS occupied_seat ON booking_items(show_id,seat_id) WHERE active=1;
    CREATE INDEX IF NOT EXISTS show_schedule ON shows(hall_id,starts_at,ends_at);
    CREATE INDEX IF NOT EXISTS user_bookings ON bookings(user_id);
    CREATE TRIGGER IF NOT EXISTS schedule_insert BEFORE INSERT ON shows WHEN NEW.status='active' BEGIN
      SELECT RAISE(ABORT,'schedule_overlap') WHERE EXISTS(SELECT 1 FROM shows WHERE hall_id=NEW.hall_id AND status='active' AND starts_at<NEW.ends_at AND ends_at>NEW.starts_at);
    END;
    CREATE TRIGGER IF NOT EXISTS schedule_update BEFORE UPDATE ON shows WHEN NEW.status='active' BEGIN
      SELECT RAISE(ABORT,'schedule_overlap') WHERE EXISTS(SELECT 1 FROM shows WHERE id<>NEW.id AND hall_id=NEW.hall_id AND status='active' AND starts_at<NEW.ends_at AND ends_at>NEW.starts_at);
    END;
    CREATE TRIGGER IF NOT EXISTS show_locked BEFORE UPDATE ON shows WHEN (NEW.hall_id<>OLD.hall_id OR NEW.starts_at<>OLD.starts_at OR NEW.ends_at<>OLD.ends_at OR NEW.event_id<>OLD.event_id) BEGIN
      SELECT RAISE(ABORT,'show_locked') WHERE EXISTS(SELECT 1 FROM bookings WHERE show_id=OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS cancel_booking AFTER UPDATE OF status ON bookings WHEN NEW.status='cancelled' BEGIN
      UPDATE booking_items SET active=0 WHERE booking_id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS cancel_show AFTER UPDATE OF status ON shows WHEN NEW.status='cancelled' BEGIN
      UPDATE bookings SET status='cancelled' WHERE show_id=NEW.id AND status='active';
    END;
    CREATE TRIGGER IF NOT EXISTS no_reactivate_show BEFORE UPDATE ON shows WHEN OLD.status='cancelled' AND NEW.status='active' BEGIN SELECT RAISE(ABORT,'cancelled_final'); END;
    CREATE TRIGGER IF NOT EXISTS no_reactivate_booking BEFORE UPDATE ON bookings WHEN OLD.status='cancelled' AND NEW.status='active' BEGIN SELECT RAISE(ABORT,'cancelled_final'); END;
  `);
  return db;
}
export const all = (db, sql, ...args) => db.prepare(sql).all(...args);
export const one = (db, sql, ...args) => db.prepare(sql).get(...args);
export const run = (db, sql, ...args) => db.prepare(sql).run(...args);
let savepointId = 0;
export function transaction(db, fn) {
  const savepoint = db.isTransaction ? `nested_${++savepointId}` : null;
  db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(savepoint ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
    throw error;
  }
}
