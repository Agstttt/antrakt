'use strict';
const main = document.querySelector('#main');
const esc = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
// crypto.randomUUID exists only in secure contexts (HTTPS, localhost). Over plain HTTP on a LAN address
// fall back to getRandomValues, which is available everywhere.
const uid = () =>
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : [...crypto.getRandomValues(new Uint8Array(16))]
        .map(b => b.toString(16).padStart(2, '0'))
        .join('')
        .replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
const typeNames = { cinema: 'Кино', theatre: 'Театр', concert: 'Концерт' };
const money = n => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(n / 100) + ' сомони';
const dateTime = value =>
  new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Dushanbe',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
const dateShort = value =>
  new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Dushanbe', day: 'numeric', month: 'short' }).format(
    new Date(value),
  );
// All dates are shown in Asia/Dushanbe: fixed UTC+5, no daylight saving time.
const TZ_OFFSET_MS = 5 * 3600000,
  TZ_SUFFIX = '+05:00';
const localInput = value => new Date(Date.parse(value) + TZ_OFFSET_MS).toISOString().slice(0, 16);
const utcInput = value => new Date(value + ':00' + TZ_SUFFIX).toISOString();
const cityNames = ['Худжанд', 'Душанбе'];
let selectedCity = null;
try {
  const saved = localStorage.getItem('antrakt-city');
  if (cityNames.includes(saved)) selectedCity = saved;
} catch {
  /* Session preference remains available. */
}
function cityQuery() {
  return selectedCity ? '?city=' + encodeURIComponent(selectedCity) : '';
}
// Genitive forms for headings like «События Худжанда».
const cityGenitive = { Худжанд: 'Худжанда', Душанбе: 'Душанбе' };
function sourceInfo(record) {
  // Demo records are explained once by referenceNotice().
  if (record.demo) return '';
  if (!record.source_url) return '';
  return `<p class="source-note">Данные проверены ${esc(record.verified_at)} · <a href="${esc(record.source_url)}" target="_blank" rel="noopener noreferrer">Проверить у источника ↗</a></p>`;
}
function referenceNotice(record) {
  if (record.demo)
    return '<div class="reference-notice">Демо-афиша Худжанда: дата, цена и участники вымышлены. Это учебный пример, а не реальный анонс площадки.</div>';
  return record.reference
    ? '<div class="reference-notice">Расписание и цена «от» взяты из афиши. Бронирование в «Антракте» учебное: схема и занятость мест не связаны с кассой площадки. Перед посещением подтвердите билет у организатора.</div>'
    : '';
}
function showCityDialog() {
  const dialog = document.querySelector('#city-dialog');
  if (dialog.open) return;
  dialog.showModal();
}
function bindCityDialog() {
  const dialog = document.querySelector('#city-dialog');
  dialog.addEventListener('cancel', e => {
    if (!selectedCity) e.preventDefault();
  });
  dialog.querySelectorAll('[data-city-choice]').forEach(button =>
    button.addEventListener('click', async () => {
      selectedCity = button.dataset.cityChoice;
      try {
        localStorage.setItem('antrakt-city', selectedCity);
      } catch {
        /* Retain this selection for the current session. */
      }
      dialog.close();
      navigation();
      const path = (location.hash || '#/').slice(1).split('?')[0];
      if (path === '/afisha' || path === '/venues') {
        const p = contextParams();
        p.set('city', selectedCity);
        p.delete('venue');
        history.replaceState(null, '', '#' + path + '?' + p);
      }
      await render();
    }),
  );
}
let user = null,
  csrf = '',
  renderId = 0;
