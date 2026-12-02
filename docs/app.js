import * as L from './logic.js';
import { REGIONS, loadRegion, regionById } from './sources.js';

const REFRESH_MS = 5 * 60_000; // як часто перевіряти графік, поки застосунок відкритий
const RETRY_MS = 2 * 60_000;   // коли пробувати ще раз, якщо головне джерело не відповіло
const KEEP_MS = 30 * 60_000;   // скільки довіряти графіку з головного джерела, перш ніж перейти на запасне
const TICK_MS = 15_000;        // як часто оновлювати відлік і перевіряти сповіщення
const LEAD_OPTIONS = [15, 30, 60, 0];
const ROWS_SHORT = 18;         // у Києві 60 черг: спершу показуємо частину

// ------------------------------------------------------------ збереження в браузері
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(`svitlo.${key}`);
      return raw == null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`svitlo.${key}`, JSON.stringify(value)); } catch { /* приватний режим тощо */ }
  },
};

// Місце — це область і черга разом, напр. 'lviv:3.1'
const parsePlace = (id) => {
  const [regionId, q] = String(id).split(':');
  return { id, region: regionById(regionId), q };
};
const isPlace = (id) => { const p = parsePlace(id); return Boolean(p.region && /^\d{1,2}(\.\d)?$/.test(p.q ?? '')); };

const state = {
  places: store.get('places', []).filter(isPlace),
  active: store.get('active', null),
  picked: null,        // область, обрана у списку
  editing: false,
  data: store.get('data', {}),
  check: {},           // область -> running | ok | failed
  loading: new Set(),
  nextLoad: 0,
  tab: 'today',
  allRows: false,
  leadMin: store.get('leadMin', 30),
  notifyOn: store.get('notifyOn', false),
  notifyChanges: store.get('notifyChanges', true),
  installPrompt: null,
};

// Посилання виду ?r=lviv&q=3.1 або ?r=lviv&q=3.1,3.2 одразу обирає черги
const params = new URLSearchParams(location.search);
const fromUrl = (params.get('q') ?? '').split(',').map((q) => `${params.get('r')}:${q}`).filter(isPlace);
if (fromUrl.length) {
  state.places = [...new Set([...state.places, ...fromUrl])];
  state.active = fromUrl[0];
  savePlaces();
  history.replaceState(null, '', location.pathname);
}

function savePlaces() {
  if (!state.places.includes(state.active)) state.active = state.places[0] ?? null;
  store.set('places', state.places);
  store.set('active', state.active);
}

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () => navigator.standalone === true
  || ['standalone', 'minimal-ui', 'fullscreen'].some((mode) => matchMedia(`(display-mode: ${mode})`).matches);
const notifSupported = 'Notification' in window;
const canNotify = () => notifSupported && Notification.permission === 'granted';

const places = () => state.places.map(parsePlace);
const usedRegions = () => [...new Set(places().map((p) => p.region))];
const picking = () => state.editing || !state.places.length;
/** Область, яку показують картки: та, яку зараз обирають, або область активного місця. */
const shownRegion = () => (picking() && state.picked ? regionById(state.picked) : state.active ? parsePlace(state.active).region : null);
/** «Черга 3.1», а коли обрано місця в різних областях — «Львівська, черга 3.1» */
const placeName = (p) => (usedRegions().length > 1 ? `${p.region.name}, ${p.region.word.toLowerCase()} ${p.q}` : `${p.region.word} ${p.q}`);
const hasDay = (day) => Boolean(day && (Object.keys(day.queues).length || day.emergency?.length));

// Перемальовує блок лише тоді, коли він змінився, щоб не збивати фокус і читання з екрана
const painted = new Map();
function put(sel, html) {
  if (painted.get(sel) === html) return;
  painted.set(sel, html);
  $(sel).innerHTML = html;
}

function dayWord(isoDate, nowMs = Date.now()) {
  const today = L.kyivDate(nowMs);
  if (isoDate === today) return 'сьогодні';
  if (isoDate === L.addDays(today, 1)) return 'завтра';
  return L.fmtDay(isoDate, { capital: false });
}

// ------------------------------------------------------------ шкали доби
const KIND = { lit: 'світло є', out: 'без світла', maybe: 'можливе відключення' };

