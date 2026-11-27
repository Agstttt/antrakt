import { catalogRecords, catalogRecord, validateCity } from './catalog.js';
import express from 'express';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { all, one, run, transaction } from './db.js';
import {
  AppError,
  fail,
  text,
  integer,
  passwordHash,
  passwordMatches,
  reserve,
  cancelBooking,
  saveEntity,
  deleteEntity,
  entityFields,
  showQuery,
  bookings,
  now,
  sha256,
  seatZone,
  seatPrice,
  holdSeats,
} from './domain.js';

// QR codes on e-tickets are drawn by a small MIT library served from node_modules (no CDN).
const qrScript = createRequire(import.meta.url).resolve('qrcode-generator');
const SESSION_COOKIE = 'antrakt_session';
const RESET_MS = 30 * 60000;
// There is no mail server in the local version: «letters» are printed to the server console.
const consoleMailer = ({ to, subject, text }) => console.log(`\n[Письмо для ${to}] ${subject}\n${text}\n`);
export function createApp(db, { mailer = consoleMailer } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    next();
  });
  app.use(express.json({ limit: '32kb' }));
  const cookieOptions = {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.COOKIE_SECURE === '1',
    path: '/',
    maxAge: 7 * 86400000,
  };
  function newSession(res, userId) {
    const token = randomBytes(32).toString('hex'),
      csrf = randomBytes(32).toString('hex');
    run(
      db,
      'INSERT INTO sessions(token,user_id,csrf,expires) VALUES(?,?,?,?)',
      token,
      userId,
      csrf,
      Date.now() + 7 * 86400000,
    );
    res.cookie(SESSION_COOKIE, token, cookieOptions);
    return { token, user_id: userId, csrf };
  }
  // Guests get a stateless double-submit token (cookie "anon.<csrf>"): no database row per visitor or request.
  // A database session is created only on login/registration.
  function guestSession(res, token) {
    if (/^anon\.[0-9a-f]{64}$/.test(token || '')) return { token, user_id: null, csrf: token.slice(5), guest: true };
    const csrf = randomBytes(32).toString('hex');
    res.cookie(SESSION_COOKIE, 'anon.' + csrf, cookieOptions);
    return { token: 'anon.' + csrf, user_id: null, csrf, guest: true };
  }
  let lastCleanup = 0;
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const timestamp = Date.now();
    // Expired rows are filtered on read; physical cleanup runs at most every 10 minutes.
    if (timestamp - lastCleanup > 10 * 60000) {
      lastCleanup = timestamp;
      run(db, 'DELETE FROM sessions WHERE expires<?', timestamp);
    }
    const token = (req.headers.cookie || '')
      .split(';')
      .map(s => s.trim())
      .find(s => s.startsWith(SESSION_COOKIE + '='))
      ?.slice(SESSION_COOKIE.length + 1);
    req.session =
      token &&
      !token.startsWith('anon.') &&
      one(db, 'SELECT * FROM sessions WHERE token=? AND expires>=?', token, timestamp);
    if (!req.session) req.session = guestSession(res, token);
    req.user = req.session.user_id
      ? one(db, 'SELECT id,name,email,role FROM users WHERE id=?', req.session.user_id)
      : null;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.headers['x-csrf-token'] !== req.session.csrf)
        return next(new AppError(403, 'Сессия обновилась. Перезагрузите страницу и повторите действие.'));
      if (req.body !== undefined && (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body)))
        return next(new AppError(400, 'Ожидается объект с полями запроса.'));
      req.body ??= {};
      const origin = req.headers.origin;
      if (origin && origin !== `${req.protocol}://${req.get('host')}`)
        return next(new AppError(403, 'Запрос с другого сайта запрещён.'));
    }
    next();
  });
  // Seat holds are keyed by a hash of the session cookie, so guests can hold seats too.
  const holderId = req => sha256(req.session.token);
  const auth = (req, res, next) => (req.user ? next() : next(new AppError(401, 'Войдите, чтобы продолжить.')));
  const admin = (req, res, next) =>
    req.user?.role === 'admin' ? next() : next(new AppError(403, 'Доступ только для администратора.'));
  app.get('/api/auth/me', (req, res) => res.json({ user: req.user, csrf: req.session.csrf }));
  function credentials(req) {
    const email = text(req.body.email, 'Email', 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Введите корректный email.');
    const password = req.body.password;
    if (typeof password !== 'string' || password.length < 8 || password.length > 128)
      fail(400, 'Пароль должен содержать от 8 до 128 символов.');
    return { email, password };
  }
  // Throttle by IP: failed logins and every registration count; a successful login does not.
  function limit(req) {
    run(db, 'DELETE FROM login_attempts WHERE expires<?', Date.now());
    const attempt = one(db, 'SELECT count FROM login_attempts WHERE key=?', req.ip);
    if (attempt?.count >= 20) fail(429, 'Слишком много попыток. Попробуйте через 15 минут.');
  }
  function countAttempt(req) {
    run(
      db,
      'INSERT INTO login_attempts(key,count,expires) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1',
      req.ip,
      Date.now() + 15 * 60000,
    );
  }
  function signedIn(req, res, user) {
    run(db, 'DELETE FROM sessions WHERE token=?', req.session.token);
    const oldHolder = holderId(req);
    const session = newSession(res, user.id);
    // Seats held while browsing as a guest stay held after signing in.
    run(db, 'UPDATE seat_holds SET holder=? WHERE holder=?', sha256(session.token), oldHolder);
    res.json({ user: { id: user.id, name: user.name, email: user.email, role: user.role }, csrf: session.csrf });
  }
  app.post('/api/auth/register', (req, res) => {
    limit(req);
    countAttempt(req);
    const { email, password } = credentials(req);
    const name = text(req.body.name, 'Имя', 80, 2);
    if (one(db, 'SELECT id FROM users WHERE email=?', email)) fail(409, 'Этот email уже зарегистрирован.');
    const result = run(
      db,
      'INSERT INTO users(name,email,password_hash) VALUES(?,?,?)',
      name,
      email,
      passwordHash(password),
    );
    signedIn(req, res, one(db, 'SELECT * FROM users WHERE id=?', Number(result.lastInsertRowid)));
  });
  // A fixed dummy hash gives nonexistent accounts the same password verification path.
  const dummyHash = passwordHash(randomBytes(32).toString('hex'));
  app.post('/api/auth/login', (req, res) => {
    limit(req);
    let email, password;
    try {
      ({ email, password } = credentials(req));
    } catch (error) {
      countAttempt(req);
      throw error;
    }
    const user = one(db, 'SELECT * FROM users WHERE email=?', email);
    const valid = passwordMatches(password, user?.password_hash || dummyHash);
    if (!user || !valid) {
      countAttempt(req);
      fail(401, 'Неверный email или пароль.');
    }
    signedIn(req, res, user);
  });
  app.post('/api/auth/logout', (req, res) => {
    run(db, 'DELETE FROM sessions WHERE token=?', req.session.token);
    res.clearCookie(SESSION_COOKIE, cookieOptions);
    res.json({ ok: true });
  });
  function password(value, label = 'Пароль') {
    if (typeof value !== 'string' || value.length < 8 || value.length > 128)
      fail(400, `${label} должен содержать от 8 до 128 символов.`);
    return value;
  }
  app.post('/api/auth/forgot', (req, res) => {
    limit(req);
    countAttempt(req);
    const email = text(req.body.email, 'Email', 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Введите корректный email.');
    const user = one(db, 'SELECT id,name,email FROM users WHERE email=?', email);
    if (user) {
      const token = randomBytes(32).toString('hex');
      transaction(db, () => {
        run(db, 'DELETE FROM password_resets WHERE user_id=? OR expires<?', user.id, Date.now());
        run(
          db,
          'INSERT INTO password_resets(token_hash,user_id,expires) VALUES(?,?,?)',
          sha256(token),
          user.id,
          Date.now() + RESET_MS,
        );
      });
      mailer({
        to: user.email,
        subject: 'Восстановление пароля в «Антракте»',
        text: `${user.name}, чтобы задать новый пароль, откройте ссылку в течение 30 минут:\n${req.protocol}://${req.get('host')}/#/reset?token=${token}`,
      });
    }
    // The same answer for known and unknown addresses: the form must not reveal who has an account.
    res.json({ ok: true });
  });
  app.post('/api/auth/reset', (req, res) => {
    limit(req);
    const token = typeof req.body.token === 'string' && /^[0-9a-f]{64}$/.test(req.body.token) ? req.body.token : '';
    const newPassword = password(req.body.password);
    const reset =
      token && one(db, 'SELECT * FROM password_resets WHERE token_hash=? AND expires>?', sha256(token), Date.now());
    if (!reset) {
      countAttempt(req);
      fail(400, 'Ссылка недействительна или устарела. Запросите восстановление ещё раз.');
    }
    transaction(db, () => {
      run(db, 'UPDATE users SET password_hash=? WHERE id=?', passwordHash(newPassword), reset.user_id);
      run(db, 'DELETE FROM password_resets WHERE user_id=?', reset.user_id);
      run(db, 'DELETE FROM sessions WHERE user_id=?', reset.user_id);
    });
    res.json({ ok: true });
  });
  app.put('/api/account', auth, (req, res) => {
    const name = text(req.body.name, 'Имя', 80, 2);
    run(db, 'UPDATE users SET name=? WHERE id=?', name, req.user.id);
    res.json({ user: { ...req.user, name } });
  });
  app.post('/api/account/password', auth, (req, res) => {
    limit(req);
    const current = typeof req.body.current_password === 'string' ? req.body.current_password : '';
    const next = password(req.body.new_password, 'Новый пароль');
    const user = one(db, 'SELECT password_hash FROM users WHERE id=?', req.user.id);
    if (!passwordMatches(current, user.password_hash)) {
      countAttempt(req);
      fail(400, 'Текущий пароль указан неверно.');
    }
    transaction(db, () => {
      run(db, 'UPDATE users SET password_hash=? WHERE id=?', passwordHash(next), req.user.id);
      // Sign out every other device; this browser stays signed in.
      run(db, 'DELETE FROM sessions WHERE user_id=? AND token<>?', req.user.id, req.session.token);
    });
    res.json({ ok: true });
  });
  app.get('/api/venues', (req, res) => {
    const requested = req.query.city || '';
    if (!validateCity(requested)) fail(400, 'Выберите Душанбе или Худжанд.');
    const city = requested === 'all' ? '' : requested;
    res.json(
      catalogRecords(
        db,
        'venues',
        all(
          db,
          "SELECT * FROM venues WHERE NOT EXISTS(SELECT 1 FROM catalog_hidden x WHERE x.entity='venues' AND x.record_id=venues.id) AND (?='' OR city=?) ORDER BY name",
          city,
          city,
        ),
      ),
    );
  });
  app.get('/api/venues/:id', (req, res) => {
    const venue = catalogRecord(
      db,
      'venues',
      one(
        db,
        "SELECT * FROM venues WHERE id=? AND NOT EXISTS(SELECT 1 FROM catalog_hidden x WHERE x.entity='venues' AND x.record_id=venues.id)",
        Number(req.params.id),
      ),
    );
    if (!venue) fail(404, 'Заведение не найдено.');
    res.json({
      ...venue,
      halls: all(db, 'SELECT * FROM halls WHERE venue_id=?', venue.id),
      shows: catalogRecords(
        db,
        'shows',
        all(
          db,
          `${showQuery} WHERE v.id=? AND s.status='active' AND s.starts_at>? ORDER BY s.starts_at`,
          venue.id,
          now(),
        ),
      ),
    });
  });
  app.get('/api/events', (req, res) => {
    const { q = '', type = '', venue = '', date = '', city: requestedCity = '' } = req.query;
    if (!validateCity(requestedCity)) fail(400, 'Выберите Душанбе или Худжанд.');
    const city = requestedCity === 'all' ? '' : requestedCity;
    if ([q, type, venue, date].some(v => typeof v !== 'string') || q.length > 200) fail(400, 'Некорректные фильтры.');
    if (
      date &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date)
    )
      fail(400, 'Некорректная дата.');
    res.json(
      catalogRecords(
        db,
        'events',
        all(
          db,
          `SELECT e.*,GROUP_CONCAT(DISTINCT v.city) AS cities,GROUP_CONCAT(DISTINCT v.name) AS venue_names,MIN(s.price) AS min_price,MIN(s.starts_at) AS next_show,COUNT(s.id) AS show_count FROM events e
      JOIN shows s ON s.event_id=e.id JOIN halls h ON h.id=s.hall_id JOIN venues v ON v.id=h.venue_id
      WHERE NOT EXISTS(SELECT 1 FROM catalog_hidden x WHERE x.entity='events' AND x.record_id=e.id) AND (?='' OR v.city=?) AND s.status='active' AND s.starts_at>? 
      AND (?='' OR e.type=?) AND (?='' OR h.venue_id=?) AND (?='' OR date(s.starts_at,'+5 hours')=?)
      GROUP BY e.id ORDER BY next_show`,
          city,
          city,
          now(),
          type,
          type,
          venue,
          venue,
          date,
          date,
        ),
      ).filter(
        // Search by title, description and venue name, case-insensitively for Cyrillic.
        e =>
          !q ||
          `${e.title} ${e.description} ${e.venue_names}`
            .toLocaleLowerCase('ru')
            .includes(q.trim().toLocaleLowerCase('ru')),
      ),
    );
  });
  app.get('/api/events/:id', (req, res) => {
    const event = catalogRecord(
      db,
      'events',
      one(
        db,
        "SELECT * FROM events WHERE id=? AND NOT EXISTS(SELECT 1 FROM catalog_hidden x WHERE x.entity='events' AND x.record_id=events.id)",
        Number(req.params.id),
      ),
    );
    if (!event) fail(404, 'Мероприятие не найдено.');
    res.json({
      ...event,
      shows: catalogRecords(
        db,
        'shows',
        all(
          db,
          `${showQuery} WHERE s.event_id=? AND s.status='active' AND s.starts_at>? ORDER BY s.starts_at`,
          event.id,
          now(),
        ),
      ),
    });
  });
  app.get('/api/shows/:id', (req, res) => {
    const show = catalogRecord(db, 'shows', one(db, `${showQuery} WHERE s.id=?`, Number(req.params.id)));
    if (!show) fail(404, 'Сеанс не найден.');
    const holder = holderId(req),
      timestamp = Date.now();
    const mine = one(
      db,
      'SELECT MIN(expires) AS expires FROM seat_holds WHERE show_id=? AND holder=? AND expires>?',
      show.id,
      holder,
      timestamp,
    );
    res.json({
      ...show,
      comfort_price: seatPrice(show.price, 'comfort'),
      hold_expires: mine?.expires ? new Date(mine.expires).toISOString() : null,
      seats: all(
        db,
        `SELECT seats.*,
          EXISTS(SELECT 1 FROM booking_items i WHERE i.seat_id=seats.id AND i.show_id=? AND i.active=1) AS occupied,
          EXISTS(SELECT 1 FROM seat_holds h WHERE h.seat_id=seats.id AND h.show_id=? AND h.expires>? AND h.holder<>?) AS held,
          EXISTS(SELECT 1 FROM seat_holds h WHERE h.seat_id=seats.id AND h.show_id=? AND h.expires>? AND h.holder=?) AS mine
        FROM seats WHERE hall_id=? ORDER BY row_number,seat_number`,
        show.id,
        show.id,
        timestamp,
        holder,
        show.id,
        timestamp,
        holder,
        show.hall_id,
      ).map(seat => {
        const zone = seatZone(seat.row_number, show.rows_count);
        return { ...seat, zone, price: seatPrice(show.price, zone) };
      }),
    });
  });
  app.put('/api/shows/:id/hold', (req, res) =>
    res.json(holdSeats(db, holderId(req), { show_id: Number(req.params.id), seat_ids: req.body.seat_ids })),
  );
  app.post('/api/bookings', auth, (req, res) =>
    res.status(201).json(reserve(db, req.user.id, req.body, holderId(req))),
  );
  app.get('/api/bookings', auth, (req, res) => res.json(bookings(db, 'WHERE b.user_id=?', [req.user.id])));
  app.get('/api/bookings/:id', auth, (req, res) => {
    const rows = bookings(db, 'WHERE b.id=? AND b.user_id=?', [Number(req.params.id), req.user.id]);
    if (!rows.length) fail(404, 'Бронирование не найдено.');
    res.json(rows[0]);
  });
  app.post('/api/bookings/:id/cancel', auth, (req, res) => {
    cancelBooking(db, Number(req.params.id), req.user);
    res.json({ ok: true });
  });
  app.use('/api/admin', auth, admin);
  app.get('/api/admin/stats', (req, res) => {
    const occupied = new Map(
      all(db, 'SELECT show_id,count(*) AS n FROM booking_items WHERE active=1 GROUP BY show_id').map(r => [
        r.show_id,
        r.n,
      ]),
    );
    const shows = all(db, `${showQuery} ORDER BY s.starts_at`).map(s => ({
      ...s,
      capacity: s.rows_count * s.seats_per_row,
      occupied: occupied.get(s.id) || 0,
    }));
    res.json({
      active_bookings: one(
        db,
        "SELECT count(*) AS n FROM bookings b JOIN shows s ON s.id=b.show_id WHERE b.status='active' AND s.ends_at>?",
        now(),
      ).n,
      booked_seats: one(
        db,
        'SELECT count(*) AS n FROM booking_items i JOIN shows s ON s.id=i.show_id WHERE i.active=1 AND s.ends_at>?',
        now(),
      ).n,
      shows,
    });
  });
  app.get('/api/admin/bookings', (req, res) => {
    const { q = '', status = '', show = '' } = req.query;
    if (
      [q, status, show].some(x => typeof x !== 'string') ||
      !['', 'active', 'cancelled', 'past'].includes(status) ||
      (show && !/^\d+$/.test(show))
    )
      fail(400, 'Некорректные фильтры.');
    const where = [],
      args = [];
    if (status === 'past') {
      where.push("b.status='active' AND s.ends_at<=?");
      args.push(now());
    } else if (status === 'active') {
      where.push("b.status='active' AND s.ends_at>?");
      args.push(now());
    } else if (status === 'cancelled') where.push("b.status='cancelled'");
    if (show) {
      where.push('b.show_id=?');
      args.push(Number(show));
    }
    // Text search stays in JS: SQLite LOWER/LIKE are not case-insensitive for Cyrillic.
    const needle = q.toLocaleLowerCase('ru');
    res.json(
      bookings(db, where.length ? 'WHERE ' + where.join(' AND ') : '', args).filter(
        b => !needle || `${b.code} ${b.user_name} ${b.email} ${b.title}`.toLocaleLowerCase('ru').includes(needle),
      ),
    );
  });
  app.post('/api/admin/shows/:id/cancel', (req, res) => {
    transaction(db, () => {
      if (!one(db, 'SELECT id FROM shows WHERE id=?', Number(req.params.id))) fail(404, 'Сеанс не найден.');
      run(db, "UPDATE shows SET status='cancelled' WHERE id=?", Number(req.params.id));
    });
    res.json({ ok: true });
  });
  app.get('/api/admin/:entity', (req, res) => {
    const entity = req.params.entity;
    if (!entityFields[entity]) fail(404, 'Раздел не найден.');
    const q = typeof req.query.q === 'string' ? req.query.q.toLowerCase() : '';
    res.json(
      all(db, `SELECT * FROM ${entity} ORDER BY id DESC`).filter(
        row => !q || Object.values(row).some(v => String(v).toLowerCase().includes(q)),
      ),
    );
  });
  app.post('/api/admin/:entity', (req, res) => res.status(201).json(saveEntity(db, req.params.entity, null, req.body)));
  app.put('/api/admin/:entity/:id', (req, res) =>
    res.json(saveEntity(db, req.params.entity, integer(Number(req.params.id), 'ID'), req.body)),
  );
  app.delete('/api/admin/:entity/:id', (req, res) => {
    deleteEntity(db, req.params.entity, integer(Number(req.params.id), 'ID'));
    res.json({ ok: true });
  });
  app.use('/api', (req, res) => res.status(404).json({ error: 'Маршрут не найден.' }));
  app.get('/vendor/qrcode.js', (req, res) => res.sendFile(qrScript));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    let status = error?.status || 500,
      message = error instanceof AppError ? error.message : 'Не удалось выполнить действие. Попробуйте ещё раз.';
    const text = String(error?.message ?? '');
    if (text.includes('schedule_overlap')) {
      status = 409;
      message = 'В этом зале уже есть сеанс в указанное время.';
    }
    if (text.includes('show_locked')) {
      status = 409;
      message =
        'У сеанса есть бронирования. Изменять зал, мероприятие и время нельзя. Отмените сеанс и создайте новый.';
    }
    if (text.includes('FOREIGN KEY')) {
      status = 409;
      message = 'Запись связана с другими данными. Удаление запрещено; проверьте выбранные связи.';
    }
    if (text.includes('UNIQUE constraint')) {
      status = 409;
      message = 'Запись уже существует или место занято. Обновите данные.';
    }
    if (text.includes('cancelled_final')) {
      status = 409;
      message = 'Отменённую запись нельзя восстановить.';
    }
    if (error?.type === 'entity.parse.failed') {
      status = 400;
      message = 'Некорректный JSON.';
    }
    if (status >= 500) console.error(error);
    res.status(status).json({ error: message });
  });
  return app;
}
