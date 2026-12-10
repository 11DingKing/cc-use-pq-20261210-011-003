import { plots, station } from '../watershed/terrain.js';
import { ensure } from './input.js';

export const continuing = new Set(['reserved', 'loaded', 'delivered']);
export const phaseNames = {
  reserved: '已预约', loaded: '已取水', delivered: '已送达', closed: '已回井', cancelled: '已撤回',
};
export const actionNames = {
  reserve: '预约补水', cancel: '撤回预约', draw: '井口取水', deliver: '地块实送', settle: '车辆回井',
  declare: '巡护申报', verify: '共同保苗核定',
};

// 苗床按十升一格记账，申报才能按床核对两组重合的范围。
export const bedLiters = 10;

export function bedsCount(beds) {
  return beds.reduce((sum, row) => sum + row.to - row.from + 1, 0);
}
export function claimDemand(claim) {
  return bedsCount(claim.beds) * bedLiters;
}
export function bedCapacity(plot) {
  return plot.target / bedLiters;
}
export function bedsText(beds) {
  return beds.map(row => row.from === row.to ? String(row.from) : row.from + '–' + row.to).join('、');
}
export function bedsOverlap(one, two) {
  return one.some(a => two.some(b => a.from <= b.to && b.from <= a.to));
}
export function removeBeds(beds, from, to) {
  const kept = [];
  for (const row of beds) {
    if (to < row.from || from > row.to) { kept.push(row); continue; }
    if (row.from < from) kept.push({ from: row.from, to: from - 1 });
    if (row.to > to) kept.push({ from: to + 1, to: row.to });
  }
  return kept;
}
export function subtractBeds(beds, cut) {
  return cut.reduce((rows, row) => removeBeds(rows, row.from, row.to), beds);
}

export function claimSuccessors(day, id) {
  const found = [];
  const walk = root => {
    for (const claim of Object.values(day.claims ?? {})) {
      if ((claim.sources ?? []).includes(root) && !found.includes(claim.id)) {
        found.push(claim.id);
        walk(claim.id);
      }
    }
  };
  walk(id);
  return found;
}
export function claimChain(day, id) {
  return [id, ...claimSuccessors(day, id)];
}

// 每趟申报水的分摊顺序：已实送、已装实物、未取预约；本组剩余苗床优先，其次共同保苗。
// 超出本条申报需水的部分分成两类：已出井的实物（不可释放）和未取水的预留（可释放）。
export function claimLedger(day, { skipTrip } = {}) {
  const rows = new Map();
  for (const claim of Object.values(day.claims ?? {})) {
    rows.set(claim.id, {
      id: claim.id, plot: claim.plot, group: claim.group, status: claim.status,
      beds: claim.beds, deadline: claim.deadline, demand: claimDemand(claim),
      delivered: 0, loaded: 0, reserved: 0, over: 0, spare: 0,
      pending: 0, open: 0,
    });
  }
  const trips = Object.values(day.trips)
    .filter(trip => trip.claim && rows.has(trip.claim) && trip.status !== 'cancelled' && trip.id !== skipTrip)
    .toSorted((a, b) => a.id.localeCompare(b.id));
  const close = () => {
    for (const row of rows.values()) {
      row.pending = Math.max(0, row.demand - row.delivered);
      row.open = Math.max(0, row.demand - row.delivered - row.loaded - row.reserved);
    }
    return rows;
  };
  if (!trips.length) return close();
  const take = (chain, amount, bucket, overflow) => {
    let left = amount;
    for (const id of chain) {
      const row = rows.get(id);
      if (!row || left <= 0) continue;
      const free = Math.max(0, row.demand - row.delivered - row.loaded - row.reserved);
      const got = Math.min(free, left);
      row[bucket] += got;
      left -= got;
    }
    if (left > 0) rows.get(chain[0])[overflow] += left;
    return left;
  };
  for (const trip of trips.filter(row => row.status === 'delivered' || row.status === 'closed')) {
    take(claimChain(day, trip.claim), trip.actual, 'delivered', 'over');
  }
  for (const trip of trips.filter(row => row.status === 'loaded')) {
    take(claimChain(day, trip.claim), trip.liters, 'loaded', 'over');
  }
  for (const trip of trips.filter(row => row.status === 'reserved')) {
    take(claimChain(day, trip.claim), trip.liters, 'reserved', 'spare');
  }
  return close();
}

