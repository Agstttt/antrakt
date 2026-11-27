import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { all, one, run, transaction } from './db.js';
export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const fail = (status, message) => {
  throw new AppError(status, message);
};
export function text(value, label, max = 200, min = 1) {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max)
    fail(400, `${label}: допустимо от ${min} до ${max} символов.`);
  return value.trim();
}
export function integer(value, label, min = 1, max = 2147483647) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    fail(400, `${label}: ожидается целое число от ${min} до ${max}.`);
  return value;
}
export function choice(value, values, label) {
  if (!values.includes(value)) fail(400, `Недопустимое значение: ${label}.`);
  return value;
}
export function utc(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{3})?)?Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    fail(400, 'Ожидается дата и время в UTC.');
  const normalized = new Date(value).toISOString();
  if (normalized.slice(0, 10) !== value.slice(0, 10)) fail(400, 'Некорректная календарная дата.');
  return normalized;
}
export function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
export function passwordMatches(password, hash) {
  const [salt, stored] = hash.split(':');
  return timingSafeEqual(Buffer.from(stored, 'hex'), scryptSync(password, salt, 64));
}
export const now = () => new Date().toISOString();
export const sha256 = value => createHash('sha256').update(value).digest('hex');

// Price zones: the middle third of the rows is «Комфорт», 25% dearer, rounded to whole somoni.
export function seatZone(row, rowsCount) {
  if (rowsCount < 3) return 'standard';
  return row > Math.floor(rowsCount / 3) && row <= Math.ceil((rowsCount * 2) / 3) ? 'comfort' : 'standard';
}
export function seatPrice(price, zone) {
  return zone === 'comfort' ? Math.round((price * 1.25) / 100) * 100 : price;
}

// A visitor may hold up to 20 seats of one show for 10 minutes while signing in and confirming.
export const HOLD_MS = 10 * 60000;
const heldByOther = (db, showId, seatId, holder) =>
  one(
    db,
    'SELECT 1 FROM seat_holds WHERE show_id=? AND seat_id=? AND expires>? AND (? IS NULL OR holder<>?)',
    showId,
    seatId,
    Date.now(),
    holder,
    holder,
  );
