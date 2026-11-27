import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDB, one, all, run } from '../server/db.js';
import { createApp } from '../server/app.js';
import { seed } from '../server/setup.js';
import { seatZone, seatPrice } from '../server/domain.js';

let db, server, url, show;
const letters = [];

class Client {
  cookie = '';
  csrf = '';
  async request(route, method = 'GET', body) {
    const response = await fetch(url + route, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: this.cookie, 'X-CSRF-Token': this.csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const cookie = response.headers.get('set-cookie');
    if (cookie) this.cookie = cookie.split(';')[0];
    const data = await response.json();
    if (data.csrf) this.csrf = data.csrf;
    return { status: response.status, data };
  }
  async init() {
    await this.request('/api/auth/me');
    return this;
  }
  login(email = 'user@antrakt.test', password = 'UserDemo2026!') {
    return this.request('/api/auth/login', 'POST', { email, password });
  }
}
const seatsOf = (showId, n, offset = 0) =>
  all(
    db,
    'SELECT s.id FROM seats s JOIN shows sh ON sh.hall_id=s.hall_id WHERE sh.id=? ORDER BY s.id LIMIT ? OFFSET ?',
    showId,
    n,
    offset,
  ).map(s => s.id);

before(async () => {
  db = openDB(':memory:');
  seed(db);
  show = one(
    db,
    "SELECT * FROM shows WHERE status='active' AND starts_at>? ORDER BY id LIMIT 1 OFFSET 3",
    new Date().toISOString(),
  );
  server = createApp(db, { mailer: letter => letters.push(letter) }).listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
});
const clearLimits = () => run(db, 'DELETE FROM login_attempts');

test('search matches venue names and descriptions, not only titles', async () => {
  const client = await new Client().init();
  const byVenue = (await client.request('/api/events?q=' + encodeURIComponent('луч'))).data;
  assert.ok(byVenue.length > 0);
  assert.ok(byVenue.every(e => e.venue_names.toLocaleLowerCase('ru').includes('луч')));
  const byDescription = (await client.request('/api/events?q=' + encodeURIComponent('САКСОФОНА'))).data;
  assert.deepEqual(
    byDescription.map(e => e.title),
    ['Джаз под звёздами'],
  );
});

test('middle rows form a comfort zone; the booking total uses per-seat prices', async () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map(row => seatZone(row, 8)),
    ['standard', 'standard', 'comfort', 'comfort', 'comfort', 'comfort', 'standard', 'standard'],
  );
  assert.equal(seatPrice(3500, 'comfort'), 4400);
  assert.equal(seatPrice(3500, 'standard'), 3500);
  const client = await new Client().init();
  await client.login();
  const detail = (await client.request('/api/shows/' + show.id)).data;
  const comfort = detail.seats.find(s => s.zone === 'comfort' && !s.occupied);
  const standard = detail.seats.find(s => s.zone === 'standard' && !s.occupied);
  assert.equal(comfort.price, detail.comfort_price);
  const booking = await client.request('/api/bookings', 'POST', {
    show_id: show.id,
    seat_ids: [comfort.id, standard.id],
    idempotency_key: crypto.randomUUID(),
    total: 1,
  });
  assert.equal(booking.status, 201);
  assert.equal(booking.data.total, comfort.price + standard.price);
  assert.deepEqual(
    all(db, 'SELECT price FROM booking_items WHERE booking_id=? ORDER BY price', booking.data.id).map(r => r.price),
    [standard.price, comfort.price].sort((a, b) => a - b),
  );
});

test('a held seat is blocked for others, survives sign-in and is released by booking', async () => {
  const [seat] = seatsOf(show.id, 1, 10);
  const guest = await new Client().init();
  const other = await new Client().init();
  const held = await guest.request(`/api/shows/${show.id}/hold`, 'PUT', { seat_ids: [seat] });
  assert.equal(held.status, 200);
  assert.ok(Date.parse(held.data.expires) - Date.now() > 9 * 60000);
  // Another visitor sees the seat as held and cannot hold or book it.
  const view = (await other.request('/api/shows/' + show.id)).data.seats.find(s => s.id === seat);
  assert.equal(view.held, 1);
  assert.equal((await other.request(`/api/shows/${show.id}/hold`, 'PUT', { seat_ids: [seat] })).status, 409);
  clearLimits();
  await other.request('/api/auth/register', 'POST', {
    name: 'Другой',
    email: 'other@test.local',
    password: 'OtherPass2026!',
  });
  const blocked = await other.request('/api/bookings', 'POST', {
    show_id: show.id,
    seat_ids: [seat],
    idempotency_key: crypto.randomUUID(),
  });
  assert.equal(blocked.status, 409);
  // The guest signs in: the hold moves to the new session and the seat can be booked.
  assert.equal((await guest.login()).status, 200);
  const mine = (await guest.request('/api/shows/' + show.id)).data;
  assert.equal(mine.seats.find(s => s.id === seat).mine, 1);
  assert.ok(mine.hold_expires);
  const booked = await guest.request('/api/bookings', 'POST', {
    show_id: show.id,
    seat_ids: [seat],
    idempotency_key: crypto.randomUUID(),
  });
  assert.equal(booked.status, 201);
  assert.equal(one(db, 'SELECT count(*) n FROM seat_holds').n, 0);
});

