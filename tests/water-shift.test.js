import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { freshDay, record } from '../dispatch/shift.js';
import { claimDemand, totals, verifyAmounts } from '../dispatch/quantities.js';
import { claimRecord, deskSnapshot, evidenceCsv, historyPage, vehicleSnapshot } from '../dispatch/readout.js';
import { settlement } from '../dispatch/settlement.js';
import { register } from '../dispatch/register.js';

const reserve = { action:'reserve', plot:'N1', vehicle:'V1', slot:0, liters:200, note:'保留首趟' };
const act = (day, action, fields = {}) => record(day, {
  revision: day.revision, action, id:'T0001', note:'当班办理', ...fields,
}).day;
const book = (day = freshDay(), fields = {}) => record(day, {
  revision:day.revision, ...reserve, ...fields,
}).day;

test('预约、取水、部分实送、回井各自守恒并分开承诺和实物', () => {
  const empty = freshDay();
  const plan = book(empty);
  assert.equal(plan.revision, 1);
  assert.equal(plan.trips.T0001.liters, 200);
  assert.equal(plan.trips.T0001.until, 80);
  assert.equal(plan.trips.T0001.status, 'reserved');
  assert.equal(totals(empty).usable, 1320);
  assert.equal(totals(plan).stock, 1320);
  assert.equal(totals(plan).usable, 1120);
  assert.deepEqual(totals(plan).byPlot.N1, { delivered:0, promised:200 });
  const full = act(plan, 'draw', { at:3 });
  assert.equal(full.trips.T0001.drawnAt, 3);
  assert.equal(totals(full).stock, 1120);
  assert.equal(totals(full).reserved, 0);
  assert.equal(totals(full).onTruck, 200);
  assert.deepEqual(totals(full).byPlot.N1, { delivered:0, promised:200 });
  const delivered = act(full, 'deliver', { at:45, actual:160 });
  assert.equal(delivered.trips.T0001.deliveredAt, 45);
  assert.deepEqual(totals(delivered).byPlot.N1, { delivered:160, promised:0 });
  assert.equal(totals(delivered).onTruck, 40);
  assert.equal(deskSnapshot(delivered).plots[0].open, 300);
  assert.equal(totals(delivered).lost, 0);
  const end = act(delivered, 'settle', { at:75, back:35 });
  assert.equal(end.now, 75);
  assert.equal(end.events.length, 4);
  assert.equal(end.trips.T0001.returned, 35);
  assert.equal(end.trips.T0001.loss, 5);
  assert.equal(totals(end).ledgerWater, 1320);
  assert.deepEqual(deskSnapshot(end).figures, {
    stock:1155, usable:1155, reserved:0, cargo:0, delivered:160, lost:5, starting:1320,
  });
  assert.equal(vehicleSnapshot(end,'V1').trip, null);
  assert.deepEqual(end.events.map(row => row.amount), [200,200,160,35]);
  assert.deepEqual(end.events.map(row => row.available), [1120,1120,1120,1155]);
  assert.ok(end.events.every(row => row.accounted === 1320));
});

test('未取水可撤回，重复授权与非法动作不消耗需求', () => {
  const start = book();
  const missing = { action:'cancel', revision:1, id:'__proto__', at:0, note:'无效请求' };
  assert.throws(() => record(start, missing), { code:'trip' });
  assert.throws(() => act(start,'deliver',{ at:80, actual:100 }), { code:'phase' });
  assert.throws(() => act(start,'__proto__',{ at:0 }), { code:'action' });
  assert.throws(() => act(start,'draw',{ at:0, note:'\t无效' }), { code:'remark' });
  assert.throws(() => act(start,'draw',{ at:8 }), { code:'slot' });
  assert.throws(() => act(start,'cancel',{ at:0, revision:0 }), { code:'stale' });
  const cancelled = act(start,'cancel',{ at:6 });
  assert.equal(cancelled.trips.T0001.status, 'cancelled');
  assert.equal(totals(cancelled).usable, 1320);
  assert.equal(totals(cancelled).reserved, 0);
  assert.equal(totals(cancelled).byPlot.N1.promised, 0);
  assert.equal(cancelled.events.at(-1).amount, 200);
  assert.throws(() => act(cancelled,'draw',{ at:6 }), { code:'phase' });
  const again = book(cancelled, { slot:6 });
  assert.equal(again.trips.T0002.status, 'reserved');
  assert.equal(again.trips.T0001.status, 'cancelled');
  const statement = settlement(again,'T0001');
  assert.equal(statement.amounts.loaded, null);
  assert.equal(statement.cancelled.at, 6);
  assert.deepEqual(statement.findings.map(row => row.kind), ['released']);
});