/** Ділить добу на відрізки [початок, кінець, lit | out | maybe]. */
function segments(intervals) {
  const result = [];
  let pos = 0;
  for (const [s, e, maybe] of intervals) {
    if (s > pos) result.push([pos, s, 'lit']);
    result.push([s, e, maybe ? 'maybe' : 'out']);
    pos = e;
  }
  if (pos < 1440) result.push([pos, 1440, 'lit']);
  return result;
}

const listText = (intervals) => intervals.map((i) => L.fmtInterval(i) + (i[2] ? ' (можливо)' : '')).join(', ');
const barLabel = (intervals) => (intervals.length ? `Без світла: ${listText(intervals)}` : 'Відключень немає');

function bar(intervals, nowMin, slim = false) {
  const parts = segments(intervals).map(([s, e, kind]) =>
    `<i class="${kind}" style="left:calc(${(s / 14.4).toFixed(3)}% + 1px);width:calc(${((e - s) / 14.4).toFixed(3)}% - 2px)" title="${L.fmtInterval([s, e])} ${KIND[kind]}"></i>`).join('');
  const now = nowMin == null ? '' : `<span class="now" style="left:${(nowMin / 14.4).toFixed(3)}%"></span>`;
  return `<div class="bar${slim ? ' slim' : ''}" role="img" aria-label="${esc(barLabel(intervals))}">${parts}${now}</div>`;
}

const TICKS = `<div class="ticks" aria-hidden="true">${[0, 6, 12, 18, 24].map((h) => `<span style="left:${h / 0.24}%">${h}</span>`).join('')}</div>`;
const legend = (lists) => `<div class="legend">${['lit', 'out', ...(lists.flat().some((i) => i[2]) ? ['maybe'] : [])]
  .map((kind) => `<span><i class="${kind}"></i>${KIND[kind]}</span>`).join('')}</div>`;

/** Циферблат на 24 години: північ угорі, полудень унизу. */
function dial(intervals, nowMin) {
  const C = 180, R = 140;
  const point = (min, r) => {
    const a = (min / 1440) * 2 * Math.PI - Math.PI / 2;
    return [C + r * Math.cos(a), C + r * Math.sin(a)].map((v) => v.toFixed(2));
  };
  const parts = segments(intervals);
  const ring = parts.length === 1
    ? `<circle class="full ${parts[0][2]}" cx="${C}" cy="${C}" r="${R}"/>`
    : parts.map(([s, e, kind]) => {
      const a = s + 2, b = e - 2; // проміжок між відрізками
      return `<path class="${kind}" d="M${point(a, R)} A${R} ${R} 0 ${b - a > 720 ? 1 : 0} 1 ${point(b, R)}"/>`;
    }).join('');
  const labels = [0, 6, 12, 18].map((h) => {
    const [x, y] = point(h * 60, 168);
    return `<text x="${x}" y="${y}">${h}</text>`;
  }).join('');
  const [mx, my] = point(nowMin, R);
  return `<svg viewBox="0 0 360 360" role="img" aria-label="${esc(barLabel(intervals))}">${ring}${labels}<circle class="marker" cx="${mx}" cy="${my}" r="13"/></svg>`;
}

// ------------------------------------------------------------ верх екрана
/** Слова для циферблата: {title, lead, target, sub}. Читаються зверху вниз одним реченням. */
function words(st, nowMs) {
  if (st.kind === 'on') {
    if (!st.next) return { title: 'Світло є', sub: 'більше відключень у графіку немає' };
    return { title: 'Світло є', lead: `${st.next.maybe ? 'можуть вимкнути' : 'вимкнуть'} через`, target: st.next.start, sub: L.when(st.next.start, nowMs) };
  }
  if (st.kind === 'off') {
    return { title: 'Світла немає', lead: 'увімкнуть через', target: st.until, sub: L.when(st.until, nowMs) + (st.then ? ' або пізніше' : '') };
  }
  return st.then
    ? { title: 'Світла може не бути', lead: 'точно вимкнуть через', target: st.until, sub: L.when(st.until, nowMs) }
    : { title: 'Світла може не бути', lead: 'ще', target: st.until, sub: `до ${L.clock(st.until, nowMs)}` };
}

