// Опитує всі джерела наживо й показує, які області зараз працюють. Запуск: node tests/check_live.mjs
import { kyivHM } from '../docs/logic.js';
import { REGIONS, loadRegion } from '../docs/sources.js';

console.warn = (...args) => console.log('   !', args.map((a) => a?.message ?? a).join(' '));
const hours = (list) => list.map(([s, e, maybe]) => `${s / 60}-${e / 60}${maybe ? '?' : ''}`).join(' ') || 'без відключень';
const once = {};
let broken = 0;
console.log(`Зараз ${kyivHM(Date.now())} за Києвом`);
for (const region of REGIONS) {
  try {
    const data = await loadRegion(region, once);
    const days = data.days.map((d) => `${d.date}: ${d.emergency?.length ? `екстрені для ${d.emergency.length}` : `${Object.keys(d.queues).length} черг`}`);
    const [q, list] = Object.entries(data.days[0]?.queues ?? {})[0] ?? [];
    if (!days.length) broken++;
    console.log(`${days.length ? 'ok ' : '-- '} ${region.name} [${data.label}${data.backup ? ', запасне' : ''}] ${days.join('; ') || 'графіка немає'}${q ? ` | ${q}: ${hours(list)}` : ''}`);
    if (data.notice) console.log(`     «${data.notice.replace(/\s+/g, ' ')}»`);
  } catch (err) {
    broken++;
    console.log(`НІ  ${region.name}: ${err.message}`);
  }
}
console.log(broken ? `Без графіка: ${broken}` : 'Працюють усі області');
