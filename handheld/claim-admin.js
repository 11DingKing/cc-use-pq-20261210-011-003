import { box, button, field, h, number, select, status, submit, text } from './dom.js';
import { send } from './transport.js';
import { bedsText } from './beds.js';

export function declarations(info, reload, signal) {
  const plot = select('plot', info.plots.map(row => [row.id, row.name]));
  const group = h('input', { name: 'group', maxlength: 40, required: true });
  const first = number('from', 1, 1, 1000);
  const last = number('to', 1, 1, 1000);
  const deadline = number('deadline', info.close, info.minute, 1440);
  const ask = h('input', { name: 'note', maxlength: 100, required: true });
  const go = button('登记申报', 'submit');
  const feedback = h('div');
  const form = h('form', {},
    h('div', { class: 'field-grid' }, field('地块', plot), field('巡护组', group),
      field('起始苗床', first), field('终止苗床', last), field('保苗截止分钟', deadline),
      field('申报说明', ask)), go, feedback);
  submit(form, go, async data => {
    try {
      await send({ action: 'declare', revision: info.revision, at: info.minute,
        plot: data.get('plot'), group: data.get('group'),
        beds: [{ from: Number(data.get('from')), to: Number(data.get('to')) }],
        deadline: Number(data.get('deadline')), note: data.get('note') });
      if (!signal.aborted) await reload('巡护申报已登记，等待与另一组核实共同保苗范围。');
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    }
  });
  return box(h('h2', {}, '巡护配水申报'), form);
}

export function verification(info, reload, signal) {
  const waiting = info.claims.filter(row => row.status === 'declared' || row.status === 'remainder');
  if (waiting.length < 2) {
    return box(h('h2', {}, '共同保苗核定'),
      text('待核定的申报不足两条。核实两组申报中共同保苗的苗床后，只注销确认重合的部分。'));
  }
  const pick = (name, skip) => select(name, waiting.filter(row => row.id !== skip)
    .map(row => [row.id, row.id + ' · ' + row.group + ' · ' + row.name]));
  const left = pick('left');
  const right = pick('right', left.value);
  const scope = h('div');
  const feedback = h('div');
  const at = number('at', info.minute, info.minute, 1440);
  const ask = h('input', { name: 'note', maxlength: 100, required: true });
  const go = button('确认核定', 'submit');

  function involvedClaims() {
    return info.claims.filter(row => [left.value, right.value].includes(row.id));
  }
  function involved() {
    const rows = involvedClaims();
    return [...new Set(rows.map(row => row.plot))].map(id => ({
      id, name: rows.find(row => row.plot === id).name,
    }));
  }
  function render() {
    const choices = waiting.filter(row => row.id !== left.value);
    const kept = choices.some(row => row.id === right.value);
    right.replaceChildren(...choices.map(row => h('option', { value: row.id },
      row.id + ' · ' + row.group + ' · ' + row.name)));
    right.value = kept ? right.value : choices[0]?.id ?? '';
    scope.replaceChildren(...involved().map(plot => h('fieldset', { 'data-plot': plot.id },
      h('legend', {}, plot.name + ' 共同保苗苗床'),
      h('p', { class: 'minor' }, involvedClaims().filter(row => row.plot === plot.id)
        .map(row => row.id + ' 报 ' + bedsText(row.beds)).join(' · ')),
      h('div', { class: 'field-grid' }, field('起点', number('from-' + plot.id, 1, 1, 1000)),
        field('终点', number('to-' + plot.id, 1, 1, 1000))))));
  }
  left.addEventListener('change', render);
  right.addEventListener('change', render);
  render();
  const form = h('form', {}, h('div', { class: 'field-grid' }, field('申报之一', left), field('申报之二', right),
    field('核定分钟', at), field('核定说明', ask)), scope, go, feedback);
  submit(form, go, async data => {
    const shared = Object.fromEntries(involved().map(plot => [plot.id,
      [{ from: Number(data.get('from-' + plot.id)), to: Number(data.get('to-' + plot.id)) }]]));
    try {
      const result = await send({ action: 'verify', revision: info.revision, at: Number(data.get('at')),
        left: data.get('left'), right: data.get('right'), shared, note: data.get('note') });
      const created = result.body.created.map(row => row.id).join('、');
      if (!signal.aborted) await reload('共同保苗核定完成，受益申报 ' + created
        + '，其余苗床保留各自需水和截止时间。');
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    }
  });
  return box(h('h2', {}, '共同保苗核定'),
    text('只注销两组都确认重合的苗床；未重合部分仍按各自申报的需水和截止时间办理。'), form);
}