test('an expired hold no longer blocks; holds are limited and replaced per visitor', async () => {
  const [a, b] = seatsOf(show.id, 2, 20);
  const first = await new Client().init();
  const second = await new Client().init();
  await first.request(`/api/shows/${show.id}/hold`, 'PUT', { seat_ids: [a] });
  run(db, 'UPDATE seat_holds SET expires=?', Date.now() - 1);
  assert.equal((await second.request(`/api/shows/${show.id}/hold`, 'PUT', { seat_ids: [a] })).status, 200);
  // A new selection replaces the previous one instead of adding to it.
  await second.request(`/api/shows/${show.id}/hold`, 'PUT', { seat_ids: [b] });
  assert.deepEqual(
    all(db, 'SELECT seat_id FROM seat_holds').map(r => r.seat_id),
    [b],
  );
  assert.equal((await second.request(`/api/shows/${show.id}/hold`, 'PUT', { seat_ids: [] })).status, 200);
  assert.equal(one(db, 'SELECT count(*) n FROM seat_holds').n, 0);
  const many = seatsOf(show.id, 21, 0);
  assert.equal((await second.request(`/api/shows/${show.id}/hold`, 'PUT', { seat_ids: many })).status, 400);
});

test('password reset by emailed link: one-time, signs out everywhere, same answer for unknown email', async () => {
  clearLimits();
  const client = await new Client().init();
  await client.request('/api/auth/register', 'POST', {
    name: 'Забывчивый',
    email: 'forgot@test.local',
    password: 'OldPass2026!',
  });
  const otherDevice = await new Client().init();
  await otherDevice.login('forgot@test.local', 'OldPass2026!');
  letters.length = 0;
  const unknown = await client.request('/api/auth/forgot', 'POST', { email: 'nobody@test.local' });
  const known = await client.request('/api/auth/forgot', 'POST', { email: 'FORGOT@test.local' });
  assert.deepEqual([unknown.status, known.status], [200, 200]);
  assert.deepEqual(unknown.data, known.data);
  assert.equal(letters.length, 1);
  assert.equal(letters[0].to, 'forgot@test.local');
  const token = letters[0].text.match(/token=([0-9a-f]{64})/)[1];
  assert.equal(
    one(db, 'SELECT count(*) n FROM password_resets WHERE token_hash=?', token).n,
    0,
    'only a hash is stored',
  );
  // The link is opened from the letter, usually without being signed in.
  const fromLetter = await new Client().init();
  assert.equal((await fromLetter.request('/api/auth/reset', 'POST', { token, password: 'short' })).status, 400);
  assert.equal((await fromLetter.request('/api/auth/reset', 'POST', { token, password: 'NewPass2026!' })).status, 200);
  assert.equal((await fromLetter.request('/api/auth/reset', 'POST', { token, password: 'Again2026!!' })).status, 400);
  assert.equal((await client.request('/api/bookings')).status, 401);
  assert.equal((await otherDevice.request('/api/bookings')).status, 401);
  assert.equal((await new Client().init().then(c => c.login('forgot@test.local', 'OldPass2026!'))).status, 401);
  assert.equal((await new Client().init().then(c => c.login('forgot@test.local', 'NewPass2026!'))).status, 200);
  run(db, 'UPDATE password_resets SET expires=0');
  clearLimits();
});

test('profile: change name and password; other devices are signed out, this one stays', async () => {
  clearLimits();
  const client = await new Client().init();
  await client.request('/api/auth/register', 'POST', {
    name: 'Профиль',
    email: 'profile@test.local',
    password: 'ProfPass2026!',
  });
  const otherDevice = await new Client().init();
  await otherDevice.login('profile@test.local', 'ProfPass2026!');
  const renamed = await client.request('/api/account', 'PUT', { name: '  Новое имя  ' });
  assert.equal(renamed.data.user.name, 'Новое имя');
  assert.equal((await client.request('/api/account', 'PUT', { name: 'Я' })).status, 400);
  const wrong = await client.request('/api/account/password', 'POST', {
    current_password: 'WrongPass2026!',
    new_password: 'NextPass2026!',
  });
  assert.equal(wrong.status, 400);
  const changed = await client.request('/api/account/password', 'POST', {
    current_password: 'ProfPass2026!',
    new_password: 'NextPass2026!',
  });
  assert.equal(changed.status, 200);
  assert.equal((await client.request('/api/bookings')).status, 200);
  assert.equal((await otherDevice.request('/api/bookings')).status, 401);
  assert.equal((await new Client().init().then(c => c.login('profile@test.local', 'NextPass2026!'))).status, 200);
  const guest = await new Client().init();
  assert.equal((await guest.request('/api/account', 'PUT', { name: 'Гость' })).status, 401);
  clearLimits();
});