test('时间、水量、重复办理和拒送沿同一趟校验', () => {
  const start = book(freshDay(),{ slot:20 });
  assert.throws(() => act(start,'draw',{ at:19 }), { code:'slot' });
  const full = act(start,'draw',{ at:26 });
  assert.equal(full.now, 26);
  assert.throws(() => act(full,'cancel',{ at:27 }), { code:'phase' });
  assert.throws(() => act(full,'draw',{ at:27 }), { code:'phase' });
  assert.throws(() => act(full,'deliver',{ at:54, actual:150 }), { code:'early' });
  assert.throws(() => act(full,'deliver',{ at:55, actual:201 }), { code:'number' });
  assert.throws(() => act(full,'deliver',{ at:55, actual:0.5 }), { code:'number' });
  const refused = act(full,'deliver',{ at:55, actual:0 });
  assert.equal(refused.trips.T0001.actual, 0);
  assert.equal(totals(refused).byPlot.N1.promised, 0);
  assert.equal(totals(refused).onTruck, 200);
  assert.equal(settlement(refused,'T0001').amounts.received, 0);
  assert.equal(settlement(refused,'T0001').amounts.returned, null);
  assert.throws(() => act(refused,'deliver',{ at:72, actual:200 }), { code:'phase' });
  assert.throws(() => act(refused,'settle',{ at:83, back:200 }), { code:'early' });
  assert.throws(() => act(refused,'settle',{ at:84, back:201 }), { code:'number' });
  const returned = act(refused,'settle',{ at:84, back:200 });
  assert.equal(totals(returned).stock, 1320);
  assert.equal(totals(returned).lost, 0);
  assert.equal(totals(returned).ledgerWater, 1320);
  assert.throws(() => act(returned,'settle',{ at:90, back:200 }), { code:'phase' });
});

test('过期预约仍占水，手机优先不显示过期的后续可执行窗口', () => {
  let day = book();
  day = book(day, { slot:80, plot:'N2', liters:140 });
  day = book(day, { slot:10, plot:'N3', vehicle:'V2', liters:200 });
  day = act(day,'draw',{ id:'T0003',at:12 });
  let truck = vehicleSnapshot(day,'V1');
  assert.equal(truck.expired, 1);
  assert.equal(truck.pending, 2);
  assert.equal(truck.trip.id, 'T0002');
  assert.equal(truck.trip.actions[0].from, 80);
  assert.equal(truck.trip.actions[0].to, 86);
  assert.equal(totals(day).reserved, 340);
  const statement = settlement(day,'T0001');
  assert.equal(statement.findings[0].kind, 'window');
  assert.equal(statement.checkpoints[1].actual, null);
  day = act(day,'cancel',{ id:'T0001',at:20 });
  truck = vehicleSnapshot(day,'V1');
  assert.equal(truck.pending, 1);
  assert.equal(truck.expired, 0);
  assert.equal(truck.trip.id, 'T0002');
  assert.equal(totals(day).reserved, 140);
});

test('同车顺延预约即使到点，也必须等待上趟实物回井', () => {
  let day = book();
  day = book(day, { slot:80, plot:'N2', liters:120 });
  day = act(day,'draw',{ at:3 });
  day = act(day,'deliver',{ at:58, actual:190 });
  assert.equal(vehicleSnapshot(day,'V1').trip.id, 'T0001');
  assert.throws(() => act(day,'draw',{ id:'T0002',at:80 }), { code:'occupied' });
  const waiting = settlement(day,'T0001');
  assert.equal(waiting.findings.find(row => row.kind === 'returning').kind, 'returning');
  day = act(day,'settle',{ at:87,back:10 });
  assert.equal(day.trips.T0001.status, 'closed');
  assert.equal(vehicleSnapshot(day,'V1').trip.actions.length, 0);
  assert.throws(() => act(day,'draw',{ id:'T0002',at:87 }), { code:'slot' });
  const set = settlement(day,'T0001');
  assert.equal(set.checkpoints[3].delay, 7);
  assert.equal(set.amounts.deficit, 10);
  assert.deepEqual(set.findings.map(row => row.kind), ['short','delay']);
});

