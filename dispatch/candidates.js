import { areas, fleet, plots, points, station, vehicles } from '../watershed/terrain.js';
import { itinerary } from '../watershed/pathfinder.js';
import { ensure, integer, selected } from './input.js';
import {
  bedCapacity, claimDemand, claimLedger, continuing, shortfall, subtractBeds, totals,
} from './quantities.js';

function timeRange(day, vehicle, from, travel) {
  const prior = Object.values(day.trips).filter(trip =>
    trip.vehicle === vehicle.id && continuing.has(trip.status));
  const blocked = prior.find(trip => trip.status !== 'reserved');
  if (blocked) return { reason: 'out', conflict: blocked.id };

  const load = 6;
  const rounds = travel.elapsed + load;
  const between = prior.toSorted((a, b) => a.slot - b.slot);
  let at = from;
  for (const trip of between) {
    if (at + rounds <= trip.slot) break;
    if (at < trip.until) at = trip.until;
  }
  return { at, end: at + rounds, load, rounds, conflict: at !== from ?
    between.find(trip => from < trip.until && trip.slot < from + rounds)?.id : undefined };
}

export function pickClaim(day, id) {
  ensure(typeof id === 'string' && Object.hasOwn(day.claims ?? {}, id), 'unknown', '找不到这条巡护申报', 404);
  return day.claims[id];
}

// 未重合的剩余苗床和已核定的共同保苗范围都可以继续预约。
export function claimPickable(claim) {
  return claim.status === 'declared' || claim.status === 'approved' || claim.status === 'remainder';
}

export function claimOptions(day) {
  const ledger = claimLedger(day);
  return Object.values(day.claims ?? {}).map(claim => {
    const row = ledger.get(claim.id);
    return {
      id: claim.id, plot: claim.plot, name: points[claim.plot].name, group: claim.group,
      beds: claim.beds, deadline: claim.deadline, status: claim.status,
      sources: claim.sources, demand: row.demand, delivered: row.delivered, loaded: row.loaded,
      reserved: row.reserved, pending: row.pending, open: row.open,
      spare: row.spare, over: row.over,
      eligible: claimPickable(claim) && row.open > 0,
    };
  });
}

export function quote(day, options, accounting = totals(day)) {
  const claim = options.claim ? pickClaim(day, options.claim) : null;
  const plot = selected(areas, claim ? claim.plot : options.plot, '地块');
  const vehicle = selected(fleet, options.vehicle, '车辆');
  const from = integer(options.from, '取水时段', day.now, 1440);
  const demand = claim ? accounting.byClaim[claim.id] : shortfall(plot, accounting);
  const plotOpen = shortfall(plot, accounting).open;
  // 未核定的疑似重合仍保留各自需求，但同一地块的总承诺不能越过本日需水。
  const capacity = Math.max(0, Math.min(demand.open, plotOpen, vehicle.tank, accounting.usable));
  const route = itinerary(plot, vehicle);
  const cutoff = claim ? Math.min(claim.deadline, station.close) : Math.min(plot.before, station.close);
  // 申报起送不越过这条申报尚缺的水；地块入口仍按地块起送线。
  const floor = Math.min(plot.minimum, demand.open);
  const common = { plot: plot.id, name: points[plot.id].name, vehicle: vehicle.id, claim: claim?.id ?? null,
    demand: claim ? { delivered: demand.delivered, loaded: demand.loaded, reserved: demand.reserved,
      pending: demand.pending, open: demand.open, demand: demand.demand } : demand,
    capacity, minimum: floor, cutoff };
  const withRoute = row => ({ ...row, route });
  const legs = route && { out: route.out.minutes, back: route.back.minutes };
  if (!route) return { ...common, reason: 'route' };
  if (!demand.open) return { ...common, reason: 'met' };
  if (capacity < common.minimum) return withRoute({ ...common, reason: 'water' });
  const range = timeRange(day, vehicle, from, route);
  if (range.reason) return withRoute({ ...common, ...range });
  if (range.at + range.load + route.out.minutes > cutoff || range.end > station.close) {
    return withRoute({ ...common, ...range, reason: 'late' });
  }
  return { ...common, ...range, legs, route, reason: null };
}

