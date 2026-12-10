import { anchor, box, button, field, h, number, status, submit, table, text, time } from './dom.js';
import { api, send } from './transport.js';
import { bedsText, claimWord, liters } from './beds.js';

function actionForm(snapshot, step, submitAction) {
  const timeBox = number('at', step.from, step.from, step.to ?? 1440);
  const remark = h('input', { name: 'note', maxlength: 100, required: true });
  const amount = step.key ? number('liters', step.max, step.min ?? 0, step.max) : null;
  const go = button(step.name, 'submit');
  const form = h('form', {},
    field('现场分钟', timeBox),
    amount && field(step.key === 'actual' ? '实送升数' : '回井升数', amount),
    field('办理说明', remark), go);
  submit(form, go, data => submitAction({
    action: step.id, revision: snapshot.revision, id: snapshot.trip.id,
    at: Number(data.get('at')), note: data.get('note'),
    ...(step.key ? { [step.key]: Number(data.get('liters')) } : {}),
  }));
  return form;
}

// 取水后资格可能随井边核定变化：已装实物与还能释放的预留分开显示。
function claimBox(trip) {
  const rows = trip.eligibility?.claims ?? [];
  if (!trip.claim) return null;
  const head = table('本趟核定范围', ['申报', '巡护组', '苗床', '截止', '状态', '需求', '已实送', '已装/在途', '待取预留'],
    rows.map(row => [row.id, row.group, bedsText(row.beds), time(row.deadline), claimWord(row.status),
      liters(row.demand), liters(row.delivered), liters(row.loaded), liters(row.reserved)]));
  const step = trip.actions[0];
  if (trip.status === 'reserved') {
    // 尚未出井时只谈预留：核定缩小的部分可释放，不能借机多装。
    const take = Math.min(trip.liters, trip.eligibility.pending);
    const release = Math.max(0, trip.liters - take);
    return box(h('h2', {}, '核定范围与收水资格'), head,
      h('dl', { class: 'inline' }, [
        ['本趟预留', liters(trip.liters)],
        ['核定后可收', liters(take)],
        ['可释放预留', liters(release)],
      ].map(([name, value]) => h('div', {}, h('dt', {}, name), h('dd', {}, value)))),
      release > 0
        ? status('核定范围已缩小 ' + liters(release) + '，请由井边撤回后按新范围另约。', true)
        : text('取水后井边会按实际收水核减待办。'));
  }
  const held = step?.held ?? trip.cargo;
  const canSend = step?.max ?? Math.min(trip.cargo, trip.eligibility.deliverable);
  const beyond = Math.max(0, held - trip.eligibility.pending);
  return box(h('h2', {}, '核定范围与收水资格'), head,
    h('dl', { class: 'inline' }, [
      ['本趟已装实物', liters(held)],
      ['当前收水资格', liters(trip.eligibility.pending)],
      ['能办的实送', liters(canSend)],
      ['已装但核定范围外', liters(beyond)],
      ['还能释放的预留', liters(trip.eligibility.spare ?? 0)],
    ].map(([name, value]) => h('div', {}, h('dt', {}, name), h('dd', {}, value)))),
    text(beyond > 0
      ? '本趟多装 ' + liters(beyond) + ' 不在当前核定范围，回井前不得改作其他申报。'
      : '本趟可送量按当前核定范围封顶，未取水的预留仍可由井边释放。'));
}

function tripCard(snapshot, submitAction) {
  const trip = snapshot.trip;
  if (!trip) return box(h('h2', {}, '暂无待办'), h('p', {}, '井边完成预约后会在此显示。'));
  return box(h('h2', {}, trip.plotName), h('p', { class: 'phase' }, trip.phase + ' · ' + trip.id),
    h('dl', { class: 'inline' }, [
      ['预约', trip.liters + ' 升'], ['车载', trip.cargo + ' 升'], ['实送', trip.actual + ' 升'], ['取水窗口', time(trip.slot)],
    ].map(([name, value]) => h('div', {}, h('dt', {}, name), h('dd', {}, value)))),
    h('p', { class: 'minor' }, trip.route.join(' → ')),
    claimBox(trip),
    trip.actions[0]?.to !== undefined && h('p', { class: 'minor' },
      '本趟可从 ' + time(trip.actions[0].from) + ' 取水，最迟 ' + time(trip.actions[0].to) + '。'),
    trip.actions.length ? actionForm(snapshot, trip.actions[0], submitAction)
      : status('取水窗口已过，请由井边撤回后另约。', true));
}