test('带版本分页和 CSV 共同引用当时的范围，且说明可安全用于表格', () => {
  let day = book();
  day = act(day,'draw',{ at:0,note:'=清点"完成' });
  day = act(day,'deliver',{ at:30,actual:200 });
  day = act(day,'settle',{ at:60,back:0 });
  day = book(day,{ slot:60,plot:'N2',liters:100 });
  const first = historyPage(day,{ version:4,cursor:0,take:2,trip:'T0001' });
  assert.equal(first.next, 2);
  assert.equal(first.version, 4);
  assert.equal(first.trip, 'T0001');
  assert.deepEqual(first.events.map(row => row.seq), [1,2]);
  const second = historyPage(day,{ version:4,cursor:first.next,take:2,trip:'T0001' });
  assert.deepEqual(second.events.map(row => row.seq), [3,4]);
  assert.equal(second.next, null);
  assert.deepEqual(historyPage(day,{ version:4,cursor:4,take:2,trip:'T0002' }).events, []);
  assert.throws(() => historyPage(day,{ version:4,cursor:5,take:2 }), { code:'number' });
  assert.throws(() => historyPage(day,{ version:6,cursor:0,take:2 }), { code:'number' });
  assert.throws(() => historyPage(day,{ version:4,cursor:0,take:51 }), { code:'number' });
  assert.throws(() => historyPage(day,{ version:4,cursor:0,take:2,trip:'T0303' }), { code:'unknown' });
  const csv = evidenceCsv(day,{ version:4,trip:'T0001' });
  assert.ok(csv.startsWith('\ufeff"证据版本","4","办理范围","T0001"'));
  assert.ok(csv.includes('"\'=清点""完成"'));
  assert.ok(csv.includes('"4","T0001"'));
  assert.ok(!csv.includes('"T0002"'));
});

test('SQLite 重启仍能返回相同办理号的旧结果，竞争后记录只追加一次', async () => {
  const dir = await mkdtemp(join(tmpdir(),'ridge-water-'));
  const path = join(dir,'water.sqlite');
  try {
    const writer = register(path);
    const competitor = register(path);
    let initial;
    try {
      const request = { ...reserve,revision:0 };
      initial = writer.write('same-op-1',request);
      assert.equal(initial.replay, false);
      assert.equal(initial.receipt.revision, 1);
      assert.throws(() => competitor.write('old-candidate-2',{ ...request,plot:'N2' }), { code:'stale' });
      assert.throws(() => competitor.write('same-op-1',{ ...request,plot:'N2' }), { code:'reuse' });
      assert.throws(() => competitor.write('?',request), { code:'request' });
      const reply = competitor.write('actual-1',{ revision:1,action:'draw',id:'T0001',at:0,note:'实井取水' });
      assert.equal(reply.receipt.status,'loaded');
      assert.equal(writer.desk().revision,2);
      assert.equal(writer.round('V1').trip.cargo,200);
      assert.equal(writer.round('V2').trip,null);
    } finally {
      writer.close();
      competitor.close();
    }
    const reopened = register(path);
    try {
      const replay = reopened.write('same-op-1',{ revision:0,...reserve });
      assert.equal(replay.replay,true);
      assert.deepEqual(replay.receipt,initial.receipt);
      assert.equal(reopened.history({ cursor:0,take:20 }).events.length,2);
      assert.equal(reopened.history({ cursor:0,take:20 }).events[1].note,'实井取水');
      assert.equal(reopened.desk().figures.stock,1120);
    } finally { reopened.close(); }
  } finally { await rm(dir,{ recursive:true,force:true }); }
});

test('守恒校验会揭示独立修改井水而未记录任何交收', () => {
  const day = freshDay();
  day.stock--;
  assert.throws(() => verifyAmounts(day), /不守恒/);
  const plan = book();
  plan.trips.T0001.liters = 1400;
  assert.throws(() => verifyAmounts(plan), { code:'stock' });
});

const declare = (day, fields = {}) => record(day, {
  revision: day.revision, action:'declare', at: 0, plot:'N1', group:'北组',
  beds:[{ from:1, to:20 }], deadline:330, note:'巡护组申报', ...fields,
}).day;

