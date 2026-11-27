import { fileURLToPath } from 'node:url';
import { openDB, one, run, transaction, all } from './db.js';
import { passwordHash, saveEntity, reserve } from './domain.js';
export function seed(db) {
  return transaction(db, () => seedData(db));
}
function seedData(db) {
  if (
    one(db, 'SELECT id FROM users LIMIT 1') ||
    one(db, 'SELECT id FROM venues LIMIT 1') ||
    one(db, 'SELECT id FROM events LIMIT 1')
  )
    throw new Error('Наполнение разрешено только для пустой базы. Существующие данные сохранены.');
  // Nested entity operations use savepoints inside the atomic seed transaction.
  const admin = Number(
    run(
      db,
      'INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,?)',
      'Администратор',
      'admin@antrakt.test',
      passwordHash('AdminDemo2026!'),
      'admin',
    ).lastInsertRowid,
  );
  const user = Number(
    run(
      db,
      'INSERT INTO users(name,email,password_hash) VALUES(?,?,?)',
      'Аниса',
      'user@antrakt.test',
      passwordHash('UserDemo2026!'),
    ).lastInsertRowid,
  );
  const venues = [
    [
      'Луч',
      'cinema',
      'Душанбе',
      'ул. Садовая, 12',
      'Небольшой кинотеатр для больших историй. Два уютных зала, мягкие кресла и настоящее удовольствие от кино.',
    ],
    [
      'Театр на площади',
      'theatre',
      'Душанбе',
      'площадь Искусств, 4',
      'Классические сюжеты и новый взгляд на сцену. Пространство встреч со спектаклями, которые остаются с вами.',
    ],
    [
      'Дом музыки «Сад»',
      'concert',
      'Худжанд',
      'ул. Абрикосовая, 8',
      'Камерные концерты, живой джаз и вечера фортепиано в самом сердце города.',
    ],
  ].map(([name, type, city, address, description]) =>
    saveEntity(db, 'venues', null, { name, type, city, address, description }),
  );
  const halls = [
    [0, 'Большой зал', 7, 10],
    [0, 'Малый зал', 5, 8],
    [1, 'Основная сцена', 8, 12],
    [2, 'Камерный зал', 6, 8],
  ].map(([v, name, rows_count, seats_per_row]) =>
    saveEntity(db, 'halls', null, { venue_id: venues[v].id, name, rows_count, seats_per_row }),
  );
  const events = [
    [
      'За пределами орбиты',
      'cinema',
      'orbit',
      125,
      '12+',
      'Один сигнал из далёкого космоса меняет всё. Визуальная фантастическая история о смелости, одиночестве и пути домой. Вымышленный фильм для демонстрации системы.',
    ],
    [
      'Гамлет. Тишина после',
      'theatre',
      'hamlet',
      150,
      '16+',
      'Знакомая история, рассказанная заново. Камерная постановка о выборе, памяти и словах, которые мы не успели произнести. Вымышленный спектакль.',
    ],
    [
      'Джаз под звёздами',
      'concert',
      'jazz',
      90,
      '6+',
      'Тёплый звук саксофона, мягкий ритм контрабаса и любимые джазовые темы. Вечер импровизаций в исполнении вымышленного квартета «Север».',
    ],
    [
      'Город, который спит',
      'cinema',
      'city',
      105,
      '12+',
      'Ночная прогулка превращается в маленькое путешествие по чужим историям. Атмосферное кино о случайных встречах и больших переменах.',
    ],
    [
      'Вишнёвый сад',
      'theatre',
      'garden',
      135,
      '12+',
      'Прощание с прошлым и надежда на будущее. Новая вымышленная постановка классической пьесы в уютном театре на площади.',
    ],
    [
      'Наедине с роялем',
      'concert',
      'piano',
      80,
      '0+',
      'Музыкальное путешествие от классики к современным мелодиям. Только рояль, приглушённый свет и время для себя.',
    ],
  ].map(([title, type, poster, duration, age, description]) =>
    saveEntity(db, 'events', null, { title, type, poster, duration, age, description }),
  );
  const localDay = new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10);
  for (let day = 1; day <= 7; day++)
    for (let i = 0; i < events.length; i++) {
      const start = new Date(`${localDay}T00:00:00+05:00`);
      start.setUTCDate(start.getUTCDate() + day);
      start.setUTCHours(start.getUTCHours() + (i < 3 ? 15 : 19));
      const event = events[i],
        hall = halls[[0, 2, 3, 1, 2, 3][i]];
      saveEntity(db, 'shows', null, {
        event_id: event.id,
        hall_id: hall.id,
        starts_at: start.toISOString(),
        ends_at: new Date(+start + event.duration * 60000).toISOString(),
        price: [4500, 8000, 12000, 3500, 7000, 9500][i],
      });
    }
  // Same event in another venue and a separate hall.
  const extra = new Date(`${localDay}T11:00:00+05:00`);
  extra.setUTCDate(extra.getUTCDate() + 2);
  saveEntity(db, 'shows', null, {
    event_id: events[2].id,
    hall_id: halls[2].id,
    starts_at: extra.toISOString(),
    ends_at: new Date(+extra + 90 * 60000).toISOString(),
    price: 10000,
  });
  const show = one(db, 'SELECT * FROM shows ORDER BY id LIMIT 1');
  const seats = all(db, 'SELECT id FROM seats WHERE hall_id=? ORDER BY id LIMIT 3', show.hall_id).map(s => s.id);
  reserve(db, user, { show_id: show.id, seat_ids: seats, idempotency_key: 'demo-reservation-1' });
  return { admin, user };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const db = openDB();
  try {
    if (process.argv.includes('--reset')) {
      transaction(db, () => {
        for (const table of [
          'seat_holds',
          'password_resets',
          'catalog_meta',
          'catalog_hidden',
          'booking_items',
          'bookings',
          'shows',
          'seats',
          'halls',
          'events',
          'venues',
          'sessions',
          'login_attempts',
          'users',
        ])
          run(db, `DELETE FROM ${table}`);
      });
      console.log('База очищена. Для демонстрационных данных: npm run db:seed');
    } else if (process.argv.includes('--seed')) {
      seed(db);
      console.log('Демоданные созданы. admin@antrakt.test / AdminDemo2026!; user@antrakt.test / UserDemo2026!');
    } else console.log('Структура базы готова. Данные сохранены.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
