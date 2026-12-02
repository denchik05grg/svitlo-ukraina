// Розрахунки застосунку (docs/logic.js). Запуск: node tests/test_logic.mjs
import assert from 'node:assert/strict';
import * as L from '../docs/logic.js';

const at = Date.parse;
const day = (date, queues, extra) => ({ date, queues, ...extra });
const data = { source: 'a', days: [day('2026-12-02', { 3.1: [[480, 660], [900, 1080]], 6.1: [[480, 660], [660, 900, true]] })] };

const tests = {
  'час за Києвом узимку, влітку і опівночі'() {
    assert.equal(L.kyivTime('2026-11-30', 840), at('2026-11-30T12:00:00Z'));
    assert.equal(L.kyivTime('2026-07-01', 840), at('2026-07-01T11:00:00Z'));
    assert.equal(L.kyivTime('2026-11-30', 1440), at('2026-11-30T22:00:00Z'));
    assert.equal(L.kyivDate(at('2026-11-30T22:30:00Z')), '2026-12-01');
    assert.equal(L.addDays('2026-12-31', 1), '2027-01-01');
  },
  'підписи часу'() {
    const now = at('2026-12-02T10:00:00+02:00');
    assert.equal(L.when(at('2026-12-02T14:00:00+02:00'), now), 'о 14:00');
    assert.equal(L.when(at('2026-12-02T11:00:00+02:00'), now), 'об 11:00');
    assert.equal(L.when(at('2026-12-03T11:30:00+02:00'), now), 'завтра об 11:30');
    assert.equal(L.when(at('2026-12-03T00:00:00+02:00'), now), 'о 24:00');
    assert.equal(L.when(at('2026-12-04T06:00:00+02:00'), now), 'пт 04.12 о 06:00');
    assert.deepEqual(L.durationParts(259), [[4, 'год'], [19, 'хв']]);
    assert.deepEqual(L.durationParts(120), [[2, 'год']]);
    assert.equal(L.fmtDay('2026-12-02'), 'Середа, 02.12');
  },
  'черги впорядковано як числа'() {
    assert.deepEqual(['10.1', '2.2', '2.1', '1.1'].sort(L.compareQueues), ['1.1', '2.1', '2.2', '10.1']);
    assert.deepEqual(['12', '2', '1'].sort(L.compareQueues), ['1', '2', '12']);
    assert.deepEqual(L.queuesIn({ days: [day('2026-12-02', { 2.1: [] }, { emergency: ['1.1'] })] }), ['1.1', '2.1']);
  },
  'стан черги'() {
    const status = (q, time) => L.statusAt(data, q, at(`2026-12-02T${time}:00+02:00`));
    assert.equal(status('3.1', '07:00').next.start, at('2026-12-02T08:00:00+02:00'));
    assert.deepEqual(status('3.1', '08:00'), { kind: 'off', until: at('2026-12-02T11:00:00+02:00'), then: null });
    assert.equal(status('3.1', '11:00').kind, 'on');
    assert.deepEqual(status('3.1', '19:00'), { kind: 'on', next: null });
    assert.equal(status('6.1', '10:00').then.maybe, true);
    assert.equal(status('6.1', '12:00').kind, 'maybe');
    assert.equal(status('7.1', '12:00').kind, 'gone');
    assert.equal(L.statusAt(data, '3.1', at('2026-12-03T12:00:00+02:00')).kind, 'unknown');
    assert.equal(L.statusAt(null, '3.1', 0).kind, 'unknown');
  },
  'екстрені відключення: графік не діє, попереджень немає'() {
    const now = at('2026-12-02T07:45:00+02:00');
    const alarm = { days: [day('2026-12-02', { 3.1: [[480, 660]], 3.2: [[480, 660]] }, { emergency: ['3.1'] })] };
    assert.equal(L.statusAt(alarm, '3.1', now).kind, 'emergency');
    assert.equal(L.dueNotifications(alarm, '3.1', {}, now).length, 0);
    assert.equal(L.dueNotifications(alarm, '3.2', {}, now).length, 1);
  },
  'відключення через північ зливаються'() {
    const night = { days: [day('2026-12-06', { 1.1: [[0, 120]] }), day('2026-12-05', { 1.1: [[1380, 1440]] })] };
    const list = L.outages(night, '1.1');
    assert.equal(list.length, 1);
    assert.equal(L.when(list[0].end, at('2026-12-05T23:30:00+02:00')), 'завтра о 02:00');
  },
  'попередження'() {
    const due = (q, time, opts) => L.dueNotifications(data, q, opts, at(`2026-12-02T${time}:00+02:00`));
    assert.deepEqual(due('3.1', '07:40'), [{ key: `warn:${at('2026-12-02T08:00:00+02:00')}`, title: 'через 20 хв відключення', body: 'Без світла з 08:00 до 11:00' }]);
    assert.equal(due('3.1', '07:40', { leadMin: 0 }).length, 0);
    assert.equal(due('3.1', '07:20').length, 0);
    assert.equal(due('3.1', '10:56', { notifyOn: true })[0].title, 'світло зʼявиться об 11:00');
    assert.equal(due('6.1', '10:56', { notifyOn: true }).length, 0); // далі «можливе», тож не обіцяємо світла
  },
  'новий, змінений графік і екстрені відключення'() {
    const today = '2026-12-02';
    const first = L.scheduleChanges(null, data, ['3.1'], today);
    assert.deepEqual(first.changes, []);

    const next = structuredClone(data);
    next.days.push(day('2026-12-03', { 3.1: [[480, 600]] }));
    const added = L.scheduleChanges(first.hashes, next, ['3.1'], today);
    assert.deepEqual(added.changes, [{ kind: 'new', date: '2026-12-03', queues: ['3.1'] }]);

    const moved = structuredClone(next);
    moved.days[1].queues['3.1'] = [[480, 660]];
    assert.equal(L.scheduleChanges(added.hashes, moved, ['3.1'], today).changes[0].kind, 'changed');
    // інше джерело може трохи відрізнятися: це не зміна графіка
    assert.deepEqual(L.scheduleChanges(added.hashes, { ...moved, source: 'b' }, ['3.1'], today).changes, []);
    // щойно додана черга теж не «змінена»
    assert.deepEqual(L.scheduleChanges(added.hashes, next, ['3.1', '6.1'], today).changes, []);

    const alarm = structuredClone(next);
    alarm.days[0] = day(today, {}, { emergency: ['3.1'] });
    const alarmed = L.scheduleChanges(added.hashes, alarm, ['3.1'], today);
    assert.deepEqual(alarmed.changes, [{ kind: 'emergency', date: today, queues: ['3.1'] }]);
    assert.deepEqual(L.scheduleChanges(alarmed.hashes, alarm, ['3.1'], today).changes, []);
    assert.equal(L.scheduleChanges(alarmed.hashes, next, ['3.1'], today).changes[0].kind, 'changed');
  },
  'опис дня'() {
    assert.equal(L.describeDay(data.days[0], ['6.1']), '6.1: 08:00–11:00, 11:00–15:00 (можливо)');
    assert.equal(L.describeDay(day('2026-12-02', { 1.1: [] }, { emergency: ['1.2'] }), ['1.1', '1.2']), '1.1: без відключень\n1.2: екстрені відключення, графік не діє');
  },
};

for (const [name, fn] of Object.entries(tests)) {
  fn();
  console.log('ok ', name);
}