const drafts = new Map();
let venues = [];
async function api(path, options = {}) {
  let response;
  try {
    response = await fetch('/api' + path, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, ...options.headers },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new Error('Нет связи с сервером. Проверьте, что приложение запущено, и повторите.');
  }
  // A proxy or a crash may answer with HTML or an empty body: never surface a raw JSON SyntaxError.
  let body = null;
  try {
    body = await response.json();
  } catch {
    /* handled below */
  }
  if (!response.ok || body === null) {
    const error = new Error(body?.error || `Не удалось загрузить данные (код ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return body;
}
function toast(message) {
  const node = document.querySelector('#toast');
  node.textContent = message;
  node.classList.add('visible');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove('visible'), 4500);
}
function navigation() {
  const route = (location.hash || '#/').slice(1).split('?')[0];
  document.querySelector('#nav').innerHTML =
    `<a href="#/" class="${route === '/' ? 'active' : ''}">Главная</a><a href="#/afisha" class="${route === '/afisha' || route.startsWith('/event') || route.startsWith('/show') ? 'active' : ''}">Афиша</a><a href="#/venues" class="${route.startsWith('/venue') ? 'active' : ''}">Площадки</a><a href="#/account" class="${route.startsWith('/account') || route.startsWith('/booking') ? 'active' : ''}">Мои брони</a>${user?.role === 'admin' ? '<a href="#/admin" class="' + (route.startsWith('/admin') ? 'active' : '') + '">Управление</a>' : ''}`;
  document.querySelector('#city-switch').textContent = selectedCity || 'Выбрать город';
  document.querySelector('#city-switch').onclick = showCityDialog;
  document.querySelector('#account-nav').innerHTML = user
    ? `<span class="user-label">${esc(user.name)}</span><button id="logout" class="secondary">Выйти</button>`
    : '<a class="button secondary" href="#/login">Войти</a>';
  document.querySelector('#logout')?.addEventListener('click', async () => {
    try {
      await api('/auth/logout', { method: 'POST' });
      const me = await api('/auth/me');
      user = me.user;
      csrf = me.csrf;
      navigation();
      location.hash = '#/';
      await render();
      toast('Вы вышли из аккаунта.');
    } catch (e) {
      toast(e.message);
    }
  });
}
function contextParams() {
  const current = new URLSearchParams(location.hash.split('?')[1] || '');
  const p = new URLSearchParams();
  for (const key of ['q', 'date', 'type', 'venue', 'sort', 'city']) if (current.get(key)) p.set(key, current.get(key));
  if (!p.has('city') && selectedCity) p.set('city', selectedCity);
  return p;
}
function contextURL(path) {
  const p = contextParams();
  return '#' + path + (p.size ? '?' + p : '');
}
const localDay = value => new Date(Date.parse(value) + TZ_OFFSET_MS).toISOString().slice(0, 10);
function steps(current) {
  return `<ol class="booking-steps" aria-label="Шаги бронирования">${['Сеанс', 'Места', 'Подтверждение'].map((name, i) => `<li class="${i + 1 === current ? 'current' : i + 1 < current ? 'done' : ''}" ${i + 1 === current ? 'aria-current="step"' : ''}><span>${i + 1 < current ? '✓' : i + 1}</span>${name}</li>`).join('')}</ol>`;
}
function plural(n, one, few, many) {
  const mod10 = n % 10,
    mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}
function pageHead(title, description = '') {
  return `<div class="page-heading"><h1>${esc(title)}</h1>${description ? `<p class="muted">${esc(description)}</p>` : ''}</div>`;
}

function confirmAction(message) {
  const dialog = document.querySelector('#confirm');
  document.querySelector('#confirm-text').textContent = message;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve =>
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }),
  );
}
function empty(message) {
  return `<div class="empty">${esc(message)}</div>`;
}
const icon = name =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${{ search: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>', cinema: '<rect x="3" y="6" width="18" height="15" rx="2"/><path d="M3 11h18M7 6l3-4m3 4 3-4m3 4 2-3"/>', theatre: '<path d="M3 4h12v7c0 6-12 6-12 0zM9 17c4 7 12 3 12-3V7h-3M6 8h1m4 0h1M6 12q3 3 6 0"/>', concert: '<path d="M9 18V5l11-2v13M9 8l11-2"/><ellipse cx="6" cy="18" rx="3" ry="3"/><ellipse cx="17" cy="16" rx="3" ry="3"/>', all: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>', calendar: '<rect x="4" y="5" width="16" height="16" rx="2"/><path d="M8 3v4m8-4v4M4 11h16m-11 4h2"/>', pin: '<path d="M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0Z"/><circle cx="12" cy="10" r="2"/>' }[name] || ''}</svg>`;
function cards(events) {
  return events.length
    ? `<div class="cards">${events.map(e => `<a class="card" href="${contextURL('/event/' + e.id)}"><div class="poster"><div class="event-cover card-cover cover-${esc(e.poster)}"><span>${typeNames[e.type]}${e.demo ? ' · Демо' : ''}</span><i class="cover-icon">${icon(e.type)}</i><small>${e.show_count} ${plural(e.show_count, 'сеанс', 'сеанса', 'сеансов')}${e.cities ? ' · ' + esc(e.cities.split(',').join(', ')) : ''}</small></div><span class="age-badge">${e.age_unconfirmed ? 'Афиша' : esc(e.age)}</span></div><div class="card-content"><h3>${esc(e.title)}</h3><div class="card-tags"><span>${typeNames[e.type]}</span><span>${e.duration_estimated ? 'Время уточняется' : e.duration + ' мин'}</span></div><p class="card-line">${icon('calendar')}${dateTime(e.next_show)}</p><div class="card-footer"><span>от <strong>${money(e.min_price)}</strong></span><span class="ticket-button">Билеты →</span></div></div></a>`).join('')}</div>`
    : empty('По вашему запросу ничего не найдено. Попробуйте другую дату или сбросьте фильтры.');
}
function venueTiles() {
  return `<div class="venue-tiles">${venues
    .filter(v => !selectedCity || v.city === selectedCity)
    .map(
      v =>
        `<a class="venue-tile" href="#/venue/${v.id}"><div class="venue-cover ${v.type}"><strong>${typeNames[v.type]}</strong><span>${esc(v.city)}</span></div><div><strong>${esc(v.name)}</strong><span aria-hidden="true">→</span></div></a>`,
    )
    .join('')}</div>`;
}
function dateRibbon(params, base = '/afisha') {
  const today = new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 10);
  const selected = params.get('date') || '';
  const days = Array.from({ length: 21 }, (_, i) => {
    const d = new Date(today + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + i);
    return d;
  });
  const link = date => {
    const p = new URLSearchParams(params);
    if (date) p.set('date', date);
    else p.delete('date');
    return '#' + base + '?' + p;
  };
  return `<section class="date-browser" aria-label="Выбор даты"><div class="date-heading"><h2>Когда пойдём?</h2><a class="text-link" href="${link('')}">Все даты</a></div><div class="date-strip" tabindex="0" aria-label="Ближайшие 21 день, прокрутка по горизонтали"><a class="date-chip ${!selected ? 'active' : ''}" href="${link('')}" ${!selected ? 'aria-current="date"' : ''}><span>Без ограничений</span><strong>Все даты</strong><small>Вся афиша</small></a>${days
    .map((d, i) => {
      const date = d.toISOString().slice(0, 10);
      const weekday = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', timeZone: 'UTC' }).format(d);
      return `<a class="date-chip ${selected === date ? 'active' : ''} ${[0, 6].includes(d.getUTCDay()) ? 'weekend' : ''}" href="${link(date)}" ${selected === date ? 'aria-current="date"' : ''} aria-label="${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'long', timeZone: 'UTC' })}"><span>${i === 0 ? 'Сегодня' : i === 1 ? 'Завтра' : weekday}</span><strong>${d.getUTCDate()}</strong><small>${d.toLocaleDateString('ru-RU', { month: 'short', timeZone: 'UTC' })}</small></a>`;
    })
    .join(
      '',
    )}</div><form class="exact-date"><label>Другая дата<input name="date" type="date" value="${esc(selected)}" aria-label="Точная дата" required></label></form></section>`;
}
function activeFilters(params) {
  const labels = { q: 'Поиск', type: 'Формат', venue: 'Площадка', date: 'Дата' };
  return `<div class="active-filters">${[...params]
    .filter(([k, v]) => labels[k] && v)
    .map(([k, v]) => {
      const p = new URLSearchParams(params);
      p.delete(k);
      const value =
        k === 'type'
          ? typeNames[v]
          : k === 'venue'
            ? venues.find(x => String(x.id) === v)?.name
            : k === 'date'
              ? new Date(v + 'T12:00:00Z').toLocaleDateString('ru-RU', {
                  day: 'numeric',
                  month: 'long',
                  timeZone: 'UTC',
                })
              : v;
      return `<a href="#/afisha?${p}" aria-label="Убрать фильтр ${labels[k]}">${esc(value)} <span aria-hidden="true">×</span></a>`;
    })
    .join('')}</div>`;
}
async function landing(token) {
  const events = await api('/events' + cityQuery());
  if (token !== renderId) return;
  const featured = events.find(e => e.type === 'cinema') || events[0];
  let details = null;
  if (featured) {
    details = await api('/events/' + featured.id);
    if (token !== renderId) return;
  }
  const show = details?.shows.find(s => !selectedCity || s.city === selectedCity);
  const recommendations = Object.keys(typeNames)
    .map(type => events.find(e => e.type === type))
    .filter(Boolean);
  for (const event of events) {
    if (recommendations.length >= 4) break;
    if (!recommendations.some(r => r.id === event.id)) recommendations.push(event);
  }
  const more = events.filter(e => !recommendations.some(r => r.id === e.id));
  const today = localDay(new Date().toISOString());
  const citySuffix = selectedCity ? '&city=' + encodeURIComponent(selectedCity) : '';
  main.innerHTML = `<section class="landing-hero"><div class="landing-feature"><span class="feature-label">АНТРАКТ РЕКОМЕНДУЕТ${selectedCity ? ' · ' + esc(selectedCity.toLocaleUpperCase('ru')) : ''}</span><h1>${featured ? esc(featured.title) : 'Ваш следующий хороший вечер'}</h1><p>${featured ? esc(featured.description.trim().slice(0, 200)) : 'Кино, театр и живая музыка. Найдите событие, которое запомнится.'}</p>${featured ? `<div class="feature-tags"><span>${typeNames[featured.type]}</span><span>${featured.age_unconfirmed ? 'Возраст уточняется' : esc(featured.age)}</span><span>${featured.duration_estimated ? 'Длительность уточняется' : featured.duration + ' минут'}</span></div>` : ''}<div class="actions"><a class="button" href="${featured ? '#/event/' + featured.id : '#/afisha'}">${featured ? 'Выбрать сеанс →' : 'Открыть афишу →'}</a><a class="button secondary" href="#/afisha">Вся афиша</a></div></div><aside class="feature-ticket"><span class="ticket-kicker">ВАШ ПОВОД ВЫЙТИ В СВЕТ</span><div class="feature-ticket-main"><span>${show ? 'Ближайший сеанс' : 'Культура рядом'}</span><strong>${show ? dateShort(show.starts_at) : 'Антракт'}</strong><b>${show ? new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Dushanbe', hour: '2-digit', minute: '2-digit' }).format(new Date(show.starts_at)) : 'Кино · Театр · Концерты'}</b></div><div class="feature-ticket-bottom"><span>${show ? esc(show.venue_name) + ' · ' + esc(show.city) : 'Ваш город. Ваши впечатления.'}</span><strong>${featured ? 'от ' + money(featured.min_price) : 'Найдите своё событие'}</strong><small>Справочная афиша · Учебная бронь</small></div></aside></section><section class="landing-section"><div class="section-heading"><div><h2>Какой у вас план?</h2><p class="muted">Несколько идей, с которых можно начать.</p></div></div><div class="discovery-grid"><a class="discovery-card" href="#/afisha?date=${today}${citySuffix}"><span>01 / СПОНТАННЫЙ ВЕЧЕР</span><h3>Куда пойти сегодня</h3><p>События на сегодня — выберите то, что по настроению.</p><b>Посмотреть события →</b></a><a class="discovery-card" href="#/afisha?sort=price${citySuffix}"><span>02 / ПРИЯТНАЯ ЦЕНА</span><h3>Впечатления по карману</h3><p>Начните с самых доступных билетов в афише.</p><b>Сначала дешевле →</b></a><a class="discovery-card" href="#/afisha?type=theatre${citySuffix}"><span>03 / ВСТРЕЧА СО СЦЕНОЙ</span><h3>Вечер в театре</h3><p>Истории, которые можно пережить вместе.</p><b>Выбрать спектакль →</b></a></div></section><section class="landing-section recommended"><div class="section-heading"><div><h2>Советуем присмотреться</h2><p class="muted">Кино, спектакли и концерты ${selectedCity ? esc(cityGenitive[selectedCity] || selectedCity) : 'Душанбе и Худжанда'} на ближайшие дни.</p></div><a class="text-link" href="#/afisha">Вся афиша →</a></div>${recommendations.length ? cards(recommendations) : empty('Новые события скоро появятся в афише.')}</section>${more.length ? `<section class="landing-section"><div class="section-heading"><h2>Ещё в афише</h2><a class="text-link" href="#/afisha">Выбрать дату →</a></div>${cards(more)}</section>` : ''}<section class="landing-section"><div class="section-heading"><div><h2>Знакомые места, новые впечатления</h2><p class="muted">Посмотрите расписание любимой площадки.</p></div><a class="text-link" href="#/venues">Все площадки →</a></div>${venues.length ? venueTiles() : empty('Площадки пока не добавлены.')}</section><section class="landing-guide"><div><h2>Всё начинается с одного места</h2><p class="muted">Забронируйте билеты за несколько простых шагов.</p></div><ol><li><span>1</span><div><strong>Найдите событие</strong><small>Выберите день, формат и площадку.</small></div></li><li><span>2</span><div><strong>Выберите места</strong><small>На схеме зала или списком.</small></div></li><li><span>3</span><div><strong>Сохраните бронь</strong><small>Все детали — в разделе «Мои брони».</small></div></li></ol><a class="button secondary" href="#/afisha">Перейти к поиску →</a></section>`;
}
// Number of search/venue/sort filters, shown on the phone «Фильтры» button.
function filtersLabel(params) {
  const n =
    ['q', 'venue'].filter(k => params.get(k)).length + (params.get('sort') && params.get('sort') !== 'date' ? 1 : 0);
  return `Поиск и фильтры${n ? ` · ${n}` : ''}`;
}
let syncingFilters = false;
async function browse(params, token, partial = false) {
  const events = await api('/events?' + params);
  if (token !== renderId) return;
  const sort = params.get('sort') || 'date';
  if (sort === 'price') events.sort((a, b) => a.min_price - b.min_price);
  if (sort === 'title') events.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
  const markup = `${pageHead('Афиша', params.get('city') && params.get('city') !== 'all' ? 'События ' + (cityGenitive[params.get('city')] || params.get('city')) + '. Выберите день и формат.' : 'Кино, театр и концерты в Душанбе и Худжанде.')}<nav class="category-grid" aria-label="Категории событий">${[
    ['', 'Все события', 'all'],
    ['cinema', 'Кино', 'cinema'],
    ['theatre', 'Театр', 'theatre'],
    ['concert', 'Концерты', 'concert'],
  ]
    .map(([k, v, i]) => {
      const p = new URLSearchParams(params);
      if (k) p.set('type', k);
      else p.delete('type');
      return `<a href="#/afisha?${p}" class="category ${(params.get('type') || '') === k ? 'active' : ''}">${icon(i)}${v}</a>`;
    })
    .join(
      '',
    )}</nav>${dateRibbon(params)}<section aria-labelledby="afisha"><button type="button" class="secondary filters-toggle" id="filters-toggle" aria-expanded="false" aria-controls="filters">${filtersLabel(params)}</button><form class="browse-filters" id="filters" data-city="${esc(params.get('city') || 'all')}"><label class="search-field">Поиск<input name="q" type="search" placeholder="Название, площадка или слово из описания" maxlength="200" value="${esc(params.get('q') || '')}"></label><label>Город<select name="city">${[
    ['all', 'Все города'],
    ['Худжанд', 'Худжанд'],
    ['Душанбе', 'Душанбе'],
  ]
    .map(([k, v]) => `<option value="${k}" ${(params.get('city') || 'all') === k ? 'selected' : ''}>${v}</option>`)
    .join('')}</select></label><label>Площадка<select name="venue"><option value="">Все площадки</option>${venues
    .filter(v => !params.get('city') || params.get('city') === 'all' || v.city === params.get('city'))
    .map(
      v =>
        `<option value="${v.id}" ${params.get('venue') === String(v.id) ? 'selected' : ''}>${esc(v.name)} · ${esc(v.city)}</option>`,
    )
    .join('')}</select></label><label>Порядок<select name="sort">${[
    ['date', 'Ближайшие сначала'],
    ['price', 'Сначала дешевле'],
    ['title', 'По названию'],
  ]
    .map(([k, v]) => `<option value="${k}" ${sort === k ? 'selected' : ''}>${v}</option>`)
    .join(
      '',
    )}</select></label></form><div id="result-meta"><div class="section-heading"><h2 id="afisha">${params.get('date') ? 'События ' + esc(new Date(params.get('date') + 'T12:00:00Z').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' })) : 'Все события'}</h2><span class="muted" role="status">Найдено: ${events.length}</span></div>${activeFilters(params)}${['q', 'type', 'venue', 'date', 'sort'].some(k => params.get(k)) ? '<a class="reset-link" href="#/afisha">Сбросить все фильтры</a>' : ''}</div><div id="results">${cards(events)}${!events.length ? '<a class="button secondary" href="#/afisha">Показать всю афишу</a>' : ''}</div></section>`;
  if (partial) {
    const template = document.createElement('template');
    template.innerHTML = markup;
    const fresh = template.content;
    for (const selector of ['.category-grid a', '.date-browser a']) {
      const existing = main.querySelectorAll(selector),
        incoming = fresh.querySelectorAll(selector);
      existing.forEach((node, i) => {
        const next = incoming[i];
        if (!next) return;
        for (const attr of ['href', 'class', 'aria-current']) {
          if (next.hasAttribute(attr)) node.setAttribute(attr, next.getAttribute(attr));
          else node.removeAttribute(attr);
        }
      });
    }
    const dateInput = main.querySelector('.exact-date input');
    dateInput.value = params.get('date') || '';
    // The venue list depends on the city the form was built for, not on the select's current value.
    const form = main.querySelector('#filters');
    if (form.dataset.city !== (params.get('city') || 'all')) {
      form.replaceChildren(...fresh.querySelector('#filters').childNodes);
      form.dataset.city = params.get('city') || 'all';
    }
    main.querySelector('.page-heading p').textContent = fresh.querySelector('.page-heading p').textContent;
    syncingFilters = true;
    for (const name of ['q', 'venue', 'sort', 'city']) {
      const field = main.querySelector(`#filters [name="${name}"]`);
      if (field === document.activeElement) continue; // keep what the user is typing
      field.value = params.get(name) || (name === 'sort' ? 'date' : name === 'city' ? 'all' : '');
      if (field.tagName === 'SELECT') field.dispatchEvent(new Event('change', { bubbles: true }));
    }
    syncingFilters = false;
    main.querySelector('#filters-toggle').textContent = filtersLabel(params);
    main.querySelector('#result-meta').replaceChildren(...fresh.querySelector('#result-meta').childNodes);
    const results = main.querySelector('#results');
    results.classList.add('results-updated');
    results.replaceChildren(...fresh.querySelector('#results').childNodes);
    return;
  }
  main.innerHTML = markup;
  const exactDate = document.querySelector('.exact-date');
  exactDate.addEventListener('submit', e => e.preventDefault());
  exactDate.querySelector('input').addEventListener('change', e => {
    if (!e.target.value) return;
    const p = contextParams();
    p.set('date', e.target.value);
    location.hash = '#/afisha?' + p;
  });
  const filters = document.querySelector('#filters');
  // Filters apply as soon as they change; the search waits for a short pause in typing.
  function applyFilters() {
    const p = contextParams();
    const old = p.get('city') || 'all';
    for (const [k, v] of new FormData(filters)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    if (old !== p.get('city')) p.delete('venue');
    if (p.get('sort') === 'date') p.delete('sort');
    const next = '#/afisha?' + p;
    if (location.hash !== next) location.hash = next;
  }
  let searchTimer;
  filters.addEventListener('submit', e => {
    e.preventDefault();
    clearTimeout(searchTimer);
    applyFilters();
  });
  filters.addEventListener('change', e => {
    if (!syncingFilters && e.target.tagName === 'SELECT') applyFilters();
  });
  filters.addEventListener('input', e => {
    if (e.target.name !== 'q') return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(applyFilters, 400);
  });
  document.querySelector('#filters-toggle').addEventListener('click', e => {
    const open = main.classList.toggle('filters-open');
    e.currentTarget.setAttribute('aria-expanded', String(open));
  });
  const active = document.querySelector('.date-chip.active');
  if (active)
    document.querySelector('.date-strip').scrollLeft = Math.max(
      0,
      active.offsetLeft - document.querySelector('.date-strip').offsetLeft - 80,
    );
}

function schedule(shows) {
  const groups = new Map();
  for (const show of shows) {
    const day = localDay(show.starts_at);
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(show);
  }
  return (
    [...groups]
      .map(
        ([day, rows]) =>
          `<section class="schedule-day"><h3>${new Date(day + 'T12:00:00Z').toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })}</h3>${rows.map(s => `<div class="session-card"><div><strong>${esc(s.title)}</strong><a class="venue-inline" href="${contextURL('/venue/' + s.venue_id)}">${esc(s.venue_name)} · ${esc(s.city)}</a><small>${esc(s.hall_name)} · ${s.duration_estimated ? 'Длительность уточняется' : s.duration + ' мин'}</small></div><a class="session-button" href="${contextURL('/show/' + s.id)}"><strong>${new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Dushanbe', hour: '2-digit', minute: '2-digit' }).format(new Date(s.starts_at))}</strong><span>${s.price_from ? 'от ' : ''}${money(s.price)} · Выбрать места →</span></a></div>`).join('')}</section>`,
      )
      .join('') || empty('На этот день сеансов нет. Выберите другую дату или покажите все сеансы.')
  );
}
function schedulePicker(shows) {
  const params = contextParams();
  const date = params.get('date') || '';
  const venue = params.get('venue') || '';
  const dates = [...new Set(shows.map(s => localDay(s.starts_at)))];
  const places = [...new Map(shows.map(s => [s.venue_id, s.venue_name])).entries()];
  const city = params.get('city') || '';
  const filtered = shows.filter(
    s =>
      (!city || city === 'all' || s.city === city) &&
      (!date || localDay(s.starts_at) === date) &&
      (!venue || String(s.venue_id) === venue),
  );
  return `<section class="schedule" id="schedule"><div class="section-heading"><h2>Выберите сеанс</h2><span class="muted">Время Душанбе · UTC+5</span></div><form id="schedule-filter" class="schedule-filters"><label>День<select name="date"><option value="">Все даты</option>${date && !dates.includes(date) ? `<option value="${esc(date)}" selected>${esc(date)} · нет сеансов</option>` : ''}${dates.map(d => `<option value="${d}" ${date === d ? 'selected' : ''}>${new Date(d + 'T12:00:00Z').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'short', timeZone: 'UTC' })}</option>`).join('')}</select></label><label>Площадка<select name="venue"><option value="">Все площадки</option>${places.map(([id, name]) => `<option value="${id}" ${venue === String(id) ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select></label><button>Показать сеансы</button><button type="button" class="secondary" id="all-sessions">Все сеансы</button></form><div id="schedule-results"><div role="status" class="muted schedule-count">Найдено сеансов: ${filtered.length}</div>${schedule(filtered)}</div></section>`;
}
function updateSchedule(shows) {
  const template = document.createElement('template');
  template.innerHTML = schedulePicker(shows);
  const fresh = template.content.querySelector('#schedule-results');
  document.querySelector('#schedule-results').replaceChildren(...fresh.childNodes);
  const params = contextParams();
  for (const name of ['date', 'venue']) {
    const select = document.querySelector(`#schedule-filter [name="${name}"]`);
    const value = params.get(name) || '';
    if (value && ![...select.options].some(o => o.value === value)) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value + ' · нет сеансов';
      select.append(option);
    }
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  document
    .querySelector('.back')
    ?.setAttribute('href', contextURL(location.hash.startsWith('#/event/') ? '/afisha' : '/venues'));
}
function bindSchedule() {
  const base = location.hash.slice(1).split('?')[0];
  document.querySelector('#schedule-filter')?.addEventListener('submit', e => {
    e.preventDefault();
    const p = contextParams();
    for (const [k, v] of new FormData(e.target)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    location.hash = '#' + base + '?' + p;
  });
  document.querySelector('#all-sessions')?.addEventListener('click', () => {
    const p = contextParams();
    p.delete('date');
    p.delete('venue');
    location.hash = '#' + base + (p.size ? '?' + p : '');
  });
}
async function eventPage(id, token, partial = false) {
  const e = await api('/events/' + id);
  if (token !== renderId) return;
  const city = contextParams().get('city');
  if (city && city !== 'all') e.shows = e.shows.filter(s => s.city === city);
  if (partial) {
    updateSchedule(e.shows);
    return;
  }
  main.innerHTML = `<a class="back" href="${contextURL('/afisha')}">← К результатам афиши</a>${steps(1)}<div class="event-overview"><div class="event-cover cover-${esc(e.poster)}"><span>${typeNames[e.type]}${e.demo ? ' · Демо' : ''}</span><strong>${esc(e.title)}</strong><small>АНТРАКТ / АФИША</small></div><section>${pageHead(e.title)}<div class="card-tags"><span>${typeNames[e.type]}</span><span>${e.duration_estimated ? 'Длительность уточняется' : e.duration + ' минут'}</span><span>${e.age_unconfirmed ? 'Возраст уточняется' : esc(e.age)}</span></div><p class="description">${esc(e.description)}</p>${sourceInfo(e)}${referenceNotice(e)}<p class="muted">${e.shows.length ? `Ближайший сеанс: ${dateTime(e.shows[0].starts_at)}. От ${money(Math.min(...e.shows.map(s => s.price)))}.` : 'Расписание пока не опубликовано.'}</p><button id="go-schedule">Выбрать сеанс ↓</button></section></div>${schedulePicker(e.shows)}`;
  document.querySelector('#go-schedule').addEventListener('click', () =>
    document.querySelector('#schedule').scrollIntoView({
      block: 'start',
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    }),
  );
  bindSchedule();
}
async function venuePage(id, token, params = new URLSearchParams(), partial = false) {
  if (id) {
    const v = await api('/venues/' + id);
    if (token !== renderId) return;
    if (partial) {
      updateSchedule(v.shows);
      return;
    }
    main.innerHTML = `<a class="back" href="#/venues">← Все площадки</a>${pageHead(v.name, v.city + ' · ' + v.address)}<div class="venue-overview"><p class="description">${esc(v.description)}</p><dl class="venue-facts"><dt>Время работы</dt><dd>${esc(v.opening_hours || 'По расписанию мероприятий')}</dd><dt>Контакты</dt><dd>${v.phone ? `<a href="tel:${esc(v.phone.replace(/[^+0-9]/g, ''))}">${esc(v.phone)}</a>` : 'Телефон уточняется'}</dd></dl><a class="text-link" href="https://yandex.tj/maps/?text=${encodeURIComponent(v.city + ' ' + v.address)}" target="_blank" rel="noopener noreferrer">Найти на карте ↗</a>${sourceInfo(v)}<div class="hall-chips">${v.halls.map(h => `<span class="badge">${esc(h.name)} · ${h.rows_count * h.seats_per_row} мест</span>`).join('')}</div></div>${schedulePicker(v.shows)}`;
    bindSchedule();
  } else {
    const q = params.get('q') || '',
      city = params.get('city') || '',
      type = params.get('type') || '';
    const rows = venues.filter(
      v =>
        (!q || `${v.name} ${v.address}`.toLowerCase().includes(q.toLowerCase())) &&
        (!city || city === 'all' || v.city === city) &&
        (!type || v.type === type),
    );
    main.innerHTML = `${pageHead('Площадки', 'Найдите место, посмотрите залы и ближайшие события.')}<form id="venue-search" class="browse-filters"><label>Название или адрес<input type="search" name="q" value="${esc(q)}" placeholder="Найти площадку"></label><label>Город<select name="city"><option value="all" ${city === 'all' ? 'selected' : ''}>Все города</option>${[...new Set(venues.map(v => v.city))].map(c => `<option ${c === city ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label><label>Тип<select name="type"><option value="">Все площадки</option>${Object.entries(
      typeNames,
    )
      .map(([k, v]) => `<option value="${k}" ${k === type ? 'selected' : ''}>${v}</option>`)
      .join(
        '',
      )}</select></label><button>Найти площадку</button></form><p class="muted" role="status">Найдено: ${rows.length}</p><div class="venue-directory">${rows.map(v => `<article class="venue-card"><span class="badge">${typeNames[v.type]}</span><h2>${esc(v.name)}</h2><p class="venue-address">${icon('pin')}${esc(v.city)} · ${esc(v.address)}</p><p class="venue-hours">${esc(v.opening_hours || 'По расписанию мероприятий')}</p><p class="muted">${esc(v.description)}</p><a class="button secondary" href="#/venue/${v.id}">События и расписание →</a></article>`).join('')}</div>${!rows.length ? empty('Площадки не найдены. Попробуйте другой город или название.') + '<a class="button secondary" href="#/venues">Все площадки</a>' : ''}`;
    document.querySelector('#venue-search').addEventListener('submit', e => {
      e.preventDefault();
      location.hash = '#/venues?' + new URLSearchParams(new FormData(e.target));
    });
  }
}

let holdCountdown;
async function showPage(id, token) {
  const show = await api('/shows/' + id);
  if (token !== renderId) return;
  let draft = drafts.get(id);
  if (!draft) {
    try {
      draft = JSON.parse(sessionStorage.getItem('antrakt-draft-' + id));
    } catch {
      /* Invalid saved selection can be safely discarded. */
    }
  }
  if (!draft || !Array.isArray(draft.ids)) draft = { ids: [], key: uid() };
  // Seats this visitor already holds on the server win over a lost local draft.
  const held = show.seats.filter(s => s.mine).map(s => s.id);
  if (!draft.ids.length && held.length) draft = { ids: held, key: uid() };
  const valid = new Set(show.seats.filter(s => !s.occupied && !s.held).map(s => s.id));
  const filtered = draft.ids.filter(x => valid.has(x));
  if (filtered.length !== draft.ids.length) draft = { ids: filtered, key: uid() };
  drafts.set(id, draft);
  const canBook = show.status === 'active' && Date.parse(show.starts_at) > Date.now();
  main.innerHTML = `<a class="back" href="${contextURL('/event/' + show.event_id)}">← К мероприятию</a>${steps(2)}<h1 class="admin-title">${esc(show.title)}</h1><p class="muted">${dateTime(show.starts_at)} · ${esc(show.venue_name)} · ${esc(show.hall_name)}</p>${referenceNotice(show)}${sourceInfo(show)}${!canBook ? '<div class="error-box">Этот сеанс отменён или уже начался. Бронирование недоступно.</div>' : ''}<div class="booking-layout"><section class="hall" aria-label="Выбор мест"><div class="hall-toolbar"><span>Свободно: ${show.seats.filter(s => !s.occupied && !s.held).length} из ${show.seats.length}</span><div class="actions"><button class="secondary" type="button" id="seat-view" aria-pressed="false">Списком</button><button class="secondary" type="button" id="zoom-out" aria-label="Уменьшить места">−</button><button class="secondary" type="button" id="zoom-in" aria-label="Увеличить места">+</button></div></div><div class="screen">${show.type === 'cinema' ? 'ЭКРАН' : 'СЦЕНА'}</div><div class="seat-scroll" tabindex="0" aria-label="Схема зала, прокручивается по горизонтали"><div class="seat-grid">${Array.from(
    { length: show.rows_count },
    (_, i) =>
      `<div class="seat-row"><span class="row-label" aria-label="Ряд ${i + 1}">${i + 1}</span>${show.seats
        .filter(s => s.row_number === i + 1)
        .map(
          (s, index) =>
            // A central aisle splits rows of eight seats or more.
            `${show.seats_per_row >= 8 && index === Math.ceil(show.seats_per_row / 2) ? '<span class="aisle" aria-hidden="true"></span>' : ''}<button class="seat ${s.occupied ? 'occupied' : s.held ? 'held' : ''} ${s.zone === 'comfort' ? 'zone-comfort' : ''}" data-seat="${s.id}" aria-label="Ряд ${s.row_number}, место ${s.seat_number}, ${s.zone === 'comfort' ? 'комфорт, ' : ''}${money(s.price)}${s.occupied ? ', занято' : s.held ? ', выбирает другой посетитель' : ''}" aria-pressed="false" ${s.occupied || s.held || !canBook ? 'disabled' : ''}>${s.seat_number}</button>`,
        )
        .join('')}<span class="row-label">${i + 1}</span></div>`,
  ).join(
    '',
  )}</div></div><div class="legend"><span><i class="dot"></i>Стандарт · ${money(show.price)}</span>${show.comfort_price !== show.price ? `<span><i class="dot comfort"></i>Комфорт · ${money(show.comfort_price)}</span>` : ''}<span><i class="dot chosen"></i>Выбрано</span><span><i class="dot held"></i>Выбирают другие</span><span><i class="dot taken"></i>Занято</span></div><p class="note muted">Выбранные места удерживаются за вами 10 минут — этого хватит, чтобы войти и подтвердить бронь. До 20 мест за один раз.</p></section><aside class="summary"><h2>Ваше бронирование</h2><p class="muted">${dateTime(show.starts_at)}<br>${esc(show.venue_name)} · ${esc(show.hall_name)}</p><div id="selection" aria-live="polite"></div><p class="hold-timer" id="hold-timer" role="timer" hidden></p><button id="reserve" ${!canBook ? 'disabled' : ''}></button><p id="booking-error" role="alert"></p><p class="note muted">Без онлайн-оплаты. Отменить бронь можно в личном кабинете до начала сеанса.</p></aside></div>${canBook ? '<div class="mobile-booking-bar" id="mobile-bar" aria-hidden="true"><div><strong id="mobile-bar-total"></strong><span id="mobile-bar-seats"></span></div><button type="button" id="mobile-reserve" tabindex="-1"></button></div>' : ''}`;
  // The bar repeats the summary for small screens; it mirrors #reserve and is hidden from assistive tech.
  main.classList.toggle('has-booking-bar', canBook);
  let holdExpires = show.hold_expires ? Date.parse(show.hold_expires) : 0,
    holdTimer,
    holdTick;
  const priceOf = ids => show.seats.filter(s => ids.includes(s.id)).reduce((sum, s) => sum + s.price, 0);
  function showTimer() {
    const node = document.querySelector('#hold-timer');
    if (!node || holdTick !== holdCountdown) return clearInterval(holdTick);
    const left = holdExpires - Date.now();
    if (!draft.ids.length || !holdExpires) {
      node.hidden = true;
      return;
    }
    if (left <= 0) {
      clearInterval(holdTick);
      draft.ids = [];
      draft.key = uid();
      update(false);
      toast('Время удержания истекло, места освобождены. Выберите их снова.');
      render();
      return;
    }
    const minutes = Math.floor(left / 60000),
      seconds = Math.floor((left % 60000) / 1000);
    node.hidden = false;
    node.textContent = `Места удержаны за вами ещё ${minutes}:${String(seconds).padStart(2, '0')}`;
  }
  // Tell the server about the selection shortly after the last click; it holds the seats for 10 minutes.
  function syncHold(delay = 300) {
    if (!canBook) return;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(async () => {
      try {
        const result = await api(`/shows/${id}/hold`, { method: 'PUT', body: { seat_ids: draft.ids } });
        holdExpires = result.expires ? Date.parse(result.expires) : 0;
        showTimer();
      } catch (error) {
        if (error.status === 409) {
          await render();
          toast(error.message);
        }
      }
    }, delay);
  }
  // Only the seat page on screen may run the countdown.
  clearInterval(holdCountdown);
  holdCountdown = holdTick = setInterval(showTimer, 1000);
  function update(sync = true) {
    document.querySelectorAll('[data-seat]').forEach(button => {
      const selected = draft.ids.includes(Number(button.dataset.seat));
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    const selected = show.seats.filter(s => draft.ids.includes(s.id));
    document.querySelector('#selection').innerHTML = selected.length
      ? `<ul>${selected.map(s => `<li><span>Ряд ${s.row_number}, место ${s.seat_number}<small>${s.zone === 'comfort' ? 'Комфорт · ' : ''}${money(s.price)}</small></span><button type="button" class="remove-seat secondary" data-remove-seat="${s.id}" aria-label="Убрать ряд ${s.row_number}, место ${s.seat_number}">×</button></li>`).join('')}</ul><div class="total"><span>Итого · мест: ${selected.length}</span><strong>${money(priceOf(draft.ids))}</strong></div><button class="secondary clear-seats" type="button" id="clear-seats">Очистить выбор</button>`
      : '<p class="muted">Выберите места на схеме зала.</p>';
    document.querySelectorAll('[data-remove-seat]').forEach(b =>
      b.addEventListener('click', () => {
        draft.ids = draft.ids.filter(x => x !== Number(b.dataset.removeSeat));
        draft.key = uid();
        update();
      }),
    );
    document.querySelector('#clear-seats')?.addEventListener('click', () => {
      draft.ids = [];
      draft.key = uid();
      update();
    });
    const button = document.querySelector('#reserve');
    button.textContent = user ? 'Забронировать →' : 'Войти и продолжить →';
    button.disabled = !canBook || !selected.length;
    const bar = document.querySelector('#mobile-bar');
    if (bar) {
      document.querySelector('#mobile-bar-total').textContent = selected.length
        ? money(priceOf(draft.ids))
        : 'Выберите места';
      document.querySelector('#mobile-bar-seats').textContent = selected.length
        ? `${selected.length} ${plural(selected.length, 'место', 'места', 'мест')} · ${selected.map(s => `${s.row_number}-${s.seat_number}`).join(', ')}`
        : 'Нажмите на свободное место на схеме';
      const mobile = document.querySelector('#mobile-reserve');
      mobile.textContent = user ? 'Забронировать' : 'Войти';
      mobile.disabled = button.disabled;
    }
    try {
      sessionStorage.setItem('antrakt-draft-' + id, JSON.stringify(draft));
    } catch {
      /* Selection still works in memory when browser storage is unavailable. */
    }
    if (sync) syncHold();
    showTimer();
  }
  document.querySelectorAll('[data-seat]').forEach(button =>
    button.addEventListener('click', () => {
      const seat = Number(button.dataset.seat);
      if (draft.ids.includes(seat)) draft.ids = draft.ids.filter(x => x !== seat);
      else {
        if (draft.ids.length >= 20) return toast('В одной брони может быть до 20 мест.');
        draft.ids.push(seat);
      }
      draft.key = uid();
      update();
    }),
  );
  let zoom = 0;
  const hall = document.querySelector('.hall');
  function zoomTo(value) {
    zoom = Math.max(-1, Math.min(2, value));
    hall.classList.remove('zoom-small', 'zoom-large', 'zoom-largest');
    if (zoom) hall.classList.add(zoom === -1 ? 'zoom-small' : zoom === 1 ? 'zoom-large' : 'zoom-largest');
    document.querySelector('#zoom-out').disabled = zoom === -1;
    document.querySelector('#zoom-in').disabled = zoom === 2;
  }
  document.querySelector('#zoom-in').addEventListener('click', () => zoomTo(zoom + 1));
  document.querySelector('#zoom-out').addEventListener('click', () => zoomTo(zoom - 1));
  document.querySelector('#seat-view').addEventListener('click', e => {
    const list = hall.classList.toggle('seat-list');
    e.target.textContent = list ? 'Схемой' : 'Списком';
    e.target.setAttribute('aria-pressed', String(list));
  });
  // Renew the hold for a selection restored after reload or sign-in.
  update(Boolean(draft.ids.length));
  document
    .querySelector('#mobile-reserve')
    ?.addEventListener('click', () => document.querySelector('#reserve').click());
  document.querySelector('#reserve').addEventListener('click', async event => {
    if (!user) {
      location.hash = '#/login?next=' + encodeURIComponent(contextURL('/show/' + id).slice(1));
      return;
    }
    event.target.disabled = true;
    event.target.textContent = 'Оформляем…';
    document.querySelector('#booking-error').textContent = '';
    try {
      const booking = await api('/bookings', {
        method: 'POST',
        body: { show_id: Number(id), seat_ids: draft.ids, idempotency_key: draft.key },
      });
      drafts.delete(id);
      sessionStorage.removeItem('antrakt-draft-' + id);
      clearTimeout(holdTimer);
      clearInterval(holdTick);
      location.hash = '#/booking/' + booking.id;
    } catch (error) {
      if (error.status === 409) {
        await render();
        toast(error.message);
      } else if (error.status === 401) {
        user = null;
        location.hash = '#/login?next=' + encodeURIComponent(contextURL('/show/' + id).slice(1));
      } else {
        document.querySelector('#booking-error').textContent = error.message;
        update();
      }
    }
  });
}
async function authPage(register, params) {
  const next = params.get('next') || '/account';
  const showMatch = next.match(/^\/show\/(\d+)/);
  let pending = null;
  if (showMatch) {
    try {
      pending = await api('/shows/' + showMatch[1]);
    } catch {
      /* Login remains available if the show was removed. */
    }
  }
  main.innerHTML = `${pending ? `<div class="auth-context">${steps(2)}<strong>${esc(pending.title)}</strong><p>${dateTime(pending.starts_at)} · ${esc(pending.venue_name)}</p><a class="text-link" href="#${esc(next)}">← К выбранным местам</a><p class="note muted">После входа вы вернётесь к своему выбору.</p></div>` : ''}<section class="auth"><div class="eyebrow">Добро пожаловать в «Антракт»</div><h1>${register ? 'Создать аккаунт' : 'Войти в Антракт'}</h1><p class="muted">${register ? 'Создайте аккаунт, чтобы бронировать места.' : 'Войдите, чтобы продолжить бронирование.'}</p><form id="auth-form" class="stack">${register ? '<label>Ваше имя<input name="name" autocomplete="name" minlength="2" maxlength="80" required></label>' : ''}<label>Email<input type="email" name="email" autocomplete="email" maxlength="254" required></label><label>Пароль<input type="password" name="password" autocomplete="${register ? 'new-password' : 'current-password'}" minlength="8" maxlength="128" required></label><button type="button" class="password-toggle secondary" id="password-toggle" aria-pressed="false">Показать пароль</button><div class="form-error" role="alert" id="auth-error"></div><button>${register ? 'Создать аккаунт' : 'Войти'} →</button></form>${register ? '' : '<p class="note"><a class="inline-link" href="#/forgot">Забыли пароль?</a></p>'}<p class="note">${register ? 'Уже с нами?' : 'Ещё нет аккаунта?'} <a class="inline-link" href="#/${register ? 'login' : 'register'}?next=${encodeURIComponent(next)}">${register ? 'Войти' : 'Зарегистрироваться'}</a></p></section>`;
  document.querySelector('#password-toggle').addEventListener('click', e => {
    const input = document.querySelector('[name="password"]');
    const visible = input.type === 'password';
    input.type = visible ? 'text' : 'password';
    e.target.textContent = visible ? 'Скрыть пароль' : 'Показать пароль';
    e.target.setAttribute('aria-pressed', String(visible));
  });
  document.querySelector('#auth-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.target.querySelector('button:not([type="button"])');
    button.disabled = true;
    document.querySelector('#auth-error').textContent = '';
    try {
      const result = await api('/auth/' + (register ? 'register' : 'login'), {
        method: 'POST',
        body: Object.fromEntries(new FormData(event.target)),
      });
      user = result.user;
      csrf = result.csrf;
      location.hash =
        '#' + (/^\/(show\/\d+|event\/\d+|account|admin(?:\/\w+)?)(?:\?[^#<>]*)?$/.test(next) ? next : '/account');
    } catch (error) {
      document.querySelector('#auth-error').textContent = error.message;
      button.disabled = false;
    }
  });
}
function forgotPage() {
  main.innerHTML = `<section class="auth"><div class="eyebrow">Восстановление доступа</div><h1>Забыли пароль?</h1><p class="muted">Укажите email аккаунта — пришлём ссылку для нового пароля. Ссылка действует 30 минут.</p><form id="forgot-form" class="stack"><label>Email<input type="email" name="email" autocomplete="email" maxlength="254" required></label><div class="form-error" role="alert" id="forgot-error"></div><button>Отправить ссылку →</button></form><div id="forgot-done" class="reference-notice" role="status" hidden>Если аккаунт с таким email существует, мы отправили на него ссылку. В учебной версии почтового сервера нет: письмо выводится в консоль, где запущен <code>npm start</code>.</div><p class="note"><a class="inline-link" href="#/login">← Вернуться ко входу</a></p></section>`;
  document.querySelector('#forgot-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.target.querySelector('button');
    button.disabled = true;
    document.querySelector('#forgot-error').textContent = '';
    try {
      await api('/auth/forgot', { method: 'POST', body: Object.fromEntries(new FormData(event.target)) });
      event.target.hidden = true;
      document.querySelector('#forgot-done').hidden = false;
    } catch (error) {
      document.querySelector('#forgot-error').textContent = error.message;
      button.disabled = false;
    }
  });
}
function resetPage(params) {
  const token = params.get('token') || '';
  // Keep the one-time token out of browser history once the page has it.
  history.replaceState(null, '', '#/reset');
  main.innerHTML = `<section class="auth"><div class="eyebrow">Восстановление доступа</div><h1>Новый пароль</h1><p class="muted">После смены пароля все устройства выйдут из аккаунта.</p><form id="reset-form" class="stack"><label>Новый пароль<input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="128" required></label><label>Повторите пароль<input type="password" name="repeat" autocomplete="new-password" minlength="8" maxlength="128" required></label><div class="form-error" role="alert" id="reset-error"></div><button>Сохранить пароль →</button></form></section>`;
  document.querySelector('#reset-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.target));
    const error = document.querySelector('#reset-error');
    if (form.password !== form.repeat) {
      error.textContent = 'Пароли не совпадают.';
      return;
    }
    const button = event.target.querySelector('button');
    button.disabled = true;
    try {
      await api('/auth/reset', { method: 'POST', body: { token, password: form.password } });
      const me = await api('/auth/me');
      user = me.user;
      csrf = me.csrf;
      location.hash = '#/login';
      toast('Пароль изменён. Войдите с новым паролем.');
    } catch (failure) {
      error.textContent = failure.message;
      button.disabled = false;
    }
  });
}
function drawQrCodes() {
  // window.qrcode comes from /vendor/qrcode.js; without it the ticket still shows its number.
  if (typeof window.qrcode !== 'function') return;
  document.querySelectorAll('[data-qr]').forEach(node => {
    const qr = window.qrcode(0, 'M');
    qr.addData(`${location.origin}/#/admin/bookings?q=${node.dataset.qr}`);
    qr.make();
    node.innerHTML = qr.createSvgTag({
      cellSize: 4,
      margin: 2,
      scalable: true,
      alt: 'QR-код брони ' + node.dataset.qr,
    });
  });
}
const bookingStatus = b =>
  b.status === 'cancelled'
    ? 'Отменено'
    : Date.parse(b.ends_at) < Date.now()
      ? 'Завершено'
      : Date.parse(b.starts_at) <= Date.now()
        ? 'Сеанс идёт'
        : 'Подтверждено';
function ticket(b, admin = false, detail = false) {
  const valid = b.status === 'active' && Date.parse(b.ends_at) > Date.now();
  return `<article class="ticket ${detail && valid ? 'with-qr' : ''}">${detail && valid ? `<div class="ticket-qr" data-qr="${esc(b.code)}" aria-label="QR-код для проверки брони на входе"></div>` : ''}<div><span class="status ${b.status === 'cancelled' ? 'cancelled' : ''}">${bookingStatus(b)}</span><h3>${esc(b.title)}</h3><p>${dateTime(b.starts_at)}<br>${esc(b.venue_name)} · ${esc(b.hall_name)}</p><p class="muted">${b.items.map(i => `Ряд ${i.row_number}, место ${i.seat_number}`).join(' · ')}</p><div class="ticket-number"><span class="ticket-code">${esc(b.code)}</span><button type="button" class="secondary copy-code" data-code="${esc(b.code)}">Скопировать номер</button></div>${admin ? `<p class="note">${esc(b.user_name)} · ${esc(b.email)}</p>` : ''}</div><div class="ticket-side"><small>Мест: ${b.items.length} · сумма брони</small><strong>${money(b.total)}</strong>${b.status === 'active' && (admin || Date.parse(b.starts_at) > Date.now()) ? `<button class="secondary" data-cancel="${b.id}">Отменить бронь</button>` : ''}<p class="note muted">Оформлено ${dateTime(b.created_at)}</p>${!admin && !detail && valid ? `<a class="button secondary" href="#/booking/${b.id}">Электронный билет</a>` : ''}</div></article>`;
}
function bindCancels() {
  document.querySelectorAll('[data-cancel]').forEach(button =>
    button.addEventListener('click', async () => {
      if (!(await confirmAction('Отменить бронирование? Все выбранные места снова станут доступны.'))) return;
      button.disabled = true;
      try {
        await api('/bookings/' + button.dataset.cancel + '/cancel', { method: 'POST' });
        await render();
        toast('Бронирование отменено. Места освобождены.');
      } catch (error) {
        toast(error.message);
        button.disabled = false;
      }
    }),
  );
}
function profileForms() {
  return `<div class="profile-grid"><form id="name-form" class="stack profile-card"><h2>Имя</h2><p class="muted">Так к вам обращаются в письмах и в «Моих бронях». Email изменить нельзя: он служит логином.</p><label>Ваше имя<input name="name" autocomplete="name" minlength="2" maxlength="80" value="${esc(user.name)}" required></label><div class="form-error" role="alert" id="name-error"></div><button>Сохранить имя</button></form><form id="password-form" class="stack profile-card"><h2>Пароль</h2><p class="muted">После смены пароля другие устройства выйдут из аккаунта, это устройство останется.</p><label>Текущий пароль<input type="password" name="current_password" autocomplete="current-password" maxlength="128" required></label><label>Новый пароль<input type="password" name="new_password" autocomplete="new-password" minlength="8" maxlength="128" required></label><div class="form-error" role="alert" id="password-error"></div><button>Сменить пароль</button></form></div>`;
}
function bindProfile() {
  const submit = (selector, errorSelector, action) =>
    document.querySelector(selector).addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.target.querySelector('button');
      const error = document.querySelector(errorSelector);
      button.disabled = true;
      error.textContent = '';
      try {
        await action(Object.fromEntries(new FormData(event.target)), event.target);
      } catch (failure) {
        error.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    });
  submit('#name-form', '#name-error', async body => {
    user = (await api('/account', { method: 'PUT', body })).user;
    navigation();
    document.querySelector('.page-heading p').textContent = user.name + ' · ' + user.email;
    toast('Имя сохранено.');
  });
  submit('#password-form', '#password-error', async (body, form) => {
    await api('/account/password', { method: 'POST', body });
    form.reset();
    toast('Пароль изменён. Другие устройства вышли из аккаунта.');
  });
}
async function accountPage(id, token, params = new URLSearchParams()) {
  if (!user) {
    location.hash = '#/login?next=/account';
    return;
  }
  if (id) {
    const b = await api('/bookings/' + id);
    if (token !== renderId) return;
    main.innerHTML = `${steps(3)}<div class="success-title"><div class="success-mark">${b.status === 'active' ? '✓' : '—'}</div><div class="eyebrow">${bookingStatus(b)}</div><h1 class="admin-title">${b.status === 'active' ? 'Ваши места — за вами.' : 'Бронирование отменено'}</h1><p class="muted">Покажите QR-код или номер брони на входе. Отменить бронь можно до начала сеанса в разделе «Мои брони».</p></div>${ticket(b, false, true)}<div class="actions">${b.status === 'active' ? '<button type="button" class="secondary" id="print-ticket">Распечатать билет</button>' : ''}<a class="button" href="#/account">Мои бронирования</a><a class="button secondary" href="#/afisha">Вернуться к афише</a></div>`;
  } else {
    const rows = await api('/bookings');
    if (token !== renderId) return;
    const groups = {
      upcoming: rows.filter(b => b.status === 'active' && Date.parse(b.ends_at) > Date.now()),
      past: rows.filter(b => b.status === 'active' && Date.parse(b.ends_at) <= Date.now()),
      cancelled: rows.filter(b => b.status === 'cancelled'),
    };
    const tab =
      Object.hasOwn(groups, params.get('tab')) || params.get('tab') === 'profile' ? params.get('tab') : 'upcoming';
    main.innerHTML = `${pageHead('Мои брони', user.name + ' · ' + user.email)}<nav class="tabs account-tabs" aria-label="Статус бронирований">${[
      ['upcoming', 'Предстоящие'],
      ['past', 'Прошедшие'],
      ['cancelled', 'Отменённые'],
      ['profile', 'Профиль'],
    ]
      .map(
        ([k, v]) =>
          `<a href="#/account?tab=${k}" class="${tab === k ? 'active' : ''}" ${tab === k ? 'aria-current="page"' : ''}>${v}${groups[k] ? ` <span>${groups[k].length}</span>` : ''}</a>`,
      )
      .join('')}</nav>${
      tab === 'profile'
        ? profileForms()
        : `${groups[tab].length ? groups[tab].map(b => ticket(b)).join('') : empty(tab === 'upcoming' ? 'Пока нет предстоящих событий. Выберите что-нибудь в афише.' : 'В этом разделе пока нет бронирований.')}<a class="button secondary" href="#/afisha">Найти событие →</a>`
    }`;
    if (tab === 'profile') bindProfile();
  }
  drawQrCodes();
  document.querySelector('#print-ticket')?.addEventListener('click', () => window.print());
  document.querySelectorAll('[data-code]').forEach(button =>
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.code);
        toast('Номер брони скопирован.');
      } catch {
        toast('Не удалось скопировать. Номер можно выделить вручную.');
      }
    }),
  );
  bindCancels();
}
const adminNames = {
  stats: 'Обзор',
  venues: 'Заведения',
  halls: 'Залы',
  events: 'Мероприятия',
  shows: 'Сеансы',
  bookings: 'Бронирования',
};
let adminCache = {};
const PAGE_SIZE = 20;
function pageSlice(rows, page) {
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(Math.max(1, Number(page) || 1), pages);
  return { rows: rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE), page: current, pages, total: rows.length };
}
// Pages as links (state in the URL) or, without linkFor, as buttons handled by the caller.
function pager({ page, pages, total }, linkFor) {
  if (pages < 2) return '';
  const item = (p, label, disabled = false) =>
    disabled
      ? `<span class="pager-item" aria-disabled="true">${label}</span>`
      : linkFor
        ? `<a class="pager-item ${p === page ? 'active' : ''}" href="${linkFor(p)}" ${p === page ? 'aria-current="page"' : ''}>${label}</a>`
        : `<button type="button" class="secondary pager-item ${p === page ? 'active' : ''}" data-page="${p}" ${p === page ? 'aria-current="page"' : ''}>${label}</button>`;
  const numbers = Array.from({ length: pages }, (_, i) => i + 1).filter(
    p => p === 1 || p === pages || Math.abs(p - page) <= 1,
  );
  let previous = 0,
    markup = '';
  for (const p of numbers) {
    if (p - previous > 1) markup += '<span class="pager-gap">…</span>';
    markup += item(p, p);
    previous = p;
  }
  return `<nav class="pager" aria-label="Страницы"><span class="muted">${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, total)} из ${total}</span>${item(page - 1, '←', page === 1)}${markup}${item(page + 1, '→', page === pages)}</nav>`;
}
function statsTable(shows, params) {
  // Past sessions are history: by default the table shows what is still ahead.
  const scope = params.get('scope') === 'all' ? 'all' : 'upcoming';
  const upcoming = shows.filter(s => Date.parse(s.ends_at) > Date.now());
  const list = scope === 'all' ? [...shows].reverse() : upcoming;
  const slice = pageSlice(list, params.get('page'));
  const link = (p, nextScope = scope) => `#/admin/stats?${new URLSearchParams({ scope: nextScope, page: p })}`;
  return `<nav class="tabs compact-tabs" aria-label="Какие сеансы показать"><a href="${link(1, 'upcoming')}" class="${scope === 'upcoming' ? 'active' : ''}">Предстоящие <span>${upcoming.length}</span></a><a href="${link(1, 'all')}" class="${scope === 'all' ? 'active' : ''}">Все, сначала новые <span>${shows.length}</span></a></nav>${
    slice.rows.length
      ? `<div class="table-wrap"><table><thead><tr><th>Событие</th><th>Время</th><th>Зал</th><th>Места</th><th>Заполненность</th><th>Статус</th></tr></thead><tbody>${slice.rows.map(s => `<tr><td>${esc(s.title)}</td><td>${dateTime(s.starts_at)}</td><td>${esc(s.venue_name)} / ${esc(s.hall_name)}</td><td>${s.occupied} / ${s.capacity}</td><td>${Math.round((s.occupied / s.capacity) * 100)}%</td><td>${s.status === 'cancelled' ? 'Отменён' : Date.parse(s.ends_at) < Date.now() ? 'Завершён' : 'Активен'}</td></tr>`).join('')}</tbody></table></div>${pager(slice, p => link(p))}`
      : empty('Предстоящих сеансов нет.')
  }`;
}
async function adminPage(section = 'stats', params, token) {
  if (user?.role !== 'admin') {
    main.innerHTML = empty('Доступ к панели есть только у администратора.');
    return;
  }
  if (!adminNames[section]) section = 'stats';
  const apiParams = new URLSearchParams(params);
  apiParams.delete('page');
  const data = await api('/admin/' + section + (section === 'bookings' ? '?' + apiParams.toString() : ''));
  if (token !== renderId) return;
  main.innerHTML = `<div class="eyebrow">Рабочее пространство</div><h1 class="admin-title">Управление афишей</h1><p class="muted">Сначала добавьте площадку и зал, затем мероприятие и его сеансы.</p><nav class="tabs" aria-label="Разделы управления">${Object.entries(
    adminNames,
  )
    .map(([k, v]) => `<a href="#/admin/${k}" class="${section === k ? 'active' : ''}">${v}</a>`)
    .join(
      '',
    )}</nav><section id="admin-content" aria-label="${adminNames[section]}"><h2>${adminNames[section]}</h2></section>`;
  const content = document.querySelector('#admin-content');
  if (section === 'stats') {
    content.innerHTML = `<div class="admin-shortcuts"><a class="button" href="#/admin/shows?new=1">+ Создать сеанс</a><a class="button secondary" href="#/admin/events?new=1">+ Мероприятие</a><a class="button secondary" href="#/admin/bookings">Найти бронирование</a></div><div class="stats"><div class="stat">Активных бронирований<strong>${data.active_bookings}</strong></div><div class="stat">Забронировано мест<strong>${data.booked_seats}</strong></div><div class="stat">Сеансов в расписании<strong>${data.shows.filter(s => s.status === 'active' && Date.parse(s.ends_at) > Date.now()).length}</strong></div></div><h2>Заполненность сеансов</h2><p class="muted">Время по Душанбе. Для изменения расписания откройте раздел «Сеансы».</p>${statsTable(data.shows, params)}`;
    return;
  }
  if (section === 'bookings') {
    const [shows, events] = await Promise.all([api('/admin/shows'), api('/admin/events')]);
    if (token !== renderId) return;
    content.innerHTML = `<form class="filters" id="booking-filter"><label>Поиск<input name="q" placeholder="Номер, имя, email, событие" value="${esc(params.get('q') || '')}"></label><label>Статус<select name="status">${[
      ['', 'Все'],
      ['active', 'Активные'],
      ['cancelled', 'Отменённые'],
      ['past', 'Прошедшие'],
    ]
      .map(([k, v]) => `<option value="${k}" ${params.get('status') === k ? 'selected' : ''}>${v}</option>`)
      .join(
        '',
      )}</select></label><label>Сеанс<select name="show"><option value="">Все сеансы</option>${shows.map(s => `<option value="${s.id}" ${params.get('show') === String(s.id) ? 'selected' : ''}>${esc(events.find(e => e.id === s.event_id)?.title || 'Событие')} · ${dateTime(s.starts_at)}</option>`).join('')}</select></label><button>Найти</button></form>${(() => {
      const slice = pageSlice(data, params.get('page'));
      const link = p => {
        const next = new URLSearchParams(params);
        next.set('page', p);
        return '#/admin/bookings?' + next;
      };
      return slice.rows.length
        ? slice.rows.map(b => ticket(b, true)).join('') + pager(slice, link)
        : empty('Бронирований с такими параметрами нет.');
    })()}`;
    document.querySelector('#booking-filter').addEventListener('submit', e => {
      e.preventDefault();
      location.hash = '#/admin/bookings?' + new URLSearchParams(new FormData(e.target));
    });
    bindCancels();
    return;
  }
  const [vs, hs, es] = await Promise.all([api('/admin/venues'), api('/admin/halls'), api('/admin/events')]);
  if (token !== renderId) return;
  adminCache = { venues: vs, halls: hs, events: es };
  const lookup = (key, id) => adminCache[key].find(x => x.id === id);
  const hints = {
    venues: 'Площадки содержат залы. Связанные записи удалить нельзя.',
    halls: 'Количество рядов и мест создаёт схему автоматически. После добавления сеансов схема блокируется.',
    events: 'Мероприятие описывает событие. Даты, залы и цены задаются отдельно в сеансах.',
    shows: 'Сеанс связывает мероприятие с залом, временем и ценой. Отмена сохраняет историю бронирований.',
  };
  const label = row =>
    section === 'shows'
      ? `${lookup('events', row.event_id)?.title || ''} · ${lookup('halls', row.hall_id)?.name || ''}`
      : row.name || row.title;
  content.innerHTML = `<h2>${adminNames[section]}</h2><p class="muted">${hints[section]}</p><div class="toolbar"><input type="search" id="admin-search" placeholder="Поиск по записям" aria-label="Поиск по записям"><button id="add-record">+ Добавить</button></div><div id="admin-table"></div>`;
  function table(q = '', page = 1) {
    const found = data.filter(r => `${label(r)} ${Object.values(r).join(' ')}`.toLowerCase().includes(q.toLowerCase()));
    const slice = pageSlice(found, page);
    const rows = slice.rows;
    document.querySelector('#admin-table').innerHTML = rows.length
      ? `<div class="table-wrap"><table><thead><tr><th>ID</th><th>Название / событие</th><th>Детали</th><th>Действия</th></tr></thead><tbody>${rows.map(r => `<tr><td>${r.id}</td><td>${esc(label(r))}</td><td>${section === 'venues' ? esc(r.city) + ' · ' + typeNames[r.type] : section === 'halls' ? `${esc(lookup('venues', r.venue_id)?.name)} · ${r.rows_count} × ${r.seats_per_row}` : section === 'events' ? `${typeNames[r.type]} · ${r.duration} мин · ${esc(r.age)}` : `${dateTime(r.starts_at)} — ${dateTime(r.ends_at)}<br>${money(r.price)} · ${r.status === 'active' ? 'Активен' : 'Отменён'}`}</td><td><button class="secondary" data-edit="${r.id}">Изменить</button>${section === 'shows' && r.status === 'active' ? `<button class="secondary" data-cancel-show="${r.id}">Отменить сеанс</button>` : ''}<button class="secondary" data-delete="${r.id}">Удалить</button></td></tr>`).join('')}</tbody></table></div>${pager(slice)}`
      : empty(q ? 'Ничего не найдено.' : 'Записей пока нет.');
    document.querySelectorAll('#admin-table [data-page]').forEach(b =>
      b.addEventListener('click', () => {
        table(document.querySelector('#admin-search').value, Number(b.dataset.page));
        document.querySelector('#admin-content').scrollIntoView({ block: 'start' });
      }),
    );
    document.querySelectorAll('[data-edit]').forEach(b =>
      b.addEventListener('click', () =>
        editEntity(
          section,
          data.find(r => r.id === Number(b.dataset.edit)),
        ),
      ),
    );
    document.querySelectorAll('[data-delete]').forEach(b =>
      b.addEventListener('click', async () => {
        if (
          !(await confirmAction('Удалить запись безвозвратно? Если есть связанные данные, система запретит удаление.'))
        )
          return;
        try {
          await api(`/admin/${section}/${b.dataset.delete}`, { method: 'DELETE' });
          await refreshVenues();
          await render();
          toast('Запись удалена.');
        } catch (e) {
          toast(e.message);
        }
      }),
    );
    document.querySelectorAll('[data-cancel-show]').forEach(b =>
      b.addEventListener('click', async () => {
        if (!(await confirmAction('Отменить сеанс и все его активные бронирования? История останется в системе.')))
          return;
        try {
          await api(`/admin/shows/${b.dataset.cancelShow}/cancel`, { method: 'POST' });
          await render();
          toast('Сеанс и его бронирования отменены.');
        } catch (e) {
          toast(e.message);
        }
      }),
    );
  }
  table();
  document.querySelector('#admin-search').addEventListener('input', e => table(e.target.value));
  document.querySelector('#add-record').addEventListener('click', () => editEntity(section));
  if (params.get('new') === '1') {
    history.replaceState(null, '', '#/admin/' + section);
    editEntity(section);
  }
}
function editEntity(entity, row = {}) {
  const dialog = document.querySelector('#editor');
  const input = (name, label, type = 'text', value = row[name] ?? '', extra = '') =>
    `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${extra} required></label>`;
  const select = (name, label, options, value = row[name]) =>
    `<label>${label}<select name="${name}" required>${options.map(([k, v]) => `<option value="${esc(k)}" ${String(k) === String(value) ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>`;
  const description = `<label class="wide">Описание<textarea name="description" maxlength="5000" required>${esc(row.description || '')}</textarea></label>`;
  let fields = '';
  if (entity === 'venues')
    fields =
      input('name', 'Название', 'text', row.name || '', 'maxlength="200"') +
      select('type', 'Тип', Object.entries(typeNames)) +
      input('city', 'Город') +
      input('address', 'Адрес', 'text', row.address || '', 'maxlength="400"') +
      description;
  if (entity === 'halls')
    fields =
      input('name', 'Название') +
      select(
        'venue_id',
        'Заведение',
        adminCache.venues.map(v => [v.id, v.name]),
      ) +
      input('rows_count', 'Количество рядов', 'number', row.rows_count || 6, 'min="1" max="20"') +
      input('seats_per_row', 'Мест в ряду', 'number', row.seats_per_row || 8, 'min="1" max="30"') +
      '<p class="note wide">После появления сеансов схема и принадлежность зала заблокированы.</p>';
  if (entity === 'events')
    fields =
      input('title', 'Название') +
      select('type', 'Тип', Object.entries(typeNames)) +
      input('duration', 'Длительность, минут', 'number', row.duration || 90, 'min="1" max="600"') +
      select(
        'age',
        'Возраст',
        ['0+', '6+', '12+', '16+', '18+'].map(v => [v, v]),
      ) +
      select('poster', 'Цвет обложки', [
        ['orbit', 'Сиреневая'],
        ['hamlet', 'Розовая'],
        ['jazz', 'Песочная'],
        ['city', 'Голубая'],
        ['garden', 'Зелёная'],
        ['piano', 'Серая'],
      ]) +
      description;
  if (entity === 'shows')
    fields =
      select(
        'event_id',
        'Мероприятие',
        adminCache.events.map(e => [e.id, e.title]),
      ) +
      select(
        'hall_id',
        'Зал',
        adminCache.halls.map(h => [h.id, `${adminCache.venues.find(v => v.id === h.venue_id)?.name} / ${h.name}`]),
      ) +
      input('starts_at', 'Начало (Душанбе)', 'datetime-local', row.starts_at ? localInput(row.starts_at) : '') +
      input('ends_at', 'Конец (Душанбе)', 'datetime-local', row.ends_at ? localInput(row.ends_at) : '') +
      input(
        'price',
        'Стоимость, сомони',
        'number',
        row.price !== undefined ? row.price / 100 : 50,
        'min="0" max="1000000" step="0.01"',
      ) +
      '<p class="note wide">Время вводится в Asia/Dushanbe (UTC+5). При наличии броней можно изменить только цену будущих бронирований.</p>';
  dialog.innerHTML = `<div class="dialog-head"><h2>${row.id ? 'Изменить' : 'Добавить'} · ${adminNames[entity]}</h2><button class="secondary" id="close-editor" aria-label="Закрыть">×</button></div><form id="edit-form"><div class="form-grid">${fields}</div><p class="form-error" id="edit-error" role="alert"></p><button type="submit">Сохранить</button></form>`;
  document.querySelector('#close-editor').addEventListener('click', () => dialog.close());
  dialog.showModal();
  document.querySelector('#edit-form').addEventListener('submit', async e => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    const button = e.target.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      for (const key of ['venue_id', 'rows_count', 'seats_per_row', 'duration', 'event_id', 'hall_id'])
        if (key in body) body[key] = Number(body[key]);
      if (entity === 'shows') {
        body.price = Math.round(Number(body.price) * 100);
        body.starts_at = utcInput(body.starts_at);
        body.ends_at = utcInput(body.ends_at);
      }
      await api('/admin/' + entity + (row.id ? '/' + row.id : ''), { method: row.id ? 'PUT' : 'POST', body });
      dialog.close();
      await refreshVenues();
      await render();
      toast('Изменения сохранены.');
    } catch (error) {
      document.querySelector('#edit-error').textContent = error.message;
      button.disabled = false;
    }
  });
}
async function refreshVenues() {
  venues = await api('/venues');
}
let renderedPath = null;
async function render() {
  const token = ++renderId;
  let hash = (location.hash || '#/').slice(1);
  if (hash.startsWith('/?')) {
    hash = '/afisha' + hash.slice(1);
    history.replaceState(null, '', '#' + hash);
  }
  const [path, query = ''] = hash.split('?');
  const parts = path.split('/').filter(Boolean);
  const params = new URLSearchParams(query);
  if (['/afisha', '/venues'].includes(path) && !params.has('city') && selectedCity) {
    params.set('city', selectedCity);
    history.replaceState(null, '', '#' + path + '?' + params);
  }
  const partialHome = path === '/afisha' && renderedPath === '/afisha' && Boolean(main.querySelector('#results'));
  const partialSchedule =
    path === renderedPath && /^\/(event|venue)\/\d+$/.test(path) && Boolean(main.querySelector('#schedule-results'));
  const partial = partialHome || partialSchedule;
  if (!partial) {
    navigation();
    main.dataset.page = parts[0] || 'home';
    main.classList.remove('has-booking-bar', 'filters-open');
  }
  main.setAttribute('aria-busy', 'true');
  if (!partial) main.innerHTML = '<div class="loading" role="status">Готовим ваш следующий вечер…</div>';
  try {
    if (!parts.length) await landing(token);
    else if (parts[0] === 'afisha') await browse(params, token, partialHome);
    else if (parts[0] === 'event') await eventPage(parts[1], token, partialSchedule);
    else if (parts[0] === 'venues' || parts[0] === 'venue') await venuePage(parts[1], token, params, partialSchedule);
    else if (parts[0] === 'show') await showPage(parts[1], token);
    else if (parts[0] === 'login' || parts[0] === 'register') await authPage(parts[0] === 'register', params);
    else if (parts[0] === 'forgot') forgotPage();
    else if (parts[0] === 'reset') resetPage(params);
    else if (parts[0] === 'account' || parts[0] === 'booking') await accountPage(parts[1], token, params);
    else if (parts[0] === 'admin') await adminPage(parts[1] || 'stats', params, token);
    else main.innerHTML = empty('Страница не найдена. Вернитесь к афише.');
    if (token === renderId) renderedPath = path;
  } catch (error) {
    if (token === renderId && partial) toast(error.message);
    else if (token === renderId)
      main.innerHTML = `<div class="error-box" role="alert">${esc(error.message)}</div><a class="button secondary" href="#/afisha">К афише</a>`;
  } finally {
    if (token === renderId) main.removeAttribute('aria-busy');
  }
}
document.querySelector('.skip').addEventListener('click', event => {
  event.preventDefault();
  main.focus();
  main.scrollIntoView();
});
window.addEventListener('hashchange', () => {
  const path = (location.hash || '#/').slice(1).split('?')[0];
  if (path !== renderedPath) window.scrollTo(0, 0);
  render();
});
(async () => {
  try {
    const me = await api('/auth/me');
    csrf = me.csrf;
    user = me.user;
    await refreshVenues();
    await render();
  } catch (error) {
    main.innerHTML = `<div class="error-box">${esc(error.message)} Перезагрузите страницу, чтобы повторить.</div>`;
  } finally {
    const loader = document.querySelector('#app-loader');
    loader?.classList.add('is-loaded');
    loader?.setAttribute('aria-hidden', 'true');
    bindCityDialog();
    if (!selectedCity) showCityDialog();
  }
})();

// Keep native selects as form values; render consistent, keyboard-accessible menus.
let openSelect = null;
function closeSelect(restoreFocus = false) {
  if (!openSelect) return;
  const { button, menu } = openSelect;
  menu.hidden = true;
  button.setAttribute('aria-expanded', 'false');
  if (restoreFocus && button.isConnected) button.focus();
  openSelect = null;
}
function enhanceSelects() {
  document.querySelectorAll('select:not([data-custom-select])').forEach((select, index) => {
    select.dataset.customSelect = 'true';
    const label = select.closest('label');
    const name = label?.childNodes[0]?.textContent?.trim() || select.getAttribute('aria-label') || 'Выберите значение';
    const wrapper = document.createElement('div');
    wrapper.className = 'select-control';
    select.before(wrapper);
    wrapper.append(select);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'select-trigger';
    button.setAttribute('role', 'combobox');
    button.setAttribute('aria-label', name);
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    const menu = document.createElement('div');
    menu.className = 'select-menu';
    menu.hidden = true;
    menu.id = 'select-menu-' + uid();
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', name);
    button.setAttribute('aria-controls', menu.id);
    wrapper.append(button, menu);
    const options = [];
    function sync() {
      button.textContent = select.selectedOptions[0]?.textContent || 'Выберите значение';
      button.disabled = select.disabled;
      options.forEach((option, i) => {
        const chosen = i === select.selectedIndex;
        option.setAttribute('aria-selected', String(chosen));
        option.classList.toggle('is-selected', chosen);
      });
    }
    function focusOption(i) {
      const enabled = options.filter(o => !o.disabled);
      const option = options[i];
      (option && !option.disabled ? option : enabled[0])?.focus();
    }
    function show() {
      closeSelect();
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      openSelect = { button, menu };
      const bounds = menu.getBoundingClientRect();
      menu.classList.toggle(
        'opens-up',
        bounds.bottom > window.innerHeight && button.getBoundingClientRect().top > bounds.height + 12,
      );
      focusOption(select.selectedIndex);
    }
    [...select.options].forEach((nativeOption, i) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'select-option';
      option.setAttribute('role', 'option');
      option.tabIndex = -1;
      option.textContent = nativeOption.textContent;
      option.disabled = nativeOption.disabled;
      option.addEventListener('click', () => {
        select.value = nativeOption.value;
        sync();
        closeSelect(true);
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      options.push(option);
      menu.append(option);
    });
    button.addEventListener('click', () => {
      if (openSelect?.button === button) closeSelect();
      else show();
    });
    button.addEventListener('keydown', event => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
        event.preventDefault();
        show();
      }
    });
    let search = '',
      searchTimer;
    menu.addEventListener('keydown', event => {
      const current = options.indexOf(document.activeElement);
      let next = current;
      if (event.key === 'ArrowDown') next = (current + 1) % options.length;
      else if (event.key === 'ArrowUp') next = (current - 1 + options.length) % options.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = options.length - 1;
      else if (event.key === 'Escape') {
        event.preventDefault();
        closeSelect(true);
        return;
      } else if (event.key === 'Tab') {
        closeSelect(true);
        return;
      } else if (event.key.length === 1 && event.key !== ' ') {
        search += event.key.toLocaleLowerCase('ru');
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          search = '';
        }, 600);
        const found = options.findIndex(o => o.textContent.toLocaleLowerCase('ru').startsWith(search));
        if (found >= 0) focusOption(found);
        event.preventDefault();
        return;
      } else return;
      event.preventDefault();
      focusOption(next);
    });
    select.addEventListener('change', sync);
    sync();
  });
}
document.addEventListener('click', event => {
  if (openSelect && !event.target.closest('.select-control')) closeSelect();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeSelect(true);
});
window.addEventListener('hashchange', () => closeSelect());
// Batch DOM mutations: enhance new selects once per animation frame instead of on every change.
let enhancePending = false;
new MutationObserver(() => {
  if (enhancePending) return;
  enhancePending = true;
  requestAnimationFrame(() => {
    enhancePending = false;
    enhanceSelects();
  });
}).observe(document.body, { childList: true, subtree: true });
enhanceSelects();