test('巡护申报按苗床记需水，不占井水；核定只注销确认重合的苗床', () => {
  let day = freshDay();
  day = record(day, { revision:0, action:'declare', at:0, plot:'N1', group:'北组',
    beds:[{ from:1, to:20 }], deadline:330, note:'北组巡护' }).day;
  day = record(day, { revision:1, action:'declare', at:0, plot:'N1', group:'南组',
    beds:[{ from:10, to:30 }], deadline:300, note:'南组巡护' }).day;
  const declared = deskSnapshot(day);
  assert.equal(declared.claims.length, 2);
  assert.equal(declared.claims[0].demand, 200);
  assert.equal(declared.claims[1].demand, 210);
  assert.deepEqual(declared.claims[0].suspected, ['C002']);
  assert.equal(totals(day).stock, 1320);
  assert.equal(totals(day).reserved, 0);
  const plan = record(day, { revision:2, action:'verify', at:2, left:'C001', right:'C002',
    shared:{ N1:[{ from:10, to:20 }] }, note:'两组共同保苗' });
  const verified = plan.day;
  assert.deepEqual(plan.receipt.created.map(row => row.id), ['C003']);
  const created = verified.claims.C003;
  assert.equal(created.status, 'approved');
  assert.equal(claimDemand(created), 110);
  assert.deepEqual(created.sources, ['C001','C002']);
  assert.deepEqual(verified.claims.C001.beds, [{ from:1, to:9 }]);
  assert.deepEqual(verified.claims.C002.beds, [{ from:21, to:30 }]);
  assert.equal(claimDemand(verified.claims.C001), 90);
  assert.equal(claimDemand(verified.claims.C002), 100);
  assert.equal(verified.claims.C001.status, 'remainder');
  assert.equal(plan.receipt.created.length, 1);
  assert.equal(plan.receipt.decisions[1].open, 100);
  assert.equal(plan.receipt.created[0].parts.C001[0].from, 10);
});

test('没有第二组确认的疑似重合不做注销，单独一组仍按自己的截止时间办理', () => {
  let day = freshDay();
  day = record(day, { revision:0, action:'declare', at:0, plot:'N1', group:'北组',
    beds:[{ from:1, to:20 }], deadline:330, note:'北组巡护' }).day;
  day = record(day, { revision:1, action:'declare', at:0, plot:'N1', group:'南组',
    beds:[{ from:10, to:30 }], deadline:300, note:'南组巡护' }).day;
  assert.throws(() => record(day, { revision:2, action:'verify', at:2, left:'C001', right:'C002',
    shared:{ N1:[{ from:1, to:9 }] }, note:'只核一组' }), { code:'scope' });
  assert.throws(() => record(day, { revision:2, action:'verify', at:2, left:'C001', right:'C002',
    shared:{ N1:[{ from:10, to:20 }], N2:[{ from:1, to:4 }] }, note:'捎带没核的地块' }), { code:'scope' });
  assert.throws(() => record(day, { revision:2, action:'verify', at:2, left:'C001', right:'C002',
    shared:{ N1:[{ from:1, to:20 }] }, note:'核成整片' }), { code:'scope' });
  const untouched = record(day, { revision:2, action:'reserve', plot:'N1', claim:'C002', vehicle:'V1',
    slot:0, liters:210, note:'南组先约自己那片' }).day;
  assert.equal(untouched.trips.T0001.claim, 'C002');
  assert.equal(totals(untouched).byClaim.C001.open, 200);
  assert.equal(totals(untouched).byClaim.C002.open, 0);
});

