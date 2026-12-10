import { fleet, locations, plots, points, roads, station, vehicles } from '../watershed/terrain.js';
import { integer, selected } from './input.js';
import { claimChain, claimLedger, continuing, overlappingClaims, phaseNames, shortfall, tripEligibility, totals } from './quantities.js';
import { claimOptions } from './candidates.js';

function dispatchView(trip) {
  const view = {
    id: trip.id, plot: trip.plot, plotName: points[trip.plot].name, claim: trip.claim ?? null,
    vehicle: trip.vehicle, display: fleet[trip.vehicle].name, phase: phaseNames[trip.status],
    liters: trip.liters, status: trip.status, slot: trip.slot, until: trip.until,
    actual: trip.actual, returned: trip.returned, loss: trip.loss, cargo: trip.cargo,
  };
  return view;
}

function actions(trip, day) {
  if (trip.status === 'reserved') {
    const from = Math.max(trip.slot, day.now);
    const to = trip.slot + trip.loadMinutes;
    return from <= to ? [{ id: 'draw', from, to, name: '井口取水' }] : [];
  }
  if (trip.status === 'loaded') {
    const eligible = tripEligibility(day, trip);
    return [{ id: 'deliver', from: Math.max(day.now, trip.drawnAt + trip.route.out.minutes),
      key: 'actual', min: 0, max: Math.min(trip.cargo, eligible.deliverable),
      held: trip.cargo, name: '确认实送' }];
  }
  return [{ id: 'settle', from: Math.max(day.now, trip.deliveredAt + trip.route.back.minutes),
    key: 'back', min: 0, max: trip.cargo, name: '结清回井' }];
}

// 手机端只拿本车这一趟以及这趟能覆盖的申报范围，不带全班账。
export function vehicleSnapshot(day, id) {
  const vehicle = selected(fleet, id, '车辆');
  const list = Object.values(day.trips).filter(row => row.vehicle === id && continuing.has(row.status));
  const active = list.find(row => row.status !== 'reserved');
  const queue = list.filter(row => row.status === 'reserved').sort((a,b) => a.slot - b.slot);
  const expired = queue.filter(row => row.slot + row.loadMinutes < day.now);
  const next = queue.find(row => row.slot + row.loadMinutes >= day.now) ?? expired[0];
  const trip = active ?? next;
  const eligible = trip ? tripEligibility(day, trip) : null;
  return {
    revision: day.revision, minute: day.now, id, vehicle: vehicle.name,
    pending: queue.length, expired: expired.length, title: station.title,
    trip: trip ? { ...dispatchView(trip), route: trip.route.names, actions: actions(trip, day),
      eligibility: eligible } : null,
  };
}

export function deskSnapshot(day) {
  const summary = totals(day);
  const claims = claimOptions(day);
  return {
    revision: day.revision, minute: day.now, title: station.title, close: station.close,
    figures: {
      stock: summary.stock, usable: summary.usable, reserved: summary.reserved, cargo: summary.onTruck,
      delivered: summary.delivered, lost: summary.lost, starting: summary.ledgerWater,
    },
    vehicles: vehicles.map(row => ({ id: row.id, name: row.name, tank: row.tank })),
    plots: plots.map(row => ({ ...row, name: points[row.id].name, ...shortfall(row, summary) })),
    claims: claims.map(row => ({ ...row, suspected: overlappingClaims(day, day.claims[row.id]) })),
    trips: Object.values(day.trips).map(dispatchView).reverse(),
  };
}

// 核定依据：按版本回看两条申报、共同保苗范围和据此形成的受益范围。
export function claimRecord(day, ids) {
  const ledger = claimLedger(day);
  return ids.flatMap(id => {
    const claim = day.claims?.[id];
    if (!claim) return [];
    const row = ledger.get(id);
    // 受益范围的原申报与继承申报都算这条依据的后续承诺。
    const chain = [...new Set([id, ...(claim.sources ?? []), ...claimChain(day, id)])];
    const trips = Object.values(day.trips).filter(trip => chain.includes(trip.claim)).map(trip => ({
      id: trip.id, claim: trip.claim, vehicle: trip.vehicle, status: trip.status, liters: trip.liters,
      actual: trip.actual, drawnAt: trip.drawnAt, deliveredAt: trip.deliveredAt,
    }));
    return [{
      ...claim, demand: row.demand, delivered: row.delivered, loaded: row.loaded,
      reserved: row.reserved, pending: row.pending, open: row.open,
      spare: row.spare, over: row.over, trips,
    }];
  });
}

export function mapSnapshot(day, id) {
  const trip = id ? selected(day.trips, id, '任务') : null;
  return {
    revision: day.revision, locations, roads,
    trip: trip && { ...dispatchView(trip), out: trip.route.out, back: trip.route.back },
    plotWater: totals(day).byPlot,
  };
}

export function historyPage(day, options) {
  const version = integer(options.version, '证据版本', 0, day.revision);
  const cursor = integer(options.cursor, '证据起止版本', 0, version);
  const take = integer(options.take, '查询条数', 1, 50);
  if (options.trip) selected(day.trips, options.trip, '任务');
  const matches = row => row.seq <= version && row.seq > cursor &&
    (!options.trip || row.trip === options.trip);
  const selectedRows = [];
  let next = null;
  for (const row of day.events) {
    if (!matches(row)) continue;
    if (selectedRows.length === take) {
      next = selectedRows.at(-1).seq;
      break;
    }
    selectedRows.push(row);
  }
  return { version, trip: options.trip || null, cursor, next, events: selectedRows };
}

function cell(value) {
  const raw = String(value ?? '');
  const text = typeof value === 'string' && /^\s*[+@=\-]/.test(raw) ? "'" + raw : raw;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function evidenceCsv(day, options) {
  const version = integer(options.version, '证据版本', 0, day.revision);
  if (options.trip) selected(day.trips, options.trip, '任务');
  const fields = ['seq','trip','claim','plot','vehicle','label','at','amount','available',
    'inTransit','accounted','scope','groups','note'];
  const rows = [
    ['证据版本', version, '办理范围', options.trip || '全班'],
    ['版本','任务','申报','地块','车辆','动作','现场分钟','水量（升）','可预约（升）','车载（升）',
      '总量（升）','核定范围','巡护组','说明'],
    ...day.events.filter(row => row.seq <= version && (!options.trip || row.trip === options.trip))
      .map(row => fields.map(field => row[field])),
  ];
  return '﻿' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