function renderMine() {
  const list = places();
  const active = list.find((p) => p.id === state.active);
  if (!active) return put('#mine', '');
  const edit = `<button type="button" class="stage-btn edit" data-action="edit" aria-expanded="${state.editing}">Змінити</button>`;
  const many = usedRegions().length > 1;
  put('#mine', `${many ? '' : `<p class="place">${esc(active.region.title)}</p>`}<div class="place-row">${list.length === 1
    ? `<strong>${active.region.word} ${active.q}</strong>`
    : list.map((p) => `<button type="button" class="stage-btn" data-active="${p.id}" aria-pressed="${p === active}" aria-label="${esc(placeName(p))}">${many ? `${esc(p.region.name)} ` : ''}${p.q}</button>`).join('')}${edit}</div>`);
}

function renderStage(nowMs) {
  renderMine();
  let mode = 'none', html, spoken = '';
  if (!state.active) {
    html = message('Коли вимкнуть світло?', 'Оберіть область і свою чергу, і тут буде відлік до наступного відключення.');
  } else {
    const { id, region, q } = parsePlace(state.active);
    const data = state.data[region.id];
    const st = L.statusAt(data, q, nowMs);
    if (st.kind === 'unknown' && state.loading.has(region.id)) {
      html = message('Завантажую графік…', '');
    } else if (st.kind === 'unknown' && state.check[region.id] === 'failed') {
      html = message('Графік не завантажився', 'Перевірте інтернет і натисніть кнопку оновлення вгорі.');
    } else if (st.kind === 'unknown') {
      html = message('Графіка на сьогодні немає', 'Його ще не опублікували, або відключень не планують.');
    } else if (st.kind === 'gone') {
      html = message(`Черги ${q} немає в сьогоднішньому графіку`, 'Для неї не планують відключень, або номери черг змінилися. Перевірте свою чергу за адресою.');
    } else if (st.kind === 'emergency') {
      mode = 'emergency';
      html = message('Екстрені відключення', 'Графік зараз не діє. Коли увімкнуть чи вимкнуть світло, наперед невідомо.');
      spoken = `${placeName(parsePlace(id))}. Екстрені відключення, графік не діє.`;
    } else {
      mode = st.kind;
      const { title, lead, target, sub } = words(st, nowMs);
      const count = target
        ? `<div class="dial-sub">${lead}</div><div class="dial-count">${L.leftParts(target, nowMs).map(([n, unit]) => `<b>${n}</b><span>${unit}</span>`).join('')}</div>` : '';
      const intervals = L.getDay(data, L.kyivDate(nowMs)).queues[q];
      html = `<div class="dial">${dial(intervals, L.kyivMinutes(nowMs))}<div class="dial-text">
        <div class="dial-state">${title}</div>${count}<div class="dial-sub">${sub}</div></div></div>`;
      spoken = `${placeName(parsePlace(id))}. ${title}${target ? `, ${lead.replace(/ ?через$/, '')}` : ''} ${sub}.`;
    }
  }
  put('#dial', html);
  put('#live', esc(spoken));
  const stage = $('#stage');
  if (stage.dataset.state !== mode) stage.dataset.state = mode;
  $('meta[name="theme-color"]').content = getComputedStyle(stage).getPropertyValue('--stage-edge').trim();
}

const message = (title, text) => `<div class="stage-message"><h1>${esc(title)}</h1><p>${esc(text)}</p></div>`;

function renderFresh(nowMs) {
  const region = shownRegion();
  const data = region && state.data[region.id];
  const saved = data && `${dayWord(L.kyivDate(data.asOf), nowMs)} ${L.atTime(L.kyivHM(data.asOf))}`;
  const check = region && state.check[region.id];
  let text = '';
  if (data && check === 'failed') text = `${navigator.onLine ? 'Не вдалося оновити.' : 'Немає інтернету.'} Графік збережено ${saved}`;
  else if (data && check === 'running') text = 'Перевіряю графік…';
  else if (data && check === 'ok') text = `Графік перевірено ${saved}`;
  put('#fresh', esc(text));
}

function renderNotice() {
  const region = shownRegion();
  const data = region && state.data[region.id];
  const blocks = [];
  if (data?.backup && region.sources[0].id === 'yasno') {
    blocks.push(['Графік може не діяти', 'YASNO не відповідає, тому невідомо, чи діють зараз екстрені відключення. Графік узято із запасного джерела.']);
  }
  if (data?.notice) blocks.push([`Повідомляє ${region.operator}`, data.notice]);
  $('#notice').hidden = !blocks.length;
  $('#notice').classList.toggle('alarm', blocks.some(([, text]) => /екстрен|аварійн/i.test(text)));
  put('#notice', blocks.map(([title, text]) => `<h2>${esc(title)}</h2><p>${esc(text)}</p>`).join(''));
}