export async function mobile(main, vehicle, signal) {
  const region = h('div', { class: 'mobile' });
  const messages = h('div', { 'aria-live': 'polite' });
  const reload = button('读取最新任务');
  const work = h('div');
  const heading = h('h1', {}, '车辆任务');
  const connection = h('p', { class: 'minor' });
  let snapshot;
  let tag;
  let pending;
  let busy = false;

  function paint() {
    heading.textContent = snapshot?.vehicle ?? '车辆任务';
    work.replaceChildren(snapshot ? tripCard(snapshot, submitAction) : null);
    region.dataset.revision = String(snapshot?.revision ?? '');
    connection.textContent = snapshot
      ? '井边记录至 ' + time(snapshot.minute) + ' · 本车预约 ' + snapshot.pending + ' 趟' + (snapshot.expired ? ' · 过期 ' + snapshot.expired + ' 趟' : '') : '';
  }

  async function refresh(force = false) {
    const result = await api('vehicle/' + encodeURIComponent(vehicle), {
      signal, headers: !force && tag ? { 'If-None-Match': tag } : {},
    });
    if (signal.aborted) return;
    if (result.body) {
      snapshot = result.body;
      tag = result.tag;
      paint();
    }
  }

  function retryControl() {
    const resend = button('重试刚才办理');
    resend.addEventListener('click', retry);
    return resend;
  }

  function pendingMessage(message) {
    messages.replaceChildren(status(message, true), pending ? retryControl() : null);
    if (pending) work.querySelector('button[type=submit]')?.setAttribute('aria-disabled', 'true');
  }

  function allowNewRequest() {
    const input = work.querySelector('button[type=submit]');
    if (input) input.removeAttribute('aria-disabled');
  }

  async function transmit() {
    const current = pending;
    const reply = await send(current.body, current.operation);
    pending = undefined;
    messages.replaceChildren(status('已登记 ' + reply.body.id + ' 第 ' + reply.body.revision + ' 版。'));
    await refresh(true);
  }

  async function retry() {
    if (busy || !pending) return;
    busy = true;
    try { await transmit(); }
    catch (err) { failed(err); }
    finally { busy = false; }
  }

  function failed(err) {
    if (signal.aborted) return;
    const retryable = err instanceof TypeError && pending;
    if (!retryable) pending = undefined;
    pendingMessage(retryable ? '连接中断，可能尚未收到回执。可重试同一笔办理。' : err.message);
    if (!retryable) allowNewRequest();
  }

  async function submitAction(body) {
    if (busy || pending) return;
    pending = { body, operation: crypto.randomUUID() };
    await retry();
  }

  reload.addEventListener('click', async () => {
    if (busy) return;
    reload.disabled = true;
    try {
      await refresh(true);
      if (pending) {
        pendingMessage('已核对最新井边任务，仍可重试先前的办理并查询原回执。');
      } else {
        messages.replaceChildren(status('已核对井边任务。'));
      }
    } catch (err) {
      if (!signal.aborted) pendingMessage('当前无法连接井边，请恢复网络后再读取。');
    } finally { reload.disabled = false; }
  });
  main.replaceChildren(region);
  region.append(heading, connection, messages, work, h('div', { class: 'actions' }, reload, anchor('/', '井边调度')));
  try { await refresh(); }
  catch (err) {
    if (!signal.aborted) messages.replaceChildren(status(err.message, true));
  }
}