test('出井后才核定：车手看到当前资格与可办实送，井边分开实际收水和可释放预留', () => {
  let day = freshDay();
  day = record(day, { revision:0, action:'declare', at:0, plot:'N1', group:'北组',
    beds:[{ from:1, to:20 }], deadline:330, note:'北组巡护' }).day;
  day = record(day, { revision:1, action:'declare', at:0, plot:'N1', group:'南组',
    beds:[{ from:10, to:30 }], deadline:300, note:'南组巡护' }).day;
  day = record(day, { revision:2, action:'reserve', claim:'C001', vehicle:'V1', slot:0, liters:200,
    note:'北组首趟' }).day;
  day = record(day, { revision:3, action:'draw', id:'T0001', at:3, note:'井口装水' }).day;
  assert.equal(vehicleSnapshot(day,'V1').trip.eligibility.open, 200);
  const late = record(day, { revision:4, action:'verify', at:5, left:'C001', right:'C002',
    shared:{ N1:[{ from:10, to:19 }] }, note:'出井后补核定' });
  day = late.day;
  const view = vehicleSnapshot(day,'V1').trip;
  assert.equal(view.claim, 'C001');
  assert.equal(view.eligibility.open, 200);
  assert.equal(view.actions[0].max, 200);
  assert.equal(view.actions[0].held, 200);
  const desk = deskSnapshot(day);
  const north = desk.claims.find(row => row.id === 'C001');
  assert.equal(north.demand, 100);
  assert.equal(north.loaded, 100);
  assert.equal(north.open, 0);
  assert.equal(desk.claims.find(row => row.id === 'C003').open, 0);
  assert.equal(desk.claims.find(row => row.id === 'C003').loaded, 100);
  assert.equal(desk.figures.usable, 1320 - 200);
  assert.throws(() => record(day, { revision:5, action:'deliver', id:'T0001', at:35, actual:201,
    note:'超过车载实物' }), { code:'number' });
  const partial = record(day, { revision:5, action:'deliver', id:'T0001', at:35, actual:120,
    note:'只能先浇一部分' }).day;
  assert.equal(totals(partial).byClaim.C001.delivered, 100);
  assert.equal(totals(partial).byClaim.C003.delivered, 20);
  assert.equal(totals(partial).byClaim.C003.open, 80);
  assert.equal(deskSnapshot(partial).figures.cargo, 80);
  assert.equal(vehicleSnapshot(partial,'V1').trip.actions[0].max, 80);
});

test('实际只浇一部分时，井边从处置和收水判断欠水，原申请人查得后续承诺与依据', () => {
  let day = freshDay();
  day = record(day, { revision:0, action:'declare', at:0, plot:'N1', group:'北组',
    beds:[{ from:1, to:20 }], deadline:330, note:'北组巡护' }).day;
  day = record(day, { revision:1, action:'declare', at:0, plot:'N1', group:'南组',
    beds:[{ from:10, to:30 }], deadline:300, note:'南组巡护' }).day;
  day = record(day, { revision:2, action:'verify', at:0, left:'C001', right:'C002',
    shared:{ N1:[{ from:10, to:20 }] }, note:'共同保苗十一床' }).day;
  assert.deepEqual(day.claims.C001.beds, [{ from:1, to:9 }]);
  day = record(day, { revision:3, action:'reserve', claim:'C003', vehicle:'V2', slot:0, liters:110,
    note:'共同保苗首趟' }).day;
  day = record(day, { revision:4, action:'draw', id:'T0001', at:3, note:'大车装水' }).day;
  day = record(day, { revision:5, action:'deliver', id:'T0001', at:50, actual:80,
    note:'只浇到一部分' }).day;
  assert.equal(totals(day).byClaim.C003.delivered, 80);
  const statement = settlement(day,'T0001');
  assert.equal(statement.claim.id, 'C003');
  assert.equal(statement.claim.demand, 110);
  assert.equal(statement.claim.delivered, 80);
  assert.equal(statement.claim.open, 30);
  assert.equal(statement.amounts.deficit, 30);
  const recordRows = claimRecord(day, ['C001','C002','C003']);
  const shared = recordRows.find(row => row.id === 'C003');
  assert.equal(shared.decisions[0].kind, 'verified');
  assert.deepEqual(shared.decisions[0].shared, [{ from:10, to:20 }]);
  assert.deepEqual(shared.sources, ['C001','C002']);
  const north = recordRows.find(row => row.id === 'C001');
  assert.deepEqual(north.beds, [{ from:1, to:9 }]);
  assert.equal(north.decisions[0].into[0], 'C003');
  assert.equal(shared.decisions[0].parts.C001[0].from, 10);
  assert.equal(settlement(day,'T0001').amounts.loaded, 110);
  assert.equal(totals(day).byClaim.C003.open, 30);
});