export function holdSeats(db, holder, input) {
  const showId = integer(input.show_id, 'Сеанс');
  if (!Array.isArray(input.seat_ids) || input.seat_ids.length > 20) fail(400, 'Можно удерживать до 20 мест.');
  const seats = [...new Set(input.seat_ids.map(id => integer(id, 'Место')))];
  return transaction(db, () => {
    const timestamp = Date.now();
    run(db, 'DELETE FROM seat_holds WHERE expires<=?', timestamp);
    // One selection per visitor: a new hold replaces the previous one (also for other shows).
    run(db, 'DELETE FROM seat_holds WHERE holder=?', holder);
    if (!seats.length) return { seat_ids: [], expires: null };
    const show = one(db, 'SELECT * FROM shows WHERE id=?', showId);
    if (!show) fail(404, 'Сеанс не найден.');
    if (show.status !== 'active' || show.starts_at <= now()) fail(409, 'Сеанс отменён или уже начался.');
    for (const id of seats) {
      if (!one(db, 'SELECT id FROM seats WHERE id=? AND hall_id=?', id, show.hall_id))
        fail(400, 'Место не принадлежит залу этого сеанса.');
      if (one(db, 'SELECT id FROM booking_items WHERE show_id=? AND seat_id=? AND active=1', showId, id))
        fail(409, 'Одно из мест уже занято. Схема обновлена — выберите другие места.');
      if (heldByOther(db, showId, id, holder))
        fail(409, 'Одно из мест только что выбрал другой посетитель. Схема обновлена — выберите другие места.');
      run(
        db,
        'INSERT INTO seat_holds(show_id,seat_id,holder,expires) VALUES(?,?,?,?)',
        showId,
        id,
        holder,
        timestamp + HOLD_MS,
      );
    }
    return { seat_ids: seats, expires: new Date(timestamp + HOLD_MS).toISOString() };
  });
}
export function reserve(db, userId, input, holder = null) {
  const showId = integer(input.show_id, 'Сеанс');
  const key = text(input.idempotency_key, 'Ключ запроса', 100, 8);
  if (!Array.isArray(input.seat_ids) || input.seat_ids.length < 1 || input.seat_ids.length > 20)
    fail(400, 'Выберите от 1 до 20 мест.');
  const seats = input.seat_ids.map(id => integer(id, 'Место')).sort((a, b) => a - b);
  if (new Set(seats).size !== seats.length) fail(400, 'Места не должны повторяться.');
  const hash = createHash('sha256')
    .update(JSON.stringify([showId, seats]))
    .digest('hex');
  return transaction(db, () => {
    const existing = one(db, 'SELECT * FROM bookings WHERE user_id=? AND idempotency_key=?', userId, key);
    if (existing) {
      if (existing.request_hash !== hash) fail(409, 'Этот ключ уже использован для другого выбора мест.');
      return existing;
    }
    const show = one(db, 'SELECT s.*,h.rows_count FROM shows s JOIN halls h ON h.id=s.hall_id WHERE s.id=?', showId);
    if (!show) fail(404, 'Сеанс не найден.');
    if (show.status !== 'active' || show.starts_at <= now()) fail(409, 'Сеанс отменён или уже начался.');
    const prices = new Map();
    for (const id of seats) {
      const seat = one(db, 'SELECT id,row_number FROM seats WHERE id=? AND hall_id=?', id, show.hall_id);
      if (!seat) fail(400, 'Место не принадлежит залу этого сеанса.');
      if (one(db, 'SELECT id FROM booking_items WHERE show_id=? AND seat_id=? AND active=1', showId, id))
        fail(409, 'Одно из мест уже занято. Схема обновлена — выберите другие места.');
      if (heldByOther(db, showId, id, holder))
        fail(409, 'Одно из мест сейчас выбирает другой посетитель. Схема обновлена — выберите другие места.');
      prices.set(id, seatPrice(show.price, seatZone(seat.row_number, show.rows_count)));
    }
    const result = run(
      db,
      'INSERT INTO bookings(user_id,show_id,code,created_at,total,idempotency_key,request_hash) VALUES(?,?,?,?,?,?,?)',
      userId,
      showId,
      `AN-${randomBytes(6).toString('hex').toUpperCase()}`,
      now(),
      [...prices.values()].reduce((sum, price) => sum + price, 0),
      key,
      hash,
    );
    const id = Number(result.lastInsertRowid);
    for (const seat of seats)
      run(
        db,
        'INSERT INTO booking_items(booking_id,show_id,hall_id,seat_id,price) VALUES(?,?,?,?,?)',
        id,
        showId,
        show.hall_id,
        seat,
        prices.get(seat),
      );
    if (holder) run(db, 'DELETE FROM seat_holds WHERE holder=?', holder);
    return one(db, 'SELECT * FROM bookings WHERE id=?', id);
  });
}
export function cancelBooking(db, id, user) {
  return transaction(db, () => {
    const booking = one(db, 'SELECT b.*,s.starts_at FROM bookings b JOIN shows s ON s.id=b.show_id WHERE b.id=?', id);
    if (!booking || (user.role !== 'admin' && booking.user_id !== user.id)) fail(404, 'Бронирование не найдено.');
    if (booking.status === 'cancelled') return;
    if (user.role !== 'admin' && booking.starts_at <= now()) fail(409, 'Сеанс уже начался: отмена недоступна.');
    run(db, "UPDATE bookings SET status='cancelled' WHERE id=?", id);
  });
}
export const types = ['cinema', 'theatre', 'concert'];
export const entityFields = {
  venues: b => ({
    name: text(b.name, 'Название'),
    type: choice(b.type, types, 'тип'),
    city: text(b.city, 'Город'),
    address: text(b.address, 'Адрес', 400),
    description: text(b.description, 'Описание', 5000),
  }),
  halls: b => ({
    venue_id: integer(b.venue_id, 'Заведение'),
    name: text(b.name, 'Название'),
    rows_count: integer(b.rows_count, 'Ряды', 1, 20),
    seats_per_row: integer(b.seats_per_row, 'Места', 1, 30),
  }),
  events: b => ({
    title: text(b.title, 'Название'),
    type: choice(b.type, types, 'тип'),
    description: text(b.description, 'Описание', 5000),
    duration: integer(b.duration, 'Продолжительность', 1, 600),
    age: choice(b.age, ['0+', '6+', '12+', '16+', '18+'], 'возраст'),
    poster: choice(b.poster, ['orbit', 'hamlet', 'jazz', 'city', 'garden', 'piano'], 'афиша'),
  }),
  shows: b => ({
    event_id: integer(b.event_id, 'Мероприятие'),
    hall_id: integer(b.hall_id, 'Зал'),
    starts_at: utc(b.starts_at),
    ends_at: utc(b.ends_at),
    price: integer(b.price, 'Стоимость в дирамах', 0, 100000000),
  }),
};
export function saveEntity(db, entity, id, input) {
  const parse = entityFields[entity];
  if (!parse) fail(404, 'Раздел не найден.');
  const data = parse(input);
  return transaction(db, () => {
    const old = id ? one(db, `SELECT * FROM ${entity} WHERE id=?`, id) : null;
    if (id && !old) fail(404, 'Запись не найдена.');
    if (entity === 'shows') {
      if (data.ends_at <= data.starts_at) fail(400, 'Конец сеанса должен быть позже начала.');
      if (data.starts_at <= now() && (!old || old.starts_at !== data.starts_at))
        fail(400, 'Новый сеанс должен начинаться в будущем.');
    }
    const schemeChanged =
      entity === 'halls' && old && (old.rows_count !== data.rows_count || old.seats_per_row !== data.seats_per_row);
    if (
      entity === 'halls' &&
      old &&
      (schemeChanged || old.venue_id !== data.venue_id) &&
      one(db, 'SELECT id FROM shows WHERE hall_id=?', id)
    )
      fail(409, 'У зала есть сеансы. Изменять схему и заведение нельзя.');
    const fields = Object.keys(data);
    if (old)
      run(db, `UPDATE ${entity} SET ${fields.map(f => `${f}=?`).join(',')} WHERE id=?`, ...Object.values(data), id);
    else
      id = Number(
        run(
          db,
          `INSERT INTO ${entity}(${fields.join(',')}) VALUES(${fields.map(() => '?').join(',')})`,
          ...Object.values(data),
        ).lastInsertRowid,
      );
    if (entity === 'halls' && (!old || schemeChanged)) {
      run(db, 'DELETE FROM seats WHERE hall_id=?', id);
      for (let row = 1; row <= data.rows_count; row++)
        for (let seat = 1; seat <= data.seats_per_row; seat++)
          run(db, 'INSERT INTO seats(hall_id,row_number,seat_number) VALUES(?,?,?)', id, row, seat);
    }
    return one(db, `SELECT * FROM ${entity} WHERE id=?`, id);
  });
}
export function deleteEntity(db, entity, id) {
  if (!entityFields[entity]) fail(404, 'Раздел не найден.');
  return transaction(db, () => {
    if (!one(db, `SELECT id FROM ${entity} WHERE id=?`, id)) fail(404, 'Запись не найдена.');
    if (entity === 'halls') {
      if (one(db, 'SELECT id FROM shows WHERE hall_id=?', id)) fail(409, 'У зала есть сеансы. Удаление запрещено.');
      run(db, 'DELETE FROM seats WHERE hall_id=?', id);
    }
    run(db, `DELETE FROM ${entity} WHERE id=?`, id);
    run(db, 'DELETE FROM catalog_meta WHERE entity=? AND record_id=?', entity, id);
    if (entity === 'venues' || entity === 'events')
      run(db, 'DELETE FROM catalog_hidden WHERE entity=? AND record_id=?', entity, id);
  });
}
export const showQuery = `SELECT s.*, e.title,e.type,e.poster,e.age,e.duration, h.name AS hall_name, h.rows_count,h.seats_per_row,v.name AS venue_name,v.city,v.address,v.id AS venue_id FROM shows s JOIN events e ON e.id=s.event_id JOIN halls h ON h.id=s.hall_id JOIN venues v ON v.id=h.venue_id`;
export function bookings(db, where = '', args = []) {
  const rows = all(
    db,
    `SELECT b.*,e.title,e.poster,s.starts_at,s.ends_at,s.status AS show_status,h.name AS hall_name,v.name AS venue_name,u.name AS user_name,u.email FROM bookings b JOIN shows s ON s.id=b.show_id JOIN events e ON e.id=s.event_id JOIN halls h ON h.id=s.hall_id JOIN venues v ON v.id=h.venue_id JOIN users u ON u.id=b.user_id ${where} ORDER BY b.created_at DESC,b.id DESC`,
    ...args,
  );
  if (!rows.length) return [];
  // One query for all seats instead of one per booking.
  const items = new Map(rows.map(b => [b.id, []]));
  for (const item of all(
    db,
    `SELECT i.booking_id,i.price,s.row_number,s.seat_number FROM booking_items i JOIN seats s ON s.id=i.seat_id WHERE i.booking_id IN (SELECT b.id FROM bookings b JOIN shows s ON s.id=b.show_id JOIN events e ON e.id=s.event_id JOIN halls h ON h.id=s.hall_id JOIN venues v ON v.id=h.venue_id JOIN users u ON u.id=b.user_id ${where}) ORDER BY s.row_number,s.seat_number`,
    ...args,
  )) {
    const { booking_id, ...seat } = item;
    items.get(booking_id)?.push(seat);
  }
  return rows.map(b => ({ ...b, items: items.get(b.id) }));
}
