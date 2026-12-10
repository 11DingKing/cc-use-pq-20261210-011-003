import { anchor, box, h, status, table, text, time } from './dom.js';
import { load } from './transport.js';
import { bedsText, claimWord } from './beds.js';

const asTime = value => value === null ? '—' : time(value);
const liters = value => value === null ? '—' : value + ' 升';
function deviation(value) {
  if (value === null) return '—';
  if (value === 0) return '如期';
  return (value < 0 ? '提早 ' : '推迟 ') + Math.abs(value) + ' 分钟';
}
function checkpointTable(data) {
  return table('预约与实际办理', ['动作', '承诺时间', '实际时间', '差值', '办理量', '说明'],
    data.checkpoints.map(step => [
      step.label, asTime(step.target), asTime(step.actual), deviation(step.delay),
      liters(step.amount), step.note ?? '—',
    ]));
}
const amount = value => value === null ? '—' : value + ' 升';

function waterRows(data) {
  const labels = [
    ['requested','预约水量'], ['loaded','实取'], ['received','实送'], ['returned','回井'],
    ['lost','损耗'], ['onTruck','尚在车载'], ['deficit','未达到预约'],
  ];
  return h('dl', { class: 'totals' }, labels.map(([id,name]) =>
    h('div', {}, h('dt', {}, name), h('dd', {}, liters(data.amounts[id])))));
}

export async function show(main, signal) {
  const id = new URLSearchParams(location.search).get('trip') ?? '';
  const data = await load('settlement?trip=' + encodeURIComponent(id), signal);
  if (signal.aborted) return;
  const params = new URLSearchParams({ trip: data.id, version: data.revision });
  const findings = data.findings.map(row => status(row.text, row.kind !== 'released'));
  const claim = data.claim;
  const claimBox = claim ? box(h('h2', {}, '核定范围与承诺'),
    table('本趟申报范围', ['申报', '巡护组', '苗床', '截止', '状态', '需求', '已实送', '已装/在途', '待取预留'],
      [[claim.id, claim.group, bedsText(claim.beds), time(claim.deadline), claimWord(claim.status),
        amount(claim.demand), amount(claim.delivered), amount(claim.loaded), amount(claim.reserved)]]),
    text('按当前收水资格可办实送 ' + amount(claim.deliverable) + '，核定范围还剩 '
      + amount(claim.open) + ' 待收，另有 ' + amount(claim.spare) + ' 未取水预留可由井边释放。'),
    h('div', { class: 'actions' }, anchor('/claims?claims=' + encodeURIComponent(claim.id), '查看核定依据'))) : null;
  main.replaceChildren(h('h1', {}, '趟次结算 ' + data.id),
    box(h('p', {}, data.plot + ' · ' + data.vehicle + ' · ' + data.actualPhase),
      text(data.route.join(' → ')), waterRows(data), findings),
    claimBox,
    box(checkpointTable(data), data.cancelled ? text('撤回于 ' + time(data.cancelled.at)
      + ' · ' + data.cancelled.note) : null),
    h('div', { class: 'actions' }, anchor('/history?' + params, '查看同版本原据'),
      anchor('/api/water.csv?' + params, '下载同版本 CSV'), anchor('/', '返回井边调度')));
}
