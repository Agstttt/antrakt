import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { openDB, one, all, run } from '../server/db.js';
import { createApp } from '../server/app.js';
import { seed } from '../server/setup.js';
import { reserve, saveEntity, deleteEntity, cancelBooking } from '../server/domain.js';
let db, server, url, ids, show, seatIds, folder, path;
class Client {
  cookie = '';
  csrf = '';
  async request(route, method = 'GET', body, extra = {}) {
    const response = await fetch(url + route, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: this.cookie, 'X-CSRF-Token': this.csrf, ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const cookie = response.headers.get('set-cookie');
    if (cookie) this.cookie = cookie.split(';')[0];
    const data = await response.json();
    if (data.csrf) this.csrf = data.csrf;
    return { status: response.status, data, headers: response.headers };
  }
  async init() {
    await this.request('/api/auth/me');
    return this;
  }
  async login(email = 'user@antrakt.test', password = 'UserDemo2026!') {
    await this.init();
    return this.request('/api/auth/login', 'POST', { email, password });
  }
}
before(async () => {
  folder = mkdtempSync(join(tmpdir(), 'antrakt-test-'));
  path = join(folder, 'test.sqlite');
  db = openDB(path);
  ids = seed(db);
  show = one(db, 'SELECT * FROM shows WHERE id=2');
  seatIds = all(db, 'SELECT id FROM seats WHERE hall_id=? ORDER BY id', show.hall_id).map(s => s.id);
  server = createApp(db).listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(folder, { recursive: true, force: true });
});
const payload = (seats, key = crypto.randomUUID(), showId = show.id) => ({
  show_id: showId,
  seat_ids: seats,
  idempotency_key: key,
});

test('guest requests do not create database sessions; guest CSRF token is still enforced', async () => {
  const before = one(db, 'SELECT count(*) n FROM sessions').n;
  for (let i = 0; i < 5; i++) assert.equal((await fetch(url + '/api/events')).status, 200);
  const guest = await new Client().init();
  assert.match(guest.cookie, /^antrakt_session=anon\.[0-9a-f]{64}$/);
  assert.equal((await guest.request('/api/auth/me')).data.csrf, guest.csrf, 'guest token is stable');
  assert.equal(one(db, 'SELECT count(*) n FROM sessions').n, before);
  const forged = new Client();
  forged.cookie = guest.cookie;
  forged.csrf = '0'.repeat(64);
  assert.equal(
    (await forged.request('/api/auth/login', 'POST', { email: 'user@antrakt.test', password: 'UserDemo2026!' })).status,
    403,
  );
  assert.equal((await guest.login()).status, 200);
  assert.doesNotMatch(guest.cookie, /anon\./);
  assert.equal(one(db, 'SELECT count(*) n FROM sessions').n, before + 1);
});
test('registration ignores supplied admin role; duplicate email, invalid login, login/logout and secure cookie flags', async () => {
  const client = await new Client().init();
  const result = await client.request('/api/auth/register', 'POST', {
    name: 'Тестовый посетитель',
    email: 'new@test.local',
    password: 'StrongPass2026!',
    role: 'admin',
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.user.role, 'user');
  assert.match(result.headers.get('set-cookie'), /HttpOnly/);
  assert.match(result.headers.get('set-cookie'), /SameSite=Strict/);
  assert.equal(
    (
      await client.request('/api/auth/register', 'POST', {
        name: 'Дубликат',
        email: 'NEW@test.local',
        password: 'StrongPass2026!',
      })
    ).status,
    409,
  );
  assert.equal(
    (await client.request('/api/auth/login', 'POST', { email: 'new@test.local', password: 'WrongPassword!' })).status,
    401,
  );
  assert.equal(
    (await client.request('/api/auth/login', 'POST', { email: 'new@test.local', password: 'StrongPass2026!' })).status,
    200,
  );
  const oldCookie = client.cookie,
    oldCsrf = client.csrf;
  assert.equal((await client.request('/api/auth/logout', 'POST')).status, 200);
  assert.equal((await client.request('/api/bookings')).status, 401);
  const old = new Client();
  old.cookie = oldCookie;
  old.csrf = oldCsrf;
  assert.equal((await old.request('/api/bookings')).status, 401);
});
test('CSRF, cross-origin and admin access are enforced server-side', async () => {
  const client = new Client();
  await client.login();
  assert.equal((await client.request('/api/admin/venues')).status, 403);
  assert.equal((await client.request('/api/admin/venues', 'POST', {})).status, 403);
  assert.equal(
    (await client.request('/api/bookings', 'POST', payload([seatIds[0]]), { 'X-CSRF-Token': 'wrong' })).status,
    403,
  );
  assert.equal(
    (await client.request('/api/bookings', 'POST', payload([seatIds[0]]), { Origin: 'https://other.example' })).status,
    403,
  );
});
test('Russian case-insensitive search and combined type, venue, local-date filters', async () => {
  const client = await new Client().init();
  const s = one(db, 'SELECT s.*,h.venue_id FROM shows s JOIN halls h ON h.id=s.hall_id WHERE s.id=1');
  const date = new Date(Date.parse(s.starts_at) + 5 * 3600000).toISOString().slice(0, 10);
  const response = await client.request(
    '/api/events?' + new URLSearchParams({ q: 'ОРБИТЫ', type: 'cinema', venue: String(s.venue_id), date }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.data.length, 1);
  assert.match(response.data[0].title, /орбиты/);
  assert.equal(
    (await client.request('/api/events?' + new URLSearchParams({ q: 'орбиты', type: 'theatre' }))).data.length,
    0,
  );
});
test('multi-seat booking calculates price server-side and preserves original prices after edits', async () => {
  const client = new Client();
  await client.login();
  const response = await client.request('/api/bookings', 'POST', {
    ...payload(seatIds.slice(0, 2)),
    total: 1,
    price: 1,
  });
  assert.equal(response.status, 201);
  assert.equal(response.data.total, show.price * 2);
  saveEntity(db, 'shows', show.id, { ...show, price: show.price + 500 });
  const details = await client.request('/api/bookings/' + response.data.id);
  assert.equal(details.data.total, show.price * 2);
  assert.equal(details.data.items[0].price, show.price);
});
test('repeated idempotency key returns same booking; changed request is rejected', async () => {
  const client = new Client();
  await client.login();
  const body = payload([seatIds[2]]);
  const a = await client.request('/api/bookings', 'POST', body),
    b = await client.request('/api/bookings', 'POST', body);
  assert.equal(a.status, 201);
  assert.equal(b.data.id, a.data.id);
  assert.equal(one(db, 'SELECT count(*) AS n FROM bookings WHERE idempotency_key=?', body.idempotency_key).n, 1);
  assert.equal((await client.request('/api/bookings', 'POST', { ...body, seat_ids: [seatIds[3]] })).status, 409);
});
test('concurrent HTTP requests for one seat yield exactly one success', async () => {
  const a = new Client(),
    b = new Client();
  await a.login();
  await b.login();
  const results = await Promise.all([
    a.request('/api/bookings', 'POST', payload([seatIds[4]])),
    b.request('/api/bookings', 'POST', payload([seatIds[4]])),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
});
test('independent SQLite connections racing in workers cannot double-book', async () => {
  const gate = new SharedArrayBuffer(4);
  const source = `const {parentPort,workerData}=require('node:worker_threads'); (async()=>{const {openDB}=await import(workerData.dbURL);const {reserve}=await import(workerData.domainURL);const db=openDB(workerData.path);parentPort.postMessage('ready');Atomics.wait(new Int32Array(workerData.gate),0,0);try{reserve(db,workerData.user,workerData.body);parentPort.postMessage('ok')}catch(e){parentPort.postMessage(e.status===409?'conflict':e.message)}finally{db.close()}})();`;
  const workers = Array.from(
    { length: 2 },
    () =>
      new Worker(source, {
        eval: true,
        workerData: {
          gate,
          path,
          user: ids.user,
          body: payload([seatIds[5]]),
          dbURL: new URL('../server/db.js', import.meta.url).href,
          domainURL: new URL('../server/domain.js', import.meta.url).href,
        },
      }),
  );
  const results = workers.map(
    w =>
      new Promise((resolve, reject) => {
        w.on('message', message => {
          if (message !== 'ready') resolve(message);
        });
        w.on('error', reject);
      }),
  );
  await Promise.all(workers.map(w => new Promise(resolve => w.once('message', resolve))));
  Atomics.store(new Int32Array(gate), 0, 1);
  Atomics.notify(new Int32Array(gate), 0, 2);
  assert.deepEqual((await Promise.all(results)).sort(), ['conflict', 'ok']);
});
test('conflict within a group rolls back without partially booking other seats', () => {
  assert.throws(() => reserve(db, ids.user, payload([seatIds[4], seatIds[6]])), /занято/);
  assert.equal(
    one(db, 'SELECT count(*) AS n FROM booking_items WHERE show_id=? AND seat_id=? AND active=1', show.id, seatIds[6])
      .n,
    0,
  );
});
test('empty, duplicate, malformed and foreign-hall seat selections are rejected', async () => {
  const client = new Client();
  await client.login();
  const foreign = one(db, 'SELECT id FROM seats WHERE hall_id<>? LIMIT 1', show.hall_id).id;
  for (const seats of [[], [seatIds[7], seatIds[7]], [foreign], ['1'], [null]])
    assert.equal((await client.request('/api/bookings', 'POST', payload(seats))).status, 400);
});
test('ownership protection hides foreign bookings and prevents cancellation', async () => {
  const b = reserve(db, ids.user, payload([seatIds[8]]));
  const other = new Client();
  await other.login('new@test.local', 'StrongPass2026!');
  assert.equal((await other.request('/api/bookings/' + b.id)).status, 404);
  assert.equal((await other.request('/api/bookings/' + b.id + '/cancel', 'POST')).status, 404);
  assert.equal(one(db, 'SELECT status FROM bookings WHERE id=?', b.id).status, 'active');
});
test('cancellation frees seats and preserves item history; rebooking works', () => {
  const b = reserve(db, ids.user, payload([seatIds[9], seatIds[10]]));
  cancelBooking(db, b.id, { id: ids.user, role: 'user' });
  assert.equal(one(db, 'SELECT count(*) AS n FROM booking_items WHERE booking_id=? AND active=0', b.id).n, 2);
  const next = reserve(db, ids.user, payload([seatIds[9]]));
  assert.notEqual(next.id, b.id);
});
test('booking and cancellation are forbidden after start; cancelled shows reject reservations', () => {
  const source = one(db, 'SELECT * FROM shows WHERE id=3');
  const past = saveEntity(db, 'shows', null, {
    ...source,
    starts_at: '2099-01-01T10:00:00.000Z',
    ends_at: '2099-01-01T11:00:00.000Z',
  });
  run(
    db,
    "UPDATE shows SET starts_at='2000-01-01T10:00:00.000Z',ends_at='2000-01-01T11:00:00.000Z' WHERE id=?",
    past.id,
  );
  const seat = one(db, 'SELECT id FROM seats WHERE hall_id=?', source.hall_id).id;
  assert.throws(() => reserve(db, ids.user, payload([seat], crypto.randomUUID(), past.id)), /начался/);
  run(db, "UPDATE shows SET status='cancelled' WHERE id=?", past.id);
  assert.throws(() => reserve(db, ids.user, payload([seat], crypto.randomUUID(), past.id)), /отменён/);
});
test('schedule overlaps are rejected on create and update; adjacent intervals allowed', () => {
  assert.throws(() => saveEntity(db, 'shows', null, { ...show, price: 50 }), /schedule_overlap/);
  const adjacent = saveEntity(db, 'shows', null, {
    ...show,
    starts_at: show.ends_at,
    ends_at: new Date(Date.parse(show.ends_at) + 60000).toISOString(),
  });
  assert.throws(
    () => saveEntity(db, 'shows', adjacent.id, { ...adjacent, starts_at: show.starts_at }),
    /schedule_overlap/,
  );
  assert.throws(() => saveEntity(db, 'shows', null, { ...show, ends_at: show.starts_at }), /позже/);
  deleteEntity(db, 'shows', adjacent.id);
});
test('existing bookings lock show time, hall and event; related history cannot be deleted', () => {
  assert.throws(
    () =>
      saveEntity(db, 'shows', show.id, {
        ...show,
        starts_at: new Date(Date.parse(show.starts_at) + 60000).toISOString(),
      }),
    /show_locked/,
  );
  assert.throws(() => saveEntity(db, 'shows', show.id, { ...show, hall_id: 1 }), /show_locked/);
  assert.throws(() => deleteEntity(db, 'shows', show.id), /FOREIGN KEY/);
  assert.throws(() => deleteEntity(db, 'events', show.event_id), /FOREIGN KEY/);
  const hall = one(db, 'SELECT * FROM halls WHERE id=?', show.hall_id);
  assert.throws(() => saveEntity(db, 'halls', hall.id, { ...hall, rows_count: 2 }), /сеансы/);
  assert.throws(() => deleteEntity(db, 'venues', hall.venue_id), /FOREIGN KEY/);
});
test('admin CRUD, safe deletion and cancellation cascade preserve history', async () => {
  const admin = new Client();
  await admin.login('admin@antrakt.test', 'AdminDemo2026!');
  const venue = (
    await admin.request('/api/admin/venues', 'POST', {
      name: 'Пробный зал',
      type: 'concert',
      city: 'Тест',
      address: 'Адрес',
      description: 'Описание',
    })
  ).data;
  assert.ok(venue.id);
  assert.equal(
    (await admin.request('/api/admin/venues/' + venue.id, 'PUT', { ...venue, name: 'Новое название' })).data.name,
    'Новое название',
  );
  assert.equal((await admin.request('/api/admin/venues?q=' + encodeURIComponent('Новое'))).data.length, 1);
  assert.equal((await admin.request('/api/admin/venues/' + venue.id, 'DELETE')).status, 200);
  assert.equal((await admin.request('/api/admin/shows/' + show.id + '/cancel', 'POST')).status, 200);
  assert.equal(one(db, "SELECT count(*) AS n FROM bookings WHERE show_id=? AND status='active'", show.id).n, 0);
  assert.equal(one(db, 'SELECT count(*) AS n FROM booking_items WHERE show_id=? AND active=1', show.id).n, 0);
  assert.ok(one(db, 'SELECT count(*) AS n FROM bookings WHERE show_id=?', show.id).n > 0);
});
test('database unique index and foreign keys independently protect seat ownership', () => {
  const b = one(db, 'SELECT * FROM bookings WHERE show_id=1');
  const item = one(db, 'SELECT * FROM booking_items WHERE booking_id=?', b.id);
  assert.throws(
    () =>
      run(
        db,
        'INSERT INTO booking_items(booking_id,show_id,hall_id,seat_id,price) VALUES(?,?,?,?,?)',
        b.id,
        1,
        item.hall_id,
        item.seat_id,
        1,
      ),
    /UNIQUE/,
  );
  assert.equal(one(db, 'PRAGMA foreign_keys').foreign_keys, 1);
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});
test('data and sessions survive database and HTTP-server restart; seed refuses existing data', async () => {
  const client = new Client();
  await client.login();
  const before = (await client.request('/api/bookings')).data;
  await new Promise(resolve => server.close(resolve));
  db.close();
  db = openDB(path);
  server = createApp(db).listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  url = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual((await client.request('/api/bookings')).data, before);
  assert.throws(() => seed(db), /пустой/);
});
test('successful logins do not use up the attempt limit', async () => {
  run(db, 'DELETE FROM login_attempts');
  for (let i = 0; i < 22; i++) assert.equal((await new Client().login()).status, 200);
  run(db, 'DELETE FROM login_attempts');
});
test('login rate limit persists and returns a clear error', async () => {
  run(db, 'DELETE FROM login_attempts');
  const client = await new Client().init();
  for (let i = 0; i < 20; i++)
    assert.equal(
      (await client.request('/api/auth/login', 'POST', { email: 'absent@test.local', password: 'WrongPassword!' }))
        .status,
      401,
    );
  assert.equal(
    (await client.request('/api/auth/login', 'POST', { email: 'absent@test.local', password: 'WrongPassword!' }))
      .status,
    429,
  );
});

test('a database failure during the second insert rolls back the whole booking', () => {
  const s = one(db, 'SELECT * FROM shows WHERE id=4');
  const seats = all(db, 'SELECT id FROM seats WHERE hall_id=? LIMIT 2', s.hall_id).map(x => x.id);
  const count = one(db, 'SELECT count(*) AS n FROM bookings').n;
  db.exec(
    `CREATE TEMP TRIGGER injected_failure BEFORE INSERT ON booking_items WHEN NEW.seat_id=${seats[1]} BEGIN SELECT RAISE(ABORT,'injected failure'); END;`,
  );
  assert.throws(() => reserve(db, ids.user, payload(seats, crypto.randomUUID(), s.id)), /injected failure/);
  db.exec('DROP TRIGGER injected_failure');
  assert.equal(one(db, 'SELECT count(*) AS n FROM bookings').n, count);
  assert.equal(one(db, 'SELECT count(*) AS n FROM booking_items WHERE show_id=?', s.id).n, 0);
});
test('partial unique index prevents competing active booking even with no application SELECT', () => {
  const s = one(db, 'SELECT * FROM shows WHERE id=4');
  const seats = all(db, 'SELECT id FROM seats WHERE hall_id=? LIMIT 2', s.hall_id).map(x => x.id);
  const a = reserve(db, ids.user, payload([seats[0]], crypto.randomUUID(), s.id));
  const b = reserve(db, ids.user, payload([seats[1]], crypto.randomUUID(), s.id));
  assert.throws(
    () =>
      run(
        db,
        'INSERT INTO booking_items(booking_id,show_id,hall_id,seat_id,price) VALUES(?,?,?,?,?)',
        b.id,
        s.id,
        s.hall_id,
        seats[0],
        s.price,
      ),
    /UNIQUE/,
  );
  assert.ok(a.id);
});
test('local calendar date filter handles a session near midnight in Dushanbe', async () => {
  const s = saveEntity(db, 'shows', null, {
    ...one(db, 'SELECT * FROM shows WHERE id=4'),
    starts_at: '2098-12-31T20:00:00.000Z',
    ends_at: '2098-12-31T21:00:00.000Z',
  });
  const client = await new Client().init();
  const response = await client.request('/api/events?date=2099-01-01');
  assert.ok(response.data.some(e => e.id === s.event_id));
  assert.equal((await client.request('/api/events?date=2098-12-31')).data.length, 0);
  assert.equal((await client.request('/api/events?date=2026-02-31')).status, 400);
});
test('a user cannot cancel a booking once its session has started', () => {
  const s = one(db, 'SELECT * FROM shows WHERE id=5');
  const seat = one(db, 'SELECT id FROM seats WHERE hall_id=?', s.hall_id).id;
  const b = reserve(db, ids.user, payload([seat], crypto.randomUUID(), s.id));
  const realNow = Date.now;
  const RealDate = globalThis.Date;
  try {
    globalThis.Date = class extends RealDate {
      constructor(...args) {
        super(...(args.length ? args : [RealDate.parse(s.starts_at) + 1000]));
      }
      static now() {
        return RealDate.parse(s.starts_at) + 1000;
      }
    };
    assert.throws(() => cancelBooking(db, b.id, { id: ids.user, role: 'user' }), /начался/);
  } finally {
    globalThis.Date = RealDate;
    Date.now = realNow;
  }
});