// ------------------------------------------------------------ вибір області й черги
function renderPicker() {
  const card = $('#picker');
  card.hidden = !picking();
  $('#pick-done').hidden = !state.places.length;
  const select = $('#region');
  if (!select.options.length) {
    select.innerHTML = `<option value="" disabled>Оберіть область</option>${REGIONS.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('')}`;
  }
  if (select.value !== (state.picked ?? '')) select.value = state.picked ?? '';

  const region = state.picked && regionById(state.picked);
  $('#pick-queue').hidden = !region;
  if (region) {
    const known = L.queuesIn(state.data[region.id]);
    const queues = known.length ? known : region.queues;
    put('#chips-title', region.word === 'Група' ? 'Ваша група' : 'Ваша черга');
    put('#chips', queues.map((q) => `<button type="button" class="chip" data-place="${region.id}:${q}">${q}</button>`).join(''));
    for (const chip of $('#chips').children) chip.setAttribute('aria-pressed', state.places.includes(chip.dataset.place));
    $('#chips').classList.toggle('many', queues.length > 12);
    const link = $('#pick-site');
    link.href = region.site;
    link.textContent = `Знайдіть її за адресою на сайті: ${region.operator}`;
  }
  // обрані місця, яких не видно серед кнопок вище
  const visible = new Set([...$('#chips').children].map((c) => c.dataset.place));
  const others = places().filter((p) => !region || !visible.has(p.id));
  put('#others', others.length
    ? `<h3>Також обрано</h3><div class="removable">${others.map((p) => `<button type="button" class="btn small" data-place="${p.id}" aria-label="Прибрати: ${esc(p.region.name)} ${p.q}">${esc(p.region.name)} ${p.q}<span aria-hidden="true">✕</span></button>`).join('')}</div>` : '');
}

// ------------------------------------------------------------ картки
function selectedDate(nowMs) {
  const today = L.kyivDate(nowMs);
  return state.tab === 'tomorrow' ? L.addDays(today, 1) : today;
}

/** «2 відключення, разом 6 год» і окремо можливі: вони не точні, тож у суму не входять */
function summary(intervals) {
  const sure = intervals.filter((i) => !i[2]), maybe = intervals.filter((i) => i[2]);
  const parts = [];
  if (sure.length) parts.push(`${sure.length} ${sure.length <= 4 ? 'відключення' : 'відключень'}, разом ${L.fmtDuration(L.totalMinutes(sure))}`);
  if (maybe.length) parts.push(`можливі: ${L.fmtDuration(L.totalMinutes(maybe))}`);
  return parts.join('; ') || 'Відключень немає';
}

function slot(interval, dayIso, nowMs, isToday, isNext) {
  const [s, e, maybe] = interval;
  const start = L.kyivTime(dayIso, s), end = L.kyivTime(dayIso, e);
  let cls = '', note = '';
  if (isToday && end <= nowMs) { cls = 'past'; note = 'минуло'; }
  else if (isToday && start <= nowMs) { cls = 'current'; note = `ще ${L.fmtLeft(end, nowMs)}`; }
  else if (isToday) { cls = isNext ? 'soon' : ''; note = L.fmtIn(start, nowMs); }
  return `<li class="${cls}${maybe ? ' maybe' : ''}"><div><b>${L.fmtInterval(interval)}</b><small>${L.fmtDuration(e - s)}${maybe ? ', можливе' : ''}</small></div><span>${note}</span></li>`;
}

function noDayText(region, iso, nowMs) {
  if (state.loading.has(region.id) && !state.data[region.id]) return 'Завантажую…';
  if (state.check[region.id] === 'failed' && !state.data[region.id]) return 'Графік не завантажився.';
  return `Графіка на ${dayWord(iso, nowMs)} (${L.fmtDay(iso, { capital: false })}) ще немає, або відключень не планують.`;
}