function targets(day) {
  const claimed = new Set(Object.values(day.claims ?? {}).map(claim => claim.plot));
  return [
    ...plots.filter(plot => !claimed.has(plot.id)).map(plot => ({ plot: plot.id, claim: null })),
    ...Object.values(day.claims ?? {}).filter(claimPickable)
      .map(claim => ({ plot: claim.plot, claim: claim.id })),
  ];
}

// 井边首屏只带候选比较所需的字段，路线细节留给路况图按需加载。
function wire(row) {
  return { plot: row.plot, name: row.name, vehicle: row.vehicle, claim: row.claim,
    minimum: row.minimum, capacity: row.capacity, cutoff: row.cutoff,
    at: row.at, end: row.end, conflict: row.conflict ?? null, reason: row.reason ?? null,
    legs: row.route ? [row.route.out.minutes, row.route.back.minutes] : null };
}

export function allocation(day, from = day.now) {
  integer(from, '取水时段', day.now, 1440);
  const accounting = totals(day);
  const candidates = targets(day).flatMap(target => vehicles.map(vehicle =>
    quote(day, { plot: target.plot, claim: target.claim, vehicle: vehicle.id, from }, accounting)));
  const choices = candidates.map(wire);
  const viable = candidates.filter(row => !row.reason).sort((a, b) =>
    areas[b.plot].dryness - areas[a.plot].dryness || a.at - b.at
    || b.capacity - a.capacity || a.end - b.end || a.vehicle.localeCompare(b.vehicle));
  return { revision: day.revision, from,
    recommendation: viable[0] ? wire(viable[0]) : null, choices };
}

export function authorizeReservation(day, raw) {
  const quoteAt = quote(day, { plot: raw.plot, claim: raw.claim, vehicle: raw.vehicle, from: raw.slot });
  ensure(!quoteAt.reason, quoteAt.reason, '该组合目前不可预约', 409, quoteAt);
  ensure(quoteAt.at === raw.slot, 'occupied', '车辆已在所选时间预约，查看建议取水时间', 409, quoteAt);
  integer(raw.liters, '预留水量', quoteAt.minimum, quoteAt.capacity);
  return quoteAt;
}

// ---- 巡护申报：只登记范围和截止时间，不占井水 ----

function cleanBeds(raw, plot) {
  ensure(Array.isArray(raw) && raw.length >= 1 && raw.length <= 4, 'beds', '请填写一至四段苗床');
  const capacity = bedCapacity(plot);
  const rows = raw.map(row => {
    ensure(row && typeof row === 'object', 'beds', '苗床范围不完整');
    const from = integer(row.from, '苗床起点', 1, capacity);
    const to = integer(row.to, '苗床终点', 1, capacity);
    ensure(from <= to, 'beds', '苗床起止颠倒');
    return { from, to };
  }).toSorted((a, b) => a.from - b.from);
  for (let i = 1; i < rows.length; i++) {
    ensure(rows[i].from > rows[i - 1].to, 'beds', '同一申报内的苗床不能重叠');
  }
  return rows;
}

export function declareClaim(day, raw) {
  const plot = selected(areas, raw.plot, '地块');
  const beds = cleanBeds(raw.beds, plot);
  const deadline = integer(raw.deadline, '保苗截止分钟', day.now, station.close);
  ensure(typeof raw.group === 'string' && raw.group.trim().length >= 2 && raw.group.trim().length <= 40
    && !/[\u0000-\u001f\u007f]/.test(raw.group), 'group', '请填写巡护组名（2 至 40 字）');
  const group = raw.group.trim();
  const twins = Object.values(day.claims ?? {}).filter(claim =>
    claim.plot === plot.id && claim.group === group && claim.status !== 'merged');
  ensure(!twins.length, 'claim', '该组对本片已有有效申报', 409, { claim: twins[0]?.id });
  day.claims ??= {};
  const id = 'C' + String(day.nextClaim ?? 1).padStart(3, '0');
  day.nextClaim = (day.nextClaim ?? 1) + 1;
  const claim = {
    id, plot: plot.id, beds, group, deadline, declaredAt: day.now, status: 'declared',
    sources: [], decisions: [],
  };
  day.claims[id] = claim;
  return { claim, amount: claimDemand(claim) };
}

// ---- 共同保苗核定：只处理确认重合的部分 ----

