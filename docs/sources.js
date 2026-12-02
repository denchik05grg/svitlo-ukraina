// Звідки беруться графіки і як вони розбираються. Опис джерел: README.md, розділ «Джерела».
// Сайти обленерго не дозволяють читати себе з інших сторінок (немає CORS), тому беремо відкриті копії,
// а YASNO читаємо через посередника.
import { addDays, compareQueues, kyivDate } from './logic.js';

const RELAY = 'https://r.jina.ai/'; // публічний Jina Reader: без реєстрації, до 20 запитів на хвилину з однієї IP-адреси
const DTEK_MIRROR = 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/';
const OBLENERGO_MIRROR = 'https://raw.githubusercontent.com/yaroslav2901/OE_OUTAGE_DATA/main/data/';
const SVITLO_PROXY = 'https://svitlo-proxy.svitlo-proxy.workers.dev/';

const ON = 0, OFF = 1, MAYBE = 2;

/**
 * 48 півгодин -> [[початок, кінець, можливе?], …]. Одна «можлива» півгодина впритул до відключення —
 * це час на перемикання, тому рахуємо її частиною відключення. Довші показуємо окремо.
 */
export function toIntervals(slots) {
  const runs = [];
  slots.forEach((kind, i) => {
    const last = runs.at(-1);
    if (last?.kind === kind) last.end = i + 1;
    else runs.push({ kind, start: i, end: i + 1 });
  });
  const fixed = runs.map((run, i) => (run.kind === MAYBE && run.end - run.start === 1
    && (runs[i - 1]?.kind === OFF || runs[i + 1]?.kind === OFF) ? { ...run, kind: OFF } : run));
  const result = [];
  for (const { kind, start, end } of fixed) {
    if (kind === ON) continue;
    const last = result.at(-1);
    const maybe = kind === MAYBE;
    if (last && last[1] === start * 30 && Boolean(last[2]) === maybe) last[1] = end * 30;
    else result.push(maybe ? [start * 30, end * 30, true] : [start * 30, end * 30]);
  }
  return result;
}

const sortQueues = (queues) => Object.fromEntries(Object.entries(queues).sort(([a], [b]) => compareQueues(a, b)));
const isQueue = (name) => /^\d{1,2}(\.\d)?$/.test(name);

// ---------------------------------------------------------------- формат ДТЕК (обидві збірки на GitHub)

const HOUR = {
  yes: [ON, ON], no: [OFF, OFF], first: [OFF, ON], second: [ON, OFF],
  maybe: [MAYBE, MAYBE], mfirst: [MAYBE, ON], msecond: [ON, MAYBE],
};

/**
 * У цьому форматі година «пів години немає, пів години можливо» не має позначки, і збірка лишає тільки «можливо».
 * Тоді посеред відключення зʼявляється півгодини зі світлом, якого насправді немає. Відновлюємо їх.
 * maybeAfterOff: область ставить «можливо» лише після відключення (Полтава), тож перша половина завжди без світла.
 */
function hoursToSlots(hours, maybeAfterOff) {
  const slots = [];
  for (let h = 1; h <= 24; h++) {
    if (!HOUR[hours[h]]) throw new Error(`невідома позначка «${hours[h]}»`);
    slots.push(...HOUR[hours[h]]);
  }
  for (let h = 1; h <= 24; h++) {
    const i = (h - 1) * 2;
    if (hours[h] === 'msecond' && (maybeAfterOff || slots[i - 1] === OFF)) slots[i] = OFF;
    if (hours[h] === 'mfirst' && slots[i + 2] === OFF) slots[i + 1] = OFF;
  }
  return slots;
}

export function parseDtek(json, { maybeAfterOff = false } = {}) {
  const days = Object.entries(json.fact.data).map(([unix, groups]) => {
    const queues = {};
    for (const [name, hours] of Object.entries(groups)) {
      const q = name.replace('GPV', '');
      if (isQueue(q)) queues[q] = toIntervals(hoursToSlots(hours, maybeAfterOff));
    }
    return { date: kyivDate(unix * 1000), queues: sortQueues(queues) };
  });
  return { days, notice: json.attention?.text?.trim() ?? '' };
}

// ---------------------------------------------------------------- YASNO (Київ, Дніпропетровщина)

export function parseYasno(json) {
  const days = {};
  for (const [q, info] of Object.entries(json)) {
    if (!isQueue(q)) continue;
    for (const part of [info.today, info.tomorrow]) {
      if (!part || part.status === 'WaitingForSchedule') continue;
      const date = part.date.slice(0, 10);
      const emergency = part.status === 'EmergencyShutdowns';
      if (emergency && part !== info.today) continue; // про завтра ще нічого не відомо
      const day = (days[date] ??= { date, queues: {}, emergency: [], explicit: true });
      if (emergency) { day.emergency.push(q); continue; }
      const slots = Array(48).fill(ON);
      for (const { start, end, type } of part.slots ?? []) {
        if (type !== 'NotPlanned') slots.fill(type === 'Definite' ? OFF : MAYBE, Math.floor(start / 30), Math.ceil(end / 30));
      }
      day.queues[q] = toIntervals(slots);
    }
  }
  return { days: Object.values(days).map((d) => ({ ...d, queues: sortQueues(d.queues), emergency: d.emergency.sort(compareQueues) })), notice: '' };
}

