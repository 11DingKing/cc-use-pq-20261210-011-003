import { anchor, box, h, status, table, text, time } from './dom.js';
import { load } from './transport.js';
import { bedsText, claimWord, tripWord } from './beds.js';

function promiseRows(claims) {
  return claims.flatMap(claim => (claim.trips ?? []).map(trip => [
    trip.claim ?? claim.id, trip.id, tripWord(trip.status), amount(trip.liters), amount(trip.actual),
    trip.drawnAt === null ? '—' : time(trip.drawnAt),
    trip.deliveredAt === null ? '—' : time(trip.deliveredAt),
  ]));
}

function amount(value) {
  return value === null || value === undefined ? '—' : value + ' 升';
}

function basisRows(claims) {
  return claims.flatMap(claim => claim.decisions.map(row => [
    claim.id, claim.group, bedsText(claim.beds), claimWord(claim.status),
    time(row.at), { verified: '核定共同保苗', declared: '巡护申报', reserve: '预约补水',
      draw: '井口取水', deliver: '地块实送', settle: '车辆回井', cancel: '撤回预约' }[row.kind] ?? row.kind,
    row.shared ? bedsText(row.shared.flat()) : row.beds ? bedsText(row.beds) : '—',
    row.into?.join('、') ?? '—', row.note ?? '—',
  ]));
}

export async function show(main, signal) {
  const params = new URLSearchParams(location.search);
  const ids = (params.get('claims') ?? '').split(',').filter(Boolean);
  const data = await load('claims?' + new URLSearchParams({ claims: ids.join(',') }), signal);
  if (signal.aborted) return;
  const head = table('申报与受益范围', ['申报', '巡护组', '保苗苗床', '状态', '截止', '需求', '已实送', '待办'],
    data.claims.map(claim => [claim.id, claim.group, bedsText(claim.beds), claimWord(claim.status),
      time(claim.deadline), amount(claim.demand), amount(claim.delivered), amount(claim.pending)]));
  const promises = promiseRows(data.claims);
  const sources = data.claims.flatMap(claim => claim.sources ?? []).filter(id => !ids.includes(id));
  const basis = text('依据版本第 ' + data.version + ' 版，与井边首屏的受益范围一致。');
  main.replaceChildren(...[h('h1', {}, '核定依据'),
    box(h('p', {}, '按此版本核对共同保苗的受益范围与实际水量。'), basis, head),
    promises.length ? box(h('p', {}, '这条申报及其受益范围的后续承诺：'),
      table('后续承诺', ['申报', '任务', '状态', '预约', '实送', '取水', '送达'], promises)) : null,
    box(table('申报与核定经过', ['申报', '巡护组', '当前苗床', '状态', '时间', '依据', '共同保苗', '并入受益', '说明'],
      basisRows(data.claims))),
    sources.length ? box(h('p', {}, '本次核定引用原申报：'),
      h('div', { class: 'actions' }, sources.map(id => anchor('/claims?claims=' + encodeURIComponent(id), id)))) : null,
    h('div', { class: 'actions' }, anchor('/history?version=' + data.version, '查看同版本班次证据'),
      anchor('/', '返回井边调度'))].filter(Boolean));
}