// 这一趟按核定后的申报范围还能取多少、送多少。
export function tripEligibility(day, trip) {
  if (!trip.claim) return { claim: null, claims: [], open: trip.liters, pending: trip.liters,
    deliverable: trip.cargo };
  const ledger = claimLedger(day, { skipTrip: trip.id });
  const claims = claimChain(day, trip.claim).map(id => ledger.get(id)).filter(Boolean).map(row => ({
    id: row.id, group: row.group, beds: row.beds, deadline: row.deadline, status: row.status,
    demand: row.demand, delivered: row.delivered, loaded: row.loaded, reserved: row.reserved,
    pending: row.pending, open: row.open,
  }));
  const open = claims.reduce((sum, row) => sum + row.open, 0);
  const pending = claims.reduce((sum, row) => sum + row.pending, 0);
  const chain = claimChain(day, trip.claim);
  const spare = chain.reduce((sum, id) => sum + (ledger.get(id)?.spare ?? 0), 0);
  const over = chain.reduce((sum, id) => sum + (ledger.get(id)?.over ?? 0), 0);
  // 本次送水只算这条申报链上还没有实送的部分；超出部分只能按原申报待井边处置。
  const deliverable = Math.max(0, Math.min(trip.cargo, pending));
  return {
    claim: trip.claim, claims, open, pending, deliverable, spare, over,
    surplus: Math.max(0, trip.cargo - deliverable),
  };
}

export function totals(day) {
  let reserved = 0;
  let onTruck = 0;
  let delivered = 0;
  let lost = 0;
  const area = Object.fromEntries(plots.map(row => [row.id, { promised: 0, delivered: 0 }]));
  for (const trip of Object.values(day.trips)) {
    const row = area[trip.plot];
    if (trip.status === 'reserved') {
      reserved += trip.liters;
      row.promised += trip.liters;
    }
    if (trip.status === 'loaded') row.promised += trip.liters;
    if (trip.status === 'loaded' || trip.status === 'delivered') onTruck += trip.cargo;
    row.delivered += trip.actual;
    delivered += trip.actual;
    lost += trip.loss;
  }
  const byClaim = {};
  for (const row of claimLedger(day).values()) byClaim[row.id] = row;
  return {
    stock: day.stock, usable: day.stock - reserved, reserved, onTruck,
    delivered, lost, ledgerWater: day.stock + onTruck + delivered + lost,
    byPlot: area, byClaim,
  };
}

export function verifyAmounts(day) {
  const summary = totals(day);
  ensure(summary.usable >= 0, 'stock', '井水不足以履行已有预约', 409);
  if (summary.ledgerWater !== station.water) throw new Error('井水、在途、实送与损耗不守恒');
  const claims = Object.values(day.claims ?? {});
  for (const claim of claims) {
    const row = summary.byClaim[claim.id];
    // 核定缩小范围后，未取水的原预约多出部分记入 spare（可释放预留），
    // 已装实物多出部分记入 over（待井边处置）；两者都还在原申报名下，不另立需求。
    if (row.delivered > row.demand) throw new Error('实送超出核定范围');
  }
  for (const plot of plots) {
    const row = summary.byPlot[plot.id];
    const own = claims.filter(claim => claim.plot === plot.id);
    const demand = own.length ? own.reduce((sum, claim) => sum + claimDemand(claim), 0) : plot.target;
    const over = own.reduce((sum, claim) => sum + (summary.byClaim[claim.id]?.over ?? 0), 0);
    // 已经出井的实物不计入可注销的需求，只能按超量在井边处置。
    if (row.delivered < 0 || row.promised + row.delivered > demand + over) {
      throw new Error('地块实送和承诺超出本日需水');
    }
  }
  return summary;
}

export function shortfall(plot, project) {
  const row = project.byPlot[plot.id];
  return { ...row, open: plot.target - row.promised - row.delivered };
}

export function overlappingClaims(day, claim) {
  return Object.values(day.claims ?? {})
    .filter(other => other.id !== claim.id && other.plot === claim.plot
      && other.status !== 'merged' && bedsOverlap(other.beds, claim.beds))
    .map(other => other.id).sort();
}