function renderDay(nowMs) {
  const iso = selectedDate(nowMs);
  const isToday = iso === L.kyivDate(nowMs);
  put('#tabs', [['today', 'Сьогодні'], ['tomorrow', 'Завтра']].map(([id, label]) =>
    `<button type="button" data-tab="${id}" aria-pressed="${state.tab === id}">${label}</button>`).join(''));
  if (!state.places.length) return put('#day', '<p class="muted">Оберіть чергу, щоб побачити свої відключення.</p>');

  const many = usedRegions().length > 1;
  const nowMin = isToday ? L.kyivMinutes(nowMs) : null;
  const drawn = [];
  const blocks = usedRegions().map((region) => {
    const day = L.getDay(state.data[region.id], iso);
    const heading = many ? `<h3>${esc(region.title)}</h3>` : '';
    if (!hasDay(day)) return `<div class="area">${heading}<p class="muted">${esc(noDayText(region, iso, nowMs))}</p></div>`;
    const queues = places().filter((p) => p.region === region).map(({ q }) => {
      const head = (summary) => `<div class="queue-head"><strong>${region.word} ${q}</strong><span>${summary}</span></div>`;
      if (day.emergency?.includes(q)) return `<div class="queue">${head('екстрені відключення')}<p class="muted">Графік не діє, доки їх не скасують.</p></div>`;
      const intervals = day.queues[q];
      if (!intervals) return `<div class="queue">${head('немає у графіку')}</div>`;
      drawn.push(intervals);
      const next = intervals.findIndex(([s]) => L.kyivTime(iso, s) > nowMs);
      const list = intervals.length
        ? `<ul class="slots">${intervals.map((i, n) => slot(i, iso, nowMs, isToday, n === next)).join('')}</ul>` : '';
      return `<div class="queue">${head(summary(intervals))}${bar(intervals, nowMin)}${TICKS}${list}</div>`;
    }).join('');
    return `<div class="area">${heading}${queues}</div>`;
  }).join('');
  const links = usedRegions().map((r) => `<a href="${esc(r.site)}" target="_blank" rel="noopener">${esc(r.operator)}</a>`).join(', ');
  put('#day', `${blocks}${drawn.length ? legend(drawn) : ''}<p class="hint">Звірити на офіційному сайті: ${links}</p>`);
}

function renderAll(nowMs) {
  const region = shownRegion();
  $('#all-card').hidden = !region;
  if (!region) return;
  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data[region.id], iso);
  put('#all-title', region.word === 'Група' ? 'Усі групи' : 'Усі черги');
  put('#all-date', `${esc(region.name)}, ${dayWord(iso, nowMs)}`);
  const queues = day ? Object.keys(day.queues) : [];
  const more = $('#all-more');
  more.hidden = queues.length <= ROWS_SHORT;
  more.textContent = state.allRows ? 'Згорнути' : `Показати всі ${queues.length}`;
  if (!queues.length) {
    return put('#all', `<p class="muted">${esc(day?.emergency?.length ? 'Екстрені відключення: графік не діє для жодної черги.' : noDayText(region, iso, nowMs))}</p>`);
  }
  const nowMin = iso === L.kyivDate(nowMs) ? L.kyivMinutes(nowMs) : null;
  const shown = state.allRows ? queues : queues.slice(0, ROWS_SHORT);
  const rows = shown.map((q) => {
    const intervals = day.queues[q];
    return `<div class="all-row${state.places.includes(`${region.id}:${q}`) ? ' mine-row' : ''}"><b>${q}</b><div>${bar(intervals, nowMin, true)}
      <small>${intervals.map((i) => `<span>${L.fmtInterval(i)}${i[2] ? '?' : ''}</span>`).join(', ') || 'без відключень'}</small></div></div>`;
  }).join('');
  put('#all', `<div class="all-row head"><span></span>${TICKS}</div>${rows}${legend(shown.map((q) => day.queues[q]))}`);
}

function renderNotify() {
  let perm;
  if (!notifSupported) {
    perm = `<p class="muted">${isIOS && !isInstalled()
      ? 'На iPhone сповіщення працюють лише у встановленому застосунку: «Поділитися» → «На початковий екран», потім відкрийте його звідти.'
      : 'Цей браузер не підтримує сповіщення.'}</p>`;
  } else if (Notification.permission === 'granted') {
    perm = '<div class="perm-row"><strong>Увімкнено</strong><button type="button" class="btn small" data-action="test">Перевірити</button></div>';
  } else if (Notification.permission === 'denied') {
    perm = '<p class="warn">Сповіщення заборонені. Дозвольте їх у налаштуваннях сайту в браузері.</p>';
  } else {
    perm = '<button type="button" class="btn primary" data-action="enable">Увімкнути сповіщення</button>';
  }
  put('#perm', perm);
  put('#leads', LEAD_OPTIONS.map((n) =>
    `<button type="button" data-lead="${n}" aria-pressed="${state.leadMin === n}">${n ? L.fmtDuration(n) : 'Ні'}</button>`).join(''));
  for (const input of document.querySelectorAll('[data-pref]')) input.checked = state[input.dataset.pref];
}

