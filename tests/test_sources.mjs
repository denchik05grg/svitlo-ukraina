// Розбір джерел (docs/sources.js) на справжніх відповідях за 02.12.2026. Запуск: node tests/test_sources.mjs
// Очікувані години взято з офіційних сайтів і каналів обленерго за той самий день.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { REGIONS, loadRegion, parseDtek, parseProxy, parseYasno, regionById, toIntervals } from '../docs/sources.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const NOW = Date.parse('2026-12-02T15:30:00+02:00');
const day = ({ days }, date = '2026-12-02') => days.find((d) => d.date === date);
/** '2-3 8-11' у годинах, «?» — можливе */
const hours = (list) => list.map(([s, e, maybe]) => `${s / 60}-${e / 60}${maybe ? '?' : ''}`).join(' ');

const tests = {
  'півгодини на перемикання — частина відключення, довге «можливо» окремо'() {
    const slots = (text) => [...text.padEnd(48, '.')].map((c) => ({ '.': 0, '#': 1, '?': 2 })[c]);
    assert.deepEqual(toIntervals(slots('?##?..##')), [[0, 120], [180, 240]]);
    assert.deepEqual(toIntervals(slots('##????')), [[0, 60], [60, 180, true]]);
    assert.deepEqual(toIntervals(slots('..?')), [[60, 90, true]]);
    assert.deepEqual(toIntervals(slots('')), []);
  },
  'ДТЕК: Київщина з оголошенням про екстрені відключення'() {
    const data = parseDtek(fixture('dtek-kyiv-region'));
    assert.equal(hours(day(data).queues['1.1']), '2.5-7 13.5-21');
    assert.equal(Object.keys(day(data).queues).length, 12);
    assert.match(data.notice, /Бучанському та Вишгородському/);
  },
  'ДТЕК: 18 черг Дніпра в правильному порядку'() {
    const { queues } = day(parseDtek(fixture('dtek-dnipro')));
    assert.deepEqual(Object.keys(queues).slice(0, 3), ['1.1', '2.1', '3.1']);
    assert.equal(Object.keys(queues).at(-1), '18.1');
    assert.equal(hours(queues['15.1']), '1-7.5 10-11 15-16.5 19-22.5');
  },
  'Полтава: півгодини, які губить збірка, відновлено (усі 12 черг як на сайті)'() {
    const { queues } = day(parseDtek(fixture('dtek-poltava'), { maybeAfterOff: true }));
    const official = {
      1.1: '2-3 8-11 14-18 20-23.5', 1.2: '2.5-3.5 8.5-11.5 14.5-18.5 20.5-24', 2.1: '3-4 9-13 15-19 21-24',
      2.2: '3.5-4.5 9.5-13.5 15.5-19.5 21.5-24', 3.1: '4-5 10-14 16-20 22-24', 3.2: '4.5-5.5 6-7 10.5-14.5 16.5-20.5 22.5-24',
      4.1: '5-7.5 11-15 17-20.5 23-24', 4.2: '6-8 12-15.5 17.5-21 23.5-24', 5.1: '6-9 12-16 18-21.5',
      5.2: '0-0.5? 6.5-9.5 12.5-16.5 18.5-22', 6.1: '0-1.5 7-10 13-17 19-22.5', 6.2: '1-2.5 7.5-10.5 13.5-17.5 19.5-23',
    };
    for (const [q, expected] of Object.entries(official)) assert.equal(hours(queues[q]), expected, q);
  },
  'Тернопіль: як в API обленерго'() {
    const { queues } = day(parseDtek(fixture('dtek-ternopil')));
    assert.equal(hours(queues['3.2']), '7.5-12');
    assert.equal(hours(queues['1.2']), '14.5-18.5');
    assert.equal(hours(queues['4.1']), '17.5-21.5');
  },
  'YASNO: екстрені відключення в Києві'() {
    const today = day(parseYasno(fixture('yasno-kyiv')));
    assert.equal(today.emergency.length, 60);
    assert.deepEqual(today.queues, {});
    assert.equal(day(parseYasno(fixture('yasno-kyiv')), '2026-12-03'), undefined);
  },
  'YASNO: звичайний графік ЦЕК'() {
    const data = parseYasno(fixture('yasno-cek'));
    assert.equal(hours(day(data).queues['1.1']), '0-1.5 12-19 22.5-24');
    assert.deepEqual(day(data).emergency, []);
    assert.equal(data.days.length, 1); // завтра WaitingForSchedule
  },
  'svitlo-proxy: Чернігів як на картинці обленерго, у Миколаєві є «можливі»'() {
    const { queues } = day(parseProxy(fixture('proxy'), 'chernigivska-oblast'));
    assert.equal(hours(queues['1.1']), '2.5-6 10-15 22-24');
    assert.equal(hours(queues['4.2']), '0-2.5 5-8 15-18.5 22-24');
    assert.equal(hours(queues['6.2']), '2.5-6 11.5-18.5');
    assert.equal(hours(day(parseProxy(fixture('proxy'), 'mikolaivska-oblast')).queues['6.1']), '8-11 11-15? 18.5-22');
    assert.throws(() => parseProxy(fixture('proxy'), 'dnipropetrovska-oblast'));
  },
  async 'джерела: перше зі сьогоднішнім днем, решта запасні'() {
    const warn = console.warn; console.warn = () => {};
    const source = (id, load) => ({ id, label: id, load });
    const fail = source('fail', async () => { throw new Error('немає звʼязку'); });
    const only = (...dates) => async () => ({ days: dates.map((date) => ({ date, queues: { 1.1: [[0, 60]] } })), notice: '' });
    const load = (...sources) => loadRegion({ name: 'тест', sources }, {}, NOW);
    const main = source('main', only('2026-12-02', '2026-12-03')), old = source('old', only('2026-12-01'));

    assert.deepEqual((({ source: s, backup }) => [s, backup])(await load(main, fail)), ['main', false]);
    assert.deepEqual((({ source: s, backup }) => [s, backup])(await load(fail, main)), ['main', true]);
    assert.equal((await load(old, main)).source, 'main');          // головна копія застаріла
    assert.deepEqual((await load(old, fail)).days, []);            // відповіли, але графіка на сьогодні немає
    await assert.rejects(load(fail, fail), /немає звʼязку/);
    console.warn = warn;
  },
  async 'порожній завтрашній день не видаємо за «без відключень»'() {
    const mykolaiv = { name: 'Миколаївська', sources: [{ id: 'p', label: 'p', load: async () => parseProxy(fixture('proxy'), 'mikolaivska-oblast') }] };
    assert.deepEqual((await loadRegion(mykolaiv, {}, NOW)).days.map((d) => d.date), ['2026-12-02']);
  },
  'список областей'() {
    assert.equal(new Set(REGIONS.map((r) => r.id)).size, REGIONS.length);
    for (const r of REGIONS) assert.ok(r.sources.length && r.site.startsWith('https://'), r.id);
    assert.equal(regionById('kyiv').queues.length, 60);
    assert.equal(regionById('немає'), null);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  await fn();
  console.log('ok ', name);
}
