import { areas, fleet, points, station } from '../watershed/terrain.js';
import { authorizeReservation, claimOptions, declareClaim, verifyClaims } from './candidates.js';
import { actionNames, bedsText, claimLedger, continuing, tripEligibility, verifyAmounts } from './quantities.js';
import { ensure, integer, note, revision } from './input.js';

export function freshDay() {
  return { revision: 0, now: 0, stock: station.water, next: 1, nextClaim: 1,
    claims: {}, trips: {}, events: [] };
}

function runState(trip, needed) {
  ensure(trip.status === needed, 'phase', '本趟状态已变化，请核对办理顺序', 409, { current: trip.status });
}
function atTime(day, raw) {
  return integer(raw.at, '现场分钟', day.now, 1440);
}

const commands = {
  declare(day, raw) {
    atTime(day, raw);
    const { claim, amount } = declareClaim(day, raw);
    return { subject: claim, amount };
  },
  verify(day, raw) {
    atTime(day, raw);
    const { plan, created } = verifyClaims(day, raw);
    return { subject: plan.left, amount: 0, plan, created };
  },
  reserve(day, raw) {
    const options = authorizeReservation(day, raw);
    const id = 'T' + String(day.next++).padStart(4, '0');
    const trip = {
      id, plot: options.plot, claim: options.claim ?? null, vehicle: options.vehicle, liters: raw.liters,
      slot: options.at, until: options.end, route: options.route, loadMinutes: options.load,
      status: 'reserved', acceptedAt: day.now, at: day.now, drawnAt: null, deliveredAt: null,
      cargo: 0, actual: 0, returned: 0, loss: 0,
    };
    day.trips[id] = trip;
    return { subject: trip, amount: trip.liters };
  },
  cancel(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    trip.status = 'cancelled';
    return { subject: trip, amount: trip.liters };
  },
  draw(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    ensure(raw.at >= trip.slot && raw.at <= trip.slot + trip.loadMinutes,
      'slot', '未到取水窗口或预约已过时，需撤回再约', 409, { from: trip.slot, to: trip.slot + trip.loadMinutes });
    const busy = Object.values(day.trips).find(row => row.vehicle === trip.vehicle && row.id !== trip.id
      && continuing.has(row.status) && row.status !== 'reserved');
    ensure(!busy, 'occupied', '车辆仍承担上一趟补水', 409, { trip: busy?.id });
    ensure(day.stock >= trip.liters, 'stock', '井边实物不足', 409);
    const eligibility = tripEligibility(day, trip);
    ensure(eligibility.open >= trip.liters, 'claim',
      '核定后本趟申报只剩 ' + eligibility.open + ' 升可收，请由井边撤回后按新范围另约', 409, { eligibility });
    trip.drawnAt = raw.at;
    trip.cargo = trip.liters;
    day.stock -= trip.liters;
    trip.status = 'loaded';
    return { subject: trip, amount: trip.liters };
  },
  deliver(day, raw, trip) {
    runState(trip, 'loaded');
    const at = atTime(day, raw);
    const eligibility = tripEligibility(day, trip);
    const cap = Math.min(trip.cargo, eligibility.deliverable);
    const actual = integer(raw.actual, '交收水量', 0, cap);
    ensure(at >= trip.drawnAt + trip.route.out.minutes, 'early', '预计尚未到达地块', 409,
      { earliest: trip.drawnAt + trip.route.out.minutes });
    trip.status = 'delivered';
    trip.actual = actual;
    trip.cargo -= actual;
    trip.deliveredAt = at;
    return { subject: trip, amount: actual };
  },
  settle(day, raw, trip) {
    runState(trip, 'delivered');
    const at = atTime(day, raw);
    ensure(at >= trip.deliveredAt + trip.route.back.minutes, 'early', '预计尚未返回井口', 409,
      { earliest: trip.deliveredAt + trip.route.back.minutes });
    const back = integer(raw.back, '回井水量', 0, trip.cargo);
    trip.returned = back;
    trip.loss = trip.cargo - back;
    trip.status = 'closed';
    trip.cargo = 0;
    day.stock += back;
    return { subject: trip, amount: back };
  },
};

export function claimView(day, claimId) {
  const claim = day.claims?.[claimId];
  if (!claim) return null;
  const ledger = claimLedger(day);
  const row = ledger.get(claimId);
  return {
    id: claim.id, plot: claim.plot, name: points[claim.plot].name, group: claim.group,
    beds: claim.beds, status: claim.status, deadline: claim.deadline, sources: claim.sources ?? [],
    demand: row?.demand ?? 0, delivered: row?.delivered ?? 0, loaded: row?.loaded ?? 0,
    reserved: row?.reserved ?? 0, pending: row?.pending ?? 0, open: row?.open ?? 0,
    spare: row?.spare ?? 0, over: row?.over ?? 0,
  };
}

export function record(input, raw) {
  revision(raw.revision, input.revision);
  ensure(Object.hasOwn(commands, raw.action), 'action', '不支持这项办理', 404);
  const reason = note(raw.note);
  const claimActions = raw.action === 'declare' || raw.action === 'verify';
  const trip = raw.action === 'reserve' || claimActions ? undefined
    : Object.hasOwn(input.trips, raw.id) && input.trips[raw.id];
  ensure(raw.action === 'reserve' || claimActions || trip, 'trip', '找不到该趟补水任务', 404);

  const day = structuredClone(input);
  const outcome = commands[raw.action](day, raw, trip ? day.trips[trip.id] : undefined);
  day.revision++;
  day.now = raw.action === 'reserve' ? day.now : raw.at;
  const report = verifyAmounts(day);
  const subject = outcome.subject;
  const isTrip = Object.hasOwn(day.trips, subject.id);
  if (isTrip) subject.at = day.now;
  const event = {
    seq: day.revision, action: raw.action, label: actionNames[raw.action], at: day.now,
    trip: isTrip ? subject.id : null,
    claim: !isTrip ? subject.id : subject.claim ?? null,
    plot: points[subject.plot].name,
    vehicle: isTrip ? fleet[subject.vehicle].name : '井边',
    amount: outcome.amount, status: subject.status, note: reason,
    available: report.usable, inTransit: report.onTruck, accounted: report.ledgerWater,
    scope: raw.action === 'verify'
      ? Object.entries(raw.shared).map(([plot, beds]) => points[plot].name + ' ' + bedsText(beds)).join('；')
      : raw.action === 'declare' ? bedsText(subject.beds) : null,
    groups: raw.action === 'declare' ? subject.group
      : raw.action === 'verify' ? [outcome.plan.left.group, outcome.plan.right.group].join(' / ') : null,
  };
  day.events.push(event);
  const receipt = {
    revision: day.revision, id: subject.id, plot: areas[subject.plot].id,
    status: subject.status, event,
  };
  if (isTrip) {
    receipt.claim = subject.claim ? claimView(day, subject.claim) : null;
    receipt.eligibility = tripEligibility(day, subject);
  } else if (raw.action === 'verify') {
    receipt.created = outcome.created;
    receipt.decisions = [raw.left, raw.right].map(id => claimView(day, id));
    receipt.available = claimOptions(day).filter(row => row.eligible);
  } else {
    receipt.claim = claimView(day, subject.id);
  }
  return { day, receipt };
}
