import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDB, all, one, run, transaction } from './db.js';
import { saveEntity } from './domain.js';
export const snapshot = JSON.parse(readFileSync(new URL('./data/catalog-2026-11-13.json', import.meta.url), 'utf8'));
const DAY = 86400000;
// Calendar day in Dushanbe (UTC+5, no DST) for a timestamp.
const dushanbeDay = ms => new Date(ms + 5 * 3600000).toISOString().slice(0, 10);
// The Khujand demo schedule is fictional, so it rolls forward: its first day becomes the import day.
// Reference (real) sessions always keep their factual dates.
export function demoShiftDays(at = Date.now()) {
  return Math.max(0, Math.round((Date.parse(dushanbeDay(at)) - Date.parse(snapshot.verified_at)) / DAY));
}
const shiftDate = (date, days) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);
export function importCatalog(db, { at = Date.now() } = {}) {
  const shift = demoShiftDays(at);
  return transaction(db, () => {
    // Archive only known seed records. User-created records and all booking history survive.
    const oldNames = {
      venues: ['Луч', 'Театр на площади', 'Дом музыки «Сад»'],
      events: [
        'За пределами орбиты',
        'Гамлет. Тишина после',
        'Джаз под звёздами',
        'Город, который спит',
        'Вишнёвый сад',
        'Наедине с роялем',
      ],
    };
    for (const [entity, names] of Object.entries(oldNames))
      for (const name of names) {
        const column = entity === 'events' ? 'title' : 'name';
        for (const record of all(db, `SELECT id FROM ${entity} WHERE ${column}=?`, name)) {
          run(db, 'INSERT OR IGNORE INTO catalog_hidden(entity,record_id) VALUES(?,?)', entity, record.id);
          if (entity === 'events')
            run(db, "UPDATE shows SET status='cancelled' WHERE event_id=? AND status='active'", record.id);
        }
      }
    function save(entity, key, body, source, details = {}) {
      const existing = one(db, 'SELECT record_id FROM catalog_meta WHERE external_key=?', key);
      // An existing import is immutable; do not overwrite subsequent admin edits or locked sessions.
      const row = existing
        ? one(db, `SELECT * FROM ${entity} WHERE id=?`, existing.record_id)
        : saveEntity(db, entity, null, body);
      if (!row) throw new Error('Импортированная запись удалена: ' + key);
      run(
        db,
        'INSERT INTO catalog_meta(entity,record_id,external_key,source_url,verified_at,details) VALUES(?,?,?,?,?,?) ON CONFLICT(external_key) DO NOTHING',
        entity,
        row.id,
        key,
        source,
        snapshot.verified_at,
        JSON.stringify(details),
      );
      return row;
    }
    const venues = new Map();
    for (const v of snapshot.venues) {
      const row = save('venues', 'venue:' + v.key, v, v.source, {
        opening_hours: v.hours,
        phone: v.phone,
        reference: true,
      });
      venues.set(v.key, row);
    }
    const halls = new Map();
    function hall(venue, index) {
      const key = venue + ':' + index;
      if (halls.has(key)) return halls.get(key);
      const v = venues.get(venue);
      const name = 'Учебная схема ' + index + ' (не план площадки)';
      let h = one(db, 'SELECT * FROM halls WHERE venue_id=? AND name=?', v.id, name);
      if (!h) h = saveEntity(db, 'halls', null, { venue_id: v.id, name, rows_count: 8, seats_per_row: 10 });
      halls.set(key, h);
      return h;
    }
    const demoKeys = new Set();
    const planned = snapshot.events.map(e => ({
      e,
      shows: e.shows.map(show => {
        const date = e.demo ? shiftDate(show.date, shift) : show.date;
        const key = `show:${e.key}:${show.venue}:${date}:${show.time}`;
        if (e.demo) demoKeys.add(key);
        return { ...show, date, key };
      }),
    }));
    // Drop superseded future demo sessions from earlier imports unless someone has booked them.
    const iso = new Date(at).toISOString();
    for (const old of all(
      db,
      `SELECT m.record_id id,m.external_key key FROM catalog_meta m JOIN shows s ON s.id=m.record_id
      WHERE m.entity='shows' AND json_extract(m.details,'$.demo')=1 AND s.starts_at>? AND NOT EXISTS(SELECT 1 FROM bookings b WHERE b.show_id=s.id)`,
      iso,
    )) {
      if (demoKeys.has(old.key)) continue;
      run(db, 'DELETE FROM catalog_meta WHERE entity=? AND record_id=?', 'shows', old.id);
      run(db, 'DELETE FROM shows WHERE id=?', old.id);
    }
    let showCount = 0,
      skipped = 0;
    for (const { e, shows } of planned) {
      const ev = save('events', 'event:' + e.key, e, e.source, {
        reference: !e.demo,
        demo: !!e.demo,
        duration_estimated: e.duration_estimated,
        age_unconfirmed: e.age_unconfirmed,
      });
      for (const show of shows) {
        const start = new Date(`${show.date}T${show.time}:00+05:00`);
        const key = show.key;
        const existing = one(db, 'SELECT record_id FROM catalog_meta WHERE external_key=?', key);
        if (existing) {
          showCount++;
          continue;
        }
        // The snapshot is dated: never move a past factual session into the future.
        const hallIndex = show.hall || (show.venue === 'premier' && ['dune', 'eclipse'].includes(e.key) ? 2 : 1);
        const h = hall(show.venue, hallIndex);
        // Past imports remain factual history; bypass only the domain's "new show in future" validation.
        const body = {
          event_id: ev.id,
          hall_id: h.id,
          starts_at: start.toISOString(),
          ends_at: new Date(+start + e.duration * 60000).toISOString(),
          price: show.price * 100,
        };
        let row;
        try {
          row = transaction(db, () => {
            if (+start > at) return saveEntity(db, 'shows', null, body);
            const result = run(
              db,
              'INSERT INTO shows(event_id,hall_id,starts_at,ends_at,price) VALUES(?,?,?,?,?)',
              ...Object.values(body),
            );
            return one(db, 'SELECT * FROM shows WHERE id=?', Number(result.lastInsertRowid));
          });
        } catch (error) {
          // A booked demo session left from an earlier import may occupy the slot; keep it and skip the new one.
          if (e.demo && String(error.message).includes('schedule_overlap')) {
            skipped++;
            continue;
          }
          throw error;
        }
        // A session may cite its own source page; otherwise the event's source applies.
        const source = show.source || e.source;
        run(
          db,
          'INSERT INTO catalog_meta(entity,record_id,external_key,source_url,verified_at,details) VALUES(?,?,?,?,?,?)',
          'shows',
          row.id,
          key,
          source,
          snapshot.verified_at,
          JSON.stringify({
            reference: !e.demo,
            demo: !!e.demo,
            price_from: true,
            duration_estimated: e.duration_estimated,
            age_unconfirmed: e.age_unconfirmed,
          }),
        );
        showCount++;
      }
    }
    return { venues: venues.size, events: snapshot.events.length, shows: showCount, ...(skipped ? { skipped } : {}) };
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const db = openDB();
  try {
    console.log(importCatalog(db));
  } finally {
    db.close();
  }
}
