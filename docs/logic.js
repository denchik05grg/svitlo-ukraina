// Логіка без DOM: час за Києвом, інтервали відключень, стан черги, сповіщення.
//
// Графік області — це {days: [день], source, ...}, а день:
//   {date: '2026-12-02', queues: {'3.1': [[початок, кінець, можливе?], …]}, emergency?: ['3.1', …]}
// Час у хвилинах від початку доби; третій елемент true означає «можливе відключення».
// emergency: черги, для яких оголошено екстрені відключення (графік тоді не діє).

export const POWER_ON_LEAD_MIN = 5;
const MIN = 60_000;
const DAY = 86_400_000;

// Старі браузери знають лише давню назву часового поясу
const TZ = (() => {
  try { new Intl.DateTimeFormat('en', { timeZone: 'Europe/Kyiv' }); return 'Europe/Kyiv'; }
  catch { return 'Europe/Kiev'; }
})();

const partsFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

const pad = (n) => String(n).padStart(2, '0');

function kyivParts(ms) {
  const p = {};
  for (const { type, value } of partsFormat.formatToParts(new Date(ms))) p[type] = Number(value);
  return p;
}

function offsetMs(ms) {
  const p = kyivParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** Момент часу (мс) для київського «дата + хвилини від початку доби». */
export function kyivTime(isoDate, minutes) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  const t = wall - offsetMs(wall);
  return wall - offsetMs(t); // друге наближення: коректно поруч із переходом на літній/зимовий час
}