// ---------------------------------------------------------------- svitlo-proxy (усі області одним файлом)

const PROXY_SLOT = { 0: ON, 1: ON, 2: OFF, 3: MAYBE }; // 0 — невідомо

export function parseProxy(json, code) {
  const schedule = json.regions.find((r) => r.cpu === code)?.schedule;
  if (!schedule) throw new Error(`${code}: області зараз немає у відповіді`);
  const days = {};
  for (const [q, dates] of Object.entries(schedule)) {
    if (!isQueue(q)) continue;
    for (const [date, times] of Object.entries(dates)) {
      const values = Object.entries(times).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
      if (values.length !== 48 || values.every((v) => v === 0)) continue; // ще не опубліковано
      (days[date] ??= { date, queues: {} }).queues[q] = toIntervals(values.map((v) => PROXY_SLOT[v] ?? MAYBE));
    }
  }
  return { days: Object.values(days).map((d) => ({ ...d, queues: sortQueues(d.queues) })), notice: '' };
}

// ---------------------------------------------------------------- завантаження

async function getJson(url, headers) {
  const res = await fetch(url, { cache: headers ? 'no-store' : 'no-cache', headers, signal: AbortSignal.timeout?.(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(await res.text());
}

// once — спільний для одного оновлення кеш: svitlo-proxy віддає всі області разом, тож питаємо його раз
const yasno = (region, dso) => ({
  id: 'yasno', label: 'YASNO',
  load: async () => parseYasno(await getJson(
    `${RELAY}https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/${region}/dsos/${dso}/planned-outages`,
    { 'x-no-cache': 'true', 'x-return-format': 'text' },
  )),
});
const dtek = (file) => ({
  id: 'dtek', label: 'сайт ДТЕК, копія outage-data-ua',
  load: async () => parseDtek(await getJson(`${DTEK_MIRROR}${file}.json`)),
});
const oblenergo = (file, options) => ({
  id: 'oblenergo', label: 'сайт обленерго, копія OE_OUTAGE_DATA',
  load: async () => parseDtek(await getJson(`${OBLENERGO_MIRROR}${file}.json`), options),
});
const proxy = (code) => ({
  id: 'proxy', label: 'svitlo.live',
  load: async (once) => parseProxy(await (once.proxy ??= getJson(SVITLO_PROXY)), code),
});

/**
 * Графік області з першого джерела, де є сьогоднішній день.
 * Повертає {days, notice, source, label, backup, asOf} або кидає помилку, якщо не відповіло жодне.
 */
export async function loadRegion(region, once = {}, now = Date.now()) {
  const today = kyivDate(now), tomorrow = addDays(today, 1);
  let answered = null, failure = null;
  for (const [i, source] of region.sources.entries()) {
    try {
      const { days, notice } = await source.load(once);
      const entry = {
        // Завтрашній день зовсім без відключень зазвичай означає, що графік ще не опублікували
        days: days.filter((d) => d.date >= today && d.date <= tomorrow
          && (d.date === today || d.explicit || Object.values(d.queues).some((list) => list.length)))
          .map(({ explicit, ...day }) => day)
          .sort((a, b) => (a.date < b.date ? -1 : 1)),
        notice, source: source.id, label: source.label, backup: i > 0, asOf: now,
      };
      if (entry.days[0]?.date === today) return entry;
      answered ??= entry;
    } catch (err) {
      console.warn(`${region.name}, ${source.label}:`, err);
      failure ??= err;
    }
  }
  if (answered) return answered;
  throw failure;
}

// ---------------------------------------------------------------- області

const pairs = [1, 2, 3, 4, 5, 6].flatMap((n) => [`${n}.1`, `${n}.2`]);
const upTo = (n, suffix) => Array.from({ length: n }, (_, i) => `${i + 1}${suffix}`);

// name — для списку, title — повна назва, operator — хто вимикає, site — де на сайті оператора дізнатися чергу за адресою.
// Порядок джерел важливий: перше головне, решта запасні. Де збірки розходилися, головна та, що 02.12.2026 збіглася з офіційним сайтом.
// queues — типовий список черг, доки графік не завантажився; далі черги беруться з графіка.
const region = (id, name, operator, site, sources, extra) => ({ id, name, operator, site, sources, title: `${name} область`, queues: pairs, word: 'Черга', ...extra });

export const REGIONS = [
  region('kyiv', 'Київ', 'ДТЕК Київські електромережі', 'https://static.yasno.ua/kyiv/outages',
    [yasno(25, 902), dtek('kyiv'), proxy('kyiv')], { title: 'Місто Київ', queues: upTo(60, '.1') }),
  region('vinnytsia', 'Вінницька', 'Вінницяобленерго', 'https://disconnection.voe.com.ua/', [proxy('vinnitska-oblast')]),
  region('volyn', 'Волинська', 'Волиньобленерго', 'https://energy.volyn.ua/spozhyvacham/perervy-u-elektropostachanni/hrafik-vidkliuchen/', [proxy('volinska-oblast')]),
  region('dnipro', 'Дніпропетровська (ДТЕК)', 'ДТЕК Дніпровські електромережі', 'https://www.dtek-dnem.com.ua/ua/shutdowns',
    [yasno(3, 301), dtek('dnipro'), proxy('dnipropetrovska-oblast')], { title: 'Дніпропетровська область, ДТЕК', queues: upTo(18, '.1') }),
  region('dnipro-cek', 'Дніпропетровська (ЦЕК)', 'ЦЕК', 'https://cek.dp.ua/index.php/cpojivaham/pobutovi-spozhyvachi/viznachennya-chergy.html',
    [yasno(3, 303)], { title: 'Дніпропетровська область, ЦЕК' }),
  region('zhytomyr', 'Житомирська', 'Житомиробленерго', 'https://www.ztoe.com.ua/unhooking-search.php', [oblenergo('Zhytomyroblenergo'), proxy('jitomirska-oblast')]),
  region('zakarpattia', 'Закарпатська', 'Закарпаттяобленерго', 'https://zakarpat.energy/customers/break-in-electricity-supply/schedule/', [oblenergo('Zakarpattiaoblenerho'), proxy('zakarpatska-oblast')]),
  region('zaporizhzhia', 'Запорізька', 'Запоріжжяобленерго', 'https://www.zoe.com.ua/outage/', [oblenergo('Zaporizhzhiaoblenergo'), proxy('zaporizka-oblast')]),
  region('frankivsk', 'Івано-Франківська', 'Прикарпаттяобленерго', 'https://svitlo.oe.if.ua/', [oblenergo('Prykarpattiaoblenerho'), proxy('ivano-frankivska-oblast')]),
  region('kyiv-region', 'Київська', 'ДТЕК Київські регіональні електромережі', 'https://www.dtek-krem.com.ua/ua/shutdowns', [dtek('kyiv-region'), proxy('kiivska-oblast')]),
  region('kropyvnytskyi', 'Кіровоградська', 'Кіровоградобленерго', 'https://kiroe.com.ua/electricity-blackout', [proxy('kirovogradska-oblast')]),
  region('lviv', 'Львівська', 'Львівобленерго', 'https://poweron.loe.lviv.ua/', [oblenergo('Lvivoblenerho'), proxy('lvivska-oblast')]),
  region('mykolaiv', 'Миколаївська', 'Миколаївобленерго', 'https://off.energy.mk.ua/', [proxy('mikolaivska-oblast')]),
  region('odesa', 'Одеська', 'ДТЕК Одеські електромережі', 'https://www.dtek-oem.com.ua/ua/shutdowns', [dtek('odesa'), proxy('odeska-oblast')]),
  region('poltava', 'Полтавська', 'Полтаваобленерго', 'https://www.poe.pl.ua/disconnection/power-outages/',
    [oblenergo('Poltavaoblenergo', { maybeAfterOff: true }), proxy('poltavska-oblast')]),
  region('rivne', 'Рівненська', 'Рівнеобленерго', 'https://www.roe.vsei.ua/disconnections', [oblenergo('Rivneoblenergo'), proxy('rivnenska-oblast')]),
  region('sumy', 'Сумська', 'Сумиобленерго', 'https://www.soe.com.ua/', [proxy('sumska-oblast')]),
  region('ternopil', 'Тернопільська', 'Тернопільобленерго', 'https://poweron.toe.com.ua/', [oblenergo('Ternopiloblenerho'), proxy('ternopilska-oblast')]),
  region('kharkiv', 'Харківська', 'Харківобленерго', 'https://oblenergo.kharkiv.ua/', [oblenergo('Kharkivoblenerho'), proxy('harkivska-oblast')]),
  region('khmelnytskyi', 'Хмельницька', 'Хмельницькобленерго', 'https://hoe.com.ua/shutdown/queue', [oblenergo('Khmelnytskoblenerho'), proxy('hmelnitska-oblast')]),
  region('cherkasy', 'Черкаська', 'Черкасиобленерго', 'https://www.cherkasyoblenergo.com/vidkliuchennia?lang=uk', [oblenergo('Cherkasyoblenergo'), proxy('cherkaska-oblast')]),
  region('chernivtsi', 'Чернівецька', 'Чернівціобленерго', 'https://oblenergo.cv.ua/shutdowns-search/',
    [proxy('chernivetska-oblast')], { queues: upTo(12, ''), word: 'Група' }),
  region('chernihiv', 'Чернігівська', 'Чернігівобленерго', 'https://chernihivoblenergo.com.ua/blackouts', [proxy('chernigivska-oblast'), oblenergo('Chernihivoblenergo')]),
];

export const regionById = (id) => REGIONS.find((r) => r.id === id) ?? null;
