import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDB, one, all, run } from '../server/db.js';
import { seed } from '../server/setup.js';
import { importCatalog, snapshot } from '../server/import-catalog.js';

// The catalog snapshot has fixed real dates, so every test runs on a controlled clock:
// 20 Nov 2026, 07:00 in Dushanbe. Only Date is mocked; timers and I/O stay real.
const CLOCK = Date.parse('2026-11-20T02:00:00Z');
beforeEach(() => mock.timers.enable({ apis: ['Date'], now: CLOCK }));
afterEach(() => mock.timers.reset());
import { createApp } from '../server/app.js';

test('real catalog import is idempotent, preserves accounts and keeps factual dates', () => {
  const db = openDB(':memory:');
  try {
    seed(db);
    const users = one(db, 'SELECT count(*) n FROM users').n;
    assert.deepEqual(importCatalog(db), { venues: 8, events: 27, shows: 67 });
    const counts = all(db, 'SELECT entity,count(*) n FROM catalog_meta GROUP BY entity');
    const event = one(db, "SELECT record_id id FROM catalog_meta WHERE entity='events' LIMIT 1");
    run(db, 'UPDATE events SET title=? WHERE id=?', 'Редакторская правка', event.id);
    importCatalog(db);
    assert.deepEqual(all(db, 'SELECT entity,count(*) n FROM catalog_meta GROUP BY entity'), counts);
    assert.equal(one(db, 'SELECT title FROM events WHERE id=?', event.id).title, 'Редакторская правка');
    assert.equal(one(db, 'SELECT count(*) n FROM users').n, users);
    assert.equal(one(db, 'SELECT count(*) n FROM catalog_hidden').n, 9);
    assert.equal(
      one(db, "SELECT count(*) n FROM shows WHERE id IN(SELECT record_id FROM catalog_meta WHERE entity='shows')").n,
      67,
    );
    // Reference sessions keep their factual snapshot dates; the demo schedule starts on the import day.
    const elman = one(
      db,
      "SELECT s.starts_at FROM shows s JOIN catalog_meta m ON m.record_id=s.id AND m.entity='shows' WHERE m.external_key='show:elman:kasri:2026-11-28:17:00'",
    );
    assert.equal(elman.starts_at, '2026-11-28T12:00:00.000Z');
    const firstDemo = one(
      db,
      "SELECT min(s.starts_at) m FROM shows s JOIN catalog_meta m ON m.record_id=s.id AND m.entity='shows' WHERE json_extract(m.details,'$.demo')=1",
    ).m;
    assert.equal(firstDemo, '2026-11-20T05:00:00.000Z');
    assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
});

test('city filters isolate venues and events; all and invalid values are handled', async () => {
  const db = openDB(':memory:');
  seed(db);
  importCatalog(db);
  const server = createApp(db).listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const get = path => fetch(`http://127.0.0.1:${server.address().port}/api/${path}`);
  try {
    for (const city of ['Худжанд', 'Душанбе']) {
      const venues = await (await get('venues?city=' + encodeURIComponent(city))).json();
      assert.ok(venues.length > 0);
      assert.ok(venues.every(v => v.city === city && v.source_url && v.opening_hours));
      const events = await (await get('events?city=' + encodeURIComponent(city))).json();
      assert.ok(events.length > 0);
      assert.ok(events.every(e => e.cities === city && (e.source_url || e.demo)));
    }
    assert.equal((await (await get('venues?city=all')).json()).length, 8);
    assert.equal((await get('events?city=invalid')).status, 400);
    assert.equal((await get('venues?city=invalid')).status, 400);
    const khujand = await (await get('events?city=' + encodeURIComponent('Худжанд'))).json();
    assert.ok(khujand.filter(e => e.demo).length >= 12);
    const demo = khujand.find(e => e.demo && e.type === 'cinema');
    const movie = await (await get('events/' + demo.id)).json();
    assert.equal(movie.shows.length, 7);
    assert.ok(movie.shows.every(s => s.demo && !s.reference && !s.source_url));
    const events = await (await get('events?city=all')).json();
    const elman = events.find(e => e.title.includes('ELMAN'));
    assert.ok(elman);
    const detail = await (await get('events/' + elman.id)).json();
    assert.equal(detail.shows.length, 2);
    assert.ok(detail.shows.every(s => s.reference && s.source_url));
    // Archived seed records are hidden from lists and from direct links.
    for (const { entity, record_id } of all(db, 'SELECT entity,record_id FROM catalog_hidden'))
      assert.equal((await get(`${entity}/${record_id}`)).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});

test('demo schedule rolls forward on a later import without duplicates and keeps booked demo sessions', () => {
  const db = openDB(':memory:');
  try {
    seed(db);
    importCatalog(db);
    const demoShow = one(
      db,
      "SELECT s.id,s.hall_id FROM shows s JOIN catalog_meta m ON m.record_id=s.id AND m.entity='shows' WHERE m.external_key='show:demo-khujand-dune:javonon:2026-11-22:10:00'",
    );
    const user = one(db, "SELECT id FROM users WHERE role='user'").id;
    const seat = one(db, 'SELECT id FROM seats WHERE hall_id=? LIMIT 1', demoShow.hall_id).id;
    run(
      db,
      "INSERT INTO bookings(user_id,show_id,code,created_at,total,idempotency_key,request_hash) VALUES(?,?,'AN-T',?,0,'k','h')",
      user,
      demoShow.id,
      new Date().toISOString(),
    );
    mock.timers.setTime(CLOCK + 3 * 86400000);
    importCatalog(db);
    const future = one(
      db,
      "SELECT count(*) n FROM shows s JOIN catalog_meta m ON m.record_id=s.id AND m.entity='shows' JOIN events e ON e.id=s.event_id WHERE json_extract(m.details,'$.demo')=1 AND e.title=(SELECT title FROM events WHERE id=(SELECT event_id FROM shows WHERE id=?)) AND s.starts_at>?",
      demoShow.id,
      new Date().toISOString(),
    ).n;
    assert.equal(future, 7);
    assert.ok(one(db, 'SELECT id FROM shows WHERE id=?', demoShow.id), 'booked demo session is kept');
    assert.equal(
      one(db, "SELECT count(*) n FROM catalog_meta WHERE entity='shows' AND json_extract(details,'$.reference')=1").n,
      snapshot.events.filter(e => !e.demo).reduce((n, e) => n + e.shows.length, 0),
    );
    assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
  } finally {
    db.close();
  }
});