function sharedScope(raw, plot) {
  ensure(raw?.shared && Object.hasOwn(raw.shared, plot), 'scope',
    '请指出 ' + points[plot].name + ' 中两组共同保苗的苗床', 422);
  ensure(Array.isArray(raw.shared[plot]) && raw.shared[plot].length >= 1,
    'scope', '共同保苗范围不能为空', 422);
  return cleanBeds(raw.shared[plot], areas[plot]);
}

function compressBeds(list) {
  return list.toSorted((a, b) => a - b).reduce((rows, bed) => {
    const last = rows.at(-1);
    if (last && bed === last.to + 1) last.to = bed;
    else rows.push({ from: bed, to: bed });
    return rows;
  }, []);
}
// 共同保苗按相邻苗床等分，两组的实送范围不交叉。
function splitEven(beds, parts) {
  const list = [];
  for (const row of beds) for (let bed = row.from; bed <= row.to; bed++) list.push(bed);
  const out = Array.from({ length: parts }, () => []);
  const size = Math.floor(list.length / parts);
  const spare = list.length % parts;
  let at = 0;
  for (let index = 0; index < parts; index++) {
    const take = size + (index < spare ? 1 : 0);
    out[index] = compressBeds(list.slice(at, at + take));
    at += take;
  }
  return out;
}

export function verifyPlan(day, raw) {
  const left = pickClaim(day, raw.left);
  const right = pickClaim(day, raw.right);
  ensure(left.id !== right.id, 'claim', '核定需要两条不同的申报', 409);
  // 已核过一次的剩余苗床仍可与其他组再核，未确认的部分不会提前注销。
  for (const claim of [left, right]) {
    ensure(['declared', 'remainder'].includes(claim.status), 'claim',
      claim.group + ' 的申报已不在待核定状态', 409, { claim: claim.id });
  }
  ensure(left.plot === right.plot, 'claim',
    '两条申报不在同一地块，没有可核定的共同保苗范围', 409, { left: left.id, right: right.id });
  const extra = Object.keys(raw.shared ?? {}).filter(plot => plot !== left.plot);
  ensure(!extra.length, 'scope', '此次核定只涉及 ' + points[left.plot].name, 422);
  const shared = sharedScope(raw, left.plot);
  for (const claim of [left, right]) {
    ensure(shared.every(row => claim.beds.some(own => own.from <= row.from && own.to >= row.to)),
      'scope', '共同保苗范围须同时落在 ' + claim.group + ' 的申报内', 422, { claim: claim.id });
  }
  const parts = splitEven(shared, 2);
  const rounds = [{ plot: left.plot, shared, parts,
    keep: new Map([[left.id, parts[0]], [right.id, parts[1]]]) }];
  const remainder = new Map([[left.id, subtractBeds(left.beds, shared)],
    [right.id, subtractBeds(right.beds, shared)]]);
  return { left, right, rounds, remainder };
}

export function verifyClaims(day, raw) {
  const plan = verifyPlan(day, raw);
  const created = plan.rounds.map(round => {
    const id = 'C' + String(day.nextClaim ?? 1).padStart(3, '0');
    day.nextClaim = (day.nextClaim ?? 1) + 1;
    const parts = round.keep;
    const claim = {
      id, plot: round.plot, beds: [...parts.values()].flat(),
      group: plan.left.group + ' / ' + plan.right.group,
      deadline: Math.min(plan.left.deadline, plan.right.deadline),
      declaredAt: day.now, status: 'approved', sources: [plan.left.id, plan.right.id],
      decisions: [{ kind: 'verified', at: day.now, note: raw.note, shared: round.shared,
        parts: Object.fromEntries(parts) },
      { kind: 'declared', at: day.now, note: raw.note, beds: [...parts.values()].flat() }],
    };
    day.claims[id] = claim;
    return { id, plot: round.plot, shared: round.shared, parts: Object.fromEntries(parts) };
  });
  for (const [id, beds] of plan.remainder) {
    const claim = day.claims[id];
    claim.beds = beds;
    claim.status = beds.length ? 'remainder' : 'merged';
    claim.decisions.push({ kind: 'verified', at: day.now, note: raw.note,
      shared: plan.rounds.filter(row => row.plot === claim.plot).map(row => row.shared),
      into: created.map(row => row.id), kept: beds });
    if (!beds.length) claim.claimedAs = created.map(row => row.id);
  }
  return { plan, created };
}