/** Київська дата 'YYYY-MM-DD' для моменту часу. */
export function kyivDate(ms) {
  const p = kyivParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function kyivHM(ms) {
  const p = kyivParts(ms);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function kyivMinutes(ms) {
  const p = kyivParts(ms);
  return p.hour * 60 + p.minute;
}

export function addDays(isoDate, n) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- форматування

export const fmtMin = (m) => (m === 1440 ? '24:00' : `${pad(Math.floor(m / 60))}:${pad(m % 60)}`);

export const fmtInterval = ([s, e]) => `${fmtMin(s)}–${fmtMin(e)}`;

export function fmtDuration(min) {
  const h = Math.floor(min / 60), m = min % 60;
  if (!h) return `${m} хв`;
  return m ? `${h} год ${m} хв` : `${h} год`;
}

/** 259 -> [[4, 'год'], [19, 'хв']], щоб показати числа більшими за одиниці. */
export function durationParts(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return [...(h ? [[h, 'год']] : []), ...(m || !h ? [[m, 'хв']] : [])];
}

const WEEKDAYS = ['неділя', 'понеділок', 'вівторок', 'середа', 'четвер', 'пʼятниця', 'субота'];
const WEEKDAYS_SHORT = ['нд', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const weekdayIndex = (isoDate) => new Date(`${isoDate}T00:00:00Z`).getUTCDay();

/** 'Середа, 02.12' */
export function fmtDay(isoDate, { capital = true } = {}) {
  const wd = WEEKDAYS[weekdayIndex(isoDate)];
  const [, m, d] = isoDate.split('-');
  return `${capital ? wd[0].toUpperCase() + wd.slice(1) : wd}, ${d}.${m}`;
}

/** «о 14:00», але «об 11:00» (об одинадцятій). */
export const atTime = (hm) => `${hm.startsWith('11') ? 'об' : 'о'} ${hm}`;

/** Час без прийменника: «14:00», «завтра 06:00», «24:00» відносно моменту ref. */
export function clock(ms, refMs) {
  const diff = Math.round((Date.parse(kyivDate(ms)) - Date.parse(kyivDate(refMs))) / DAY);
  const hm = kyivHM(ms);
  if (diff === 0) return hm;
  if (diff === 1) return hm === '00:00' ? '24:00' : `завтра ${hm}`;
  const [, m, d] = kyivDate(ms).split('-');
  return `${WEEKDAYS_SHORT[weekdayIndex(kyivDate(ms))]} ${d}.${m} ${hm}`;
}

/** «о 14:00» / «завтра о 06:00» / «о 24:00» відносно моменту ref. */
export const when = (ms, refMs) => clock(ms, refMs).replace(/\d\d:\d\d$/, atTime);

const minutesLeft = (ms, nowMs) => Math.max(1, Math.ceil((ms - nowMs) / MIN));
export const fmtIn = (ms, nowMs) => `через ${fmtDuration(minutesLeft(ms, nowMs))}`;
export const fmtLeft = (ms, nowMs) => fmtDuration(minutesLeft(ms, nowMs));
export const leftParts = (ms, nowMs) => durationParts(minutesLeft(ms, nowMs));

// ---------------------------------------------------------------- графік

/** '3.1' < '3.2' < '10.1' */
export function compareQueues(a, b) {
  const [a1, a2 = 0] = a.split('.').map(Number), [b1, b2 = 0] = b.split('.').map(Number);
  return a1 - b1 || a2 - b2;
}

export const getDay = (data, isoDate) => data?.days?.find((d) => d.date === isoDate) ?? null;

/** Черги, про які в графіку щось відомо. */
export function queuesIn(data) {
  const names = new Set();
  for (const day of data?.days ?? []) for (const q of [...Object.keys(day.queues), ...(day.emergency ?? [])]) names.add(q);
  return [...names].sort(compareQueues);
}

export const totalMinutes = (intervals) => intervals.reduce((sum, [s, e]) => sum + (e - s), 0);

/** Усі відключення черги як {start, end, maybe} у мс. Сусідні однакові (зокрема через північ) злиті. */
export function outages(data, q) {
  const merged = [];
  for (const day of [...(data?.days ?? [])].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    if (day.emergency?.includes(q)) continue; // графік не діє
    for (const [s, e, maybe = false] of day.queues[q] ?? []) {
      const start = kyivTime(day.date, s), end = kyivTime(day.date, e);
      const last = merged.at(-1);
      if (last && last.end === start && last.maybe === maybe) last.end = end;
      else merged.push({ start, end, maybe });
    }
  }
  return merged;
}

/**
 * Стан черги зараз:
 *   {kind: 'off', until, then}    — світла немає до until; then: одразу після цього «можливе» відключення
 *   {kind: 'maybe', until, then}  — світла може не бути до until; then: одразу після цього точне відключення
 *   {kind: 'on', next}            — світло є, next — наступне відключення {start, end, maybe} або null
 *   {kind: 'emergency'}           — екстрені відключення, графік не діє
 *   {kind: 'gone'}                — графік на сьогодні є, але такої черги в ньому немає
 *   {kind: 'unknown'}             — графіка на сьогодні немає
 */
export function statusAt(data, q, nowMs) {
  const today = getDay(data, kyivDate(nowMs));
  if (!today) return { kind: 'unknown' };
  if (today.emergency?.includes(q)) return { kind: 'emergency' };
  if (!(q in today.queues)) return { kind: 'gone' };
  const list = outages(data, q);
  for (const [i, o] of list.entries()) {
    if (o.start > nowMs) return { kind: 'on', next: o };
    if (nowMs < o.end) return { kind: o.maybe ? 'maybe' : 'off', until: o.end, then: list[i + 1]?.start === o.end ? list[i + 1] : null };
  }
  return { kind: 'on', next: null };
}

// ---------------------------------------------------------------- сповіщення

/** Що показати зараз для черги: попередження перед відключенням і (за бажанням) про увімкнення. */
export function dueNotifications(data, q, { leadMin = 30, notifyOn = false } = {}, nowMs = Date.now()) {
  const result = [];
  const list = outages(data, q);
  for (const [i, { start, end, maybe }] of list.entries()) {
    const continues = list[i - 1]?.end === start; // світла й так немає
    if (leadMin > 0 && !continues && start - leadMin * MIN <= nowMs && nowMs < start) {
      result.push({
        key: `warn:${start}`,
        title: `${fmtIn(start, nowMs)} ${maybe ? 'можливе відключення' : 'відключення'}`,
        body: `${maybe ? 'Світла може не бути' : 'Без світла'} з ${kyivHM(start)} до ${clock(end, start)}`,
      });
    }
    if (notifyOn && !maybe && list[i + 1]?.start !== end && end - POWER_ON_LEAD_MIN * MIN <= nowMs && nowMs < end) {
      result.push({ key: `on:${end}`, title: `світло зʼявиться ${when(end, nowMs)}`, body: 'За графіком погодинних відключень' });
    }
  }
  return result;
}

/**
 * Порівнює графік області з тим, який уже бачили (prev — hashes із минулого виклику або null уперше).
 * Різні джерела трохи відрізняються, тож «змінено» — лише коли джерело те саме.
 */
export function scheduleChanges(prev, data, queues, todayIso) {
  const hashes = { source: data.source, days: {} };
  const changes = [];
  for (const day of data.days) {
    if (day.date < todayIso) continue;
    const seen = prev?.days?.[day.date];
    const now = {};
    for (const q of queues) now[q] = day.emergency?.includes(q) ? 'emergency' : JSON.stringify(day.queues[q] ?? null);
    hashes.days[day.date] = now;
    if (!prev || !queues.length) continue;

    const alarm = queues.filter((q) => now[q] === 'emergency' && seen?.[q] !== 'emergency');
    const changed = queues.filter((q) => seen && q in seen && seen[q] !== now[q] && now[q] !== 'emergency');
    if (alarm.length) changes.push({ kind: 'emergency', date: day.date, queues: alarm });
    if (!seen && !alarm.length) changes.push({ kind: 'new', date: day.date, queues });
    else if (changed.length && prev.source === data.source) changes.push({ kind: 'changed', date: day.date, queues: changed });
  }
  return { hashes, changes };
}

/** Короткий опис дня для тексту сповіщення. */
export function describeDay(day, queues) {
  return queues.map((q) => {
    if (day.emergency?.includes(q)) return `${q}: екстрені відключення, графік не діє`;
    const list = (day.queues[q] ?? []).map((i) => fmtInterval(i) + (i[2] ? ' (можливо)' : '')).join(', ');
    return `${q}: ${list || 'без відключень'}`;
  }).join('\n');
}