test('只核实部分范围时，未核对的疑似重合保持待办，可继续单独预约', () => {
  let day = freshDay();
  day = record(day, { revision:0, action:'declare', at:0, plot:'N1', group:'北组',
    beds:[{ from:1, to:20 }], deadline:330, note:'北组巡护' }).day;
  day = record(day, { revision:1, action:'declare', at:0, plot:'N1', group:'南组',
    beds:[{ from:10, to:30 }], deadline:300, note:'南组巡护' }).day;
  day = record(day, { revision:2, action:'declare', at:0, plot:'N2', group:'东组',
    beds:[{ from:1, to:10 }], deadline:425, note:'东组巡护' }).day;
  day = record(day, { revision:3, action:'reserve', claim:'C001', vehicle:'V1', slot:0, liters:200,
    note:'北组全床' }).day;
  day = record(day, { revision:4, action:'draw', id:'T0001', at:3, note:'井口装水' }).day;
  // 只核北梁十床，西坡的申报保持原需水和截止时间，不能顺手注销。
  day = record(day, { revision:5, action:'verify', at:5, left:'C001', right:'C002',
    shared:{ N1:[{ from:10, to:19 }] }, note:'只核北梁' }).day;
  const east = deskSnapshot(day).claims.find(row => row.id === 'C003');
  assert.equal(east.demand, 100);
  assert.equal(east.deadline, 425);
  assert.equal(east.status, 'declared');
  assert.equal(east.open, 100);
  const north = deskSnapshot(day).claims.find(row => row.id === 'C001');
  assert.equal(north.demand, 100);
  assert.equal(north.loaded, 100);
  assert.equal(deskSnapshot(day).claims.find(row => row.id === 'C004').loaded, 100);
  const eastBooked = record(day, { revision:6, action:'reserve', claim:'C003', vehicle:'V2',
    slot:120, liters:100, note:'东组自约' }).day;
  assert.equal(eastBooked.trips.T0002.claim, 'C003');
  assert.equal(totals(eastBooked).byClaim.C003.reserved, 100);
});

test('核定缩到整片重合时，出井多装的实物记入超量并随回井处置', () => {
  let day = freshDay();
  day = record(day, { revision:0, action:'declare', at:0, plot:'N1', group:'北组',
    beds:[{ from:1, to:20 }], deadline:330, note:'北组巡护' }).day;
  day = record(day, { revision:1, action:'declare', at:0, plot:'N1', group:'南组',
    beds:[{ from:1, to:30 }], deadline:300, note:'南组巡护' }).day;
  day = record(day, { revision:2, action:'reserve', claim:'C001', vehicle:'V1', slot:0, liters:200,
    note:'北组全床' }).day;
  day = record(day, { revision:3, action:'draw', id:'T0001', at:3, note:'井口装水' }).day;
  day = record(day, { revision:4, action:'verify', at:5, left:'C001', right:'C002',
    shared:{ N1:[{ from:1, to:20 }] }, note:'整片都是共同保苗' }).day;
  const rows = deskSnapshot(day).claims;
  const north = rows.find(row => row.id === 'C001');
  assert.equal(north.status, 'merged');
  assert.equal(north.demand, 0);
  // 二十床共同保苗，北组的 200 升全部落在核定范围内，南组剩余 21–30 床仍待办。
  const shared = rows.find(row => row.status === 'approved');
  assert.equal(shared.demand, 200);
  assert.equal(shared.loaded, 200);
  assert.equal(shared.open, 0);
  assert.equal(rows.find(row => row.id === 'C002').open, 100);
  const mobile = vehicleSnapshot(day, 'V1').trip;
  assert.equal(mobile.eligibility.pending, 200);
  assert.equal(mobile.actions[0].max, 200);
  assert.equal(mobile.eligibility.spare, 0);
  const partial = record(day, { revision:5, action:'deliver', id:'T0001', at:40, actual:120,
    note:'只浇一部分' }).day;
  assert.equal(totals(partial).byClaim[shared.id].delivered, 120);
  assert.equal(totals(partial).byClaim[shared.id].open, 80);
  assert.equal(deskSnapshot(partial).figures.cargo, 80);
  const settled = record(partial, { revision:6, action:'settle', id:'T0001', at:70, back:75,
    note:'余水回井' }).day;
  assert.equal(totals(settled).stock, 1320 - 120 - 5);
  assert.equal(totals(settled).lost, 5);
  assert.equal(totals(settled).ledgerWater, 1320);
});