function renderLive() {
  const now = Date.now();
  renderStage(now);
  renderFresh(now);
  renderNotice();
  renderPicker();
  renderDay(now);
  renderAll(now);
  $('#refresh').classList.toggle('spinning', state.loading.size > 0);
}

// ------------------------------------------------------------ сповіщення
async function notify(title, body, tag) {
  if (!canNotify()) return;
  const options = { body, tag, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', lang: 'uk' };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification(title, options);
    else new Notification(title, options);
  } catch (err) {
    console.warn('Не вдалося показати сповіщення', err);
  }
}

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

/** Порівнює графік області з баченим раніше. silent: лише запамʼятати (напр. після зміни черг). */
function checkScheduleChanges(region, { silent = false } = {}) {
  const data = state.data[region.id];
  if (!data) return;
  const queues = places().filter((p) => p.region === region).map((p) => p.q);
  const seen = store.get('seen', {});
  const { hashes, changes } = L.scheduleChanges(seen[region.id] ?? null, data, queues, L.kyivDate(Date.now()));
  store.set('seen', { ...seen, [region.id]: hashes });
  if (silent) return;
  for (const c of changes) {
    const what = c.kind === 'emergency' ? 'Екстрені відключення' : `${c.kind === 'new' ? 'Опубліковано' : 'Змінено'} графік на ${dayWord(c.date)}`;
    const title = usedRegions().length > 1 ? `${region.name}: ${what[0].toLowerCase()}${what.slice(1)}` : what;
    toast(title);
    if (state.notifyChanges) notify(title, L.describeDay(L.getDay(data, c.date), c.queues), `schedule:${region.id}:${c.date}`);
  }
}

function checkReminders(nowMs) {
  if (!state.places.length || !canNotify()) return;
  const sent = store.get('notified', {});
  for (const p of places()) {
    for (const n of L.dueNotifications(state.data[p.region.id], p.q, { leadMin: state.leadMin, notifyOn: state.notifyOn }, nowMs)) {
      const key = `${p.id}:${n.key}`;
      if (sent[key]) continue;
      sent[key] = nowMs;
      notify(`${placeName(p)}: ${n.title}`, n.body, key);
    }
  }
  for (const [key, ts] of Object.entries(sent)) if (nowMs - ts > 3 * 86_400_000) delete sent[key];
  store.set('notified', sent);
}

// ------------------------------------------------------------ дані
function neededRegions() {
  const list = usedRegions();
  const picked = picking() && state.picked ? regionById(state.picked) : null;
  return picked && !list.includes(picked) ? [...list, picked] : list;
}

async function load({ manual = false, regions = neededRegions() } = {}) {
  const queue = regions.filter((r) => !state.loading.has(r.id));
  if (!queue.length) return;
  for (const { id } of queue) {
    state.loading.add(id);
    if (manual || state.check[id] !== 'ok') state.check[id] = 'running';
  }
  renderLive();

  const once = {};
  await Promise.all(queue.map(async (region) => {
    const { id } = region;
    const old = state.data[id];
    try {
      const fresh = await loadRegion(region, once);
      // Збій головного джерела на кілька хвилин: свіжий графік із нього точніший за запасний
      const keepOld = fresh.backup && old && !old.backup && fresh.asOf - old.asOf < KEEP_MS && L.getDay(old, L.kyivDate(fresh.asOf));
      if (!keepOld) state.data[id] = fresh;
      state.check[id] = keepOld ? 'failed' : 'ok';
    } catch (err) {
      console.warn(`${region.name}: графік не завантажився`, err);
      state.check[id] = 'failed';
    }
    state.loading.delete(id);
    checkScheduleChanges(region);
    renderLive();
  }));

  const needed = neededRegions();
  store.set('data', Object.fromEntries(needed.filter((r) => state.data[r.id]).map((r) => [r.id, state.data[r.id]])));
  const trouble = needed.some((r) => state.check[r.id] !== 'ok' || state.data[r.id]?.backup);
  state.nextLoad = Date.now() + (trouble ? RETRY_MS : REFRESH_MS);
  checkReminders(Date.now());
  if (manual) toast(queue.every((r) => state.check[r.id] === 'ok') ? 'Графік оновлено' : 'Не вдалося оновити графік');
}

function tick() {
  const now = Date.now();
  if (now >= state.nextLoad) load();
  else renderLive();
  checkReminders(now);
}

// ------------------------------------------------------------ події
function togglePlace(id) {
  const adding = !state.places.includes(id);
  state.editing = true; // не ховати вибір, доки не натиснуто «Готово»
  if (adding) {
    const order = new Map(REGIONS.map((r, i) => [r.id, i]));
    state.places = [...state.places, id].sort((a, b) => {
      const x = parsePlace(a), y = parsePlace(b);
      return order.get(x.region.id) - order.get(y.region.id) || L.compareQueues(x.q, y.q);
    });
    state.active = id;
  } else {
    state.places = state.places.filter((x) => x !== id);
  }
  savePlaces();
  checkScheduleChanges(parsePlace(id).region, { silent: true });
  renderLive();
  checkReminders(Date.now());
}

async function share() {
  const url = location.origin + location.pathname;
  try {
    if (navigator.share) await navigator.share({ title: 'Світло Україна', text: 'Графіки відключень світла по областях', url });
    else { await navigator.clipboard.writeText(url); toast('Посилання скопійовано'); }
  } catch (err) {
    if (err.name !== 'AbortError') prompt('Скопіюйте посилання:', url);
  }
}

document.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  const { place, active, tab, lead, action } = t.dataset;

  if (place) togglePlace(place);
  else if (active) {
    state.active = active;
    state.allRows = false;
    if (state.editing) state.picked = parsePlace(active).region.id;
    savePlaces();
    renderLive();
  } else if (tab) {
    state.tab = tab;
    renderLive();
  } else if (lead) {
    state.leadMin = Number(lead);
    store.set('leadMin', state.leadMin);
    renderNotify();
    checkReminders(Date.now());
  } else if (action === 'edit' || action === 'done') {
    state.editing = action === 'edit' && !state.editing;
    state.picked = state.editing ? parsePlace(state.active).region.id : null;
    renderLive();
    if (state.editing) $('#picker').scrollIntoView({ block: 'nearest' });
  } else if (action === 'more') {
    state.allRows = !state.allRows;
    renderLive();
  } else if (action === 'share') {
    share();
  } else if (action === 'enable') {
    const result = await Notification.requestPermission();
    renderNotify();
    if (result === 'granted') {
      notify('Сповіщення увімкнено', 'Попереджатиму про відключення вашої черги.', 'test');
      checkReminders(Date.now());
    }
  } else if (action === 'test') {
    notify('Сповіщення працюють', 'Так виглядатиме попередження про відключення.', 'test');
  } else if (t.id === 'refresh') {
    load({ manual: true });
  } else if (t.id === 'install' && state.installPrompt) {
    const promptEvent = state.installPrompt;
    state.installPrompt = null; // запит можна показати лише раз
    renderInstall();
    promptEvent.prompt();
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'region') {
    state.picked = e.target.value;
    state.allRows = false;
    renderLive();
    load({ regions: [regionById(state.picked)] });
    return;
  }
  const pref = e.target.dataset?.pref;
  if (!pref) return;
  state[pref] = e.target.checked;
  store.set(pref, state[pref]);
  if (pref === 'notifyOn') checkReminders(Date.now());
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() > state.nextLoad - REFRESH_MS + 60_000) load(); // перевіряли понад хвилину тому
  else tick();
});
window.addEventListener('online', () => load());
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', renderLive);

// ------------------------------------------------------------ встановлення
// Браузер надсилає beforeinstallprompt лише тоді, коли застосунок ще не встановлено
function renderInstall() {
  $('#install').hidden = !state.installPrompt || isInstalled();
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.installPrompt = e;
  renderInstall();
});
window.addEventListener('appinstalled', () => {
  state.installPrompt = null;
  renderInstall();
});
matchMedia('(display-mode: standalone)').addEventListener('change', renderInstall);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service worker не зареєстровано', err));
}

renderNotify();
renderLive();
load();
setInterval(tick, TICK_MS);
