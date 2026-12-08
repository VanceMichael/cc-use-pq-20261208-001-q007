import type { Activation, Allocation, Availability, Bid, Direction, State } from '../model.js';
import { dayKey, get, overlaps, requireRule, SLOT, slots } from '../rules/input.js';
import { restrictionsFor } from '../intake/portfolio.js';

export interface Slice extends Activation {
  bid: string;
  direction: Direction;
}

export function acceptedSlices(state: State, exclude?: string): Slice[] {
  return Object.values(state.bids).flatMap(bid => {
    if (bid.id === exclude || bid.stage === 'released') return [];
    const dispatch = bid.dispatch ? state.dispatches[bid.dispatch] : undefined;
    const schedule = dispatch?.schedule ?? bid.allocations.map(row => ({
      allocation: row.id, resource: row.resource, site: row.site, powerW: row.powerW,
      from: bid.from, until: bid.until,
    }));
    return schedule.filter(section => section.from < section.until)
      .map(section => ({...section, direction: bid.program.direction, bid: bid.id}));
  });
}

export function dayEnergy(resource: string, day: number, slices: Slice[]): number {
  return slices.filter(row => row.resource === resource && Math.floor(row.from / 1440) === day)
    .reduce((total, row) => total + row.powerW * (row.until - row.from), 0);
}

export function availablePower(state: State, availability: Availability, bid: Pick<Bid, 'program'|'from'|'until'>,
    slices: Slice[]): {watts: number; reason?: string} {
  const resource = get(state.resources, availability.resource, '资源');
  const site = get(state.sites, resource.site, '站点');
  if (!resource.enabled || !resource.programs.includes(bid.program.id)) {
    return {watts: 0, reason: '资源未获此方案资格'};
  }
  if (bid.from < availability.from || bid.until > availability.until) {
    return {watts: 0, reason: '不在站点申报窗口'};
  }
  if (restrictionsFor(state, resource.id, bid).length) {
    return {watts: 0, reason: '有未消除的现场异常'};
  }
  const gap = resource.minRestSlots * SLOT;
  if (slices.some(row => row.resource === resource.id && overlaps(row, {from: bid.from - gap, until: bid.until + gap}))) {
    return {watts: 0, reason: '与已有承诺或恢复期重叠'};
  }
  const day = Math.floor(bid.from / 1440);
  const energy = availability.energyWm - dayEnergy(resource.id, day, slices);
  const direction = bid.program.direction;
  const cap = direction === 'reduce' ? site.reduceLimit : site.increaseLimit;
  const siteFree = slots(bid.from, bid.until).reduce((low, start) => {
    const claimed = slices.filter(row => row.site === site.id && row.direction === direction
      && row.from <= start && row.until > start).reduce((sum, row) => sum + row.powerW, 0);
    return Math.min(low, cap - claimed);
  }, cap);
  const available = direction === 'reduce' ? availability.reduceW : availability.increaseW;
  const watts = Math.max(0, Math.min(resource.rampW, available, siteFree, Math.floor(energy / (bid.until - bid.from))));
  return watts ? {watts} : {watts, reason: '站点或日预算已占满'};
}

export function confirmAllocations(state: State, bid: Bid, proposed: Array<Pick<Allocation, 'id'|'resource'|'powerW'>>,
    excluding?: string) {
  const installed = acceptedSlices(state, excluding);
  const seen = new Set<string>();
  const allocations: Allocation[] = [];
  let total = 0;
  for (const row of proposed) {
    requireRule(!seen.has(row.resource), 'resource_duplicated', '同一资源不能在一份承诺重复分配');
    seen.add(row.resource);
    const resource = get(state.resources, row.resource, '资源');
    const availability = get(state.availability, dayKey(resource.id, bid.from), '可用申报');
    const capacity = availablePower(state, availability, bid, installed);
    requireRule(capacity.watts >= row.powerW, 'capacity_unavailable',
      resource.id + ' 可承诺 ' + capacity.watts + ' W' + (capacity.reason ? '，' + capacity.reason : ''));
    const allocation = {...row, site: resource.site, availabilityRev: availability.rev};
    allocations.push(allocation);
    installed.push({
      direction: bid.program.direction, bid: bid.id, resource: row.resource, site: resource.site,
      allocation: row.id, from: bid.from, until: bid.until, powerW: row.powerW,
    });
    total += row.powerW;
  }
  requireRule(total === bid.targetW, 'target_mismatch', '分配功率须等于已报目标');
  return allocations;
}

export function capacityPreview(state: State, programId: string, window: {from: number; until: number}) {
  const program = get(state.programs, programId, '方案');
  const slices = acceptedSlices(state);
  const rows = Object.values(state.resources).map(row => {
    const available = state.availability[dayKey(row.id, window.from)];
    const capacity = available ? availablePower(state, available, {...window, program}, slices)
      : {watts: 0, reason: '当日无申报'};
    return {resource: row.id, site: row.site, ...capacity};
  });
  const bySite = Object.values(state.sites).map(site => ({
    site: site.id,
    independentSum: rows.filter(row => row.site === site.id).reduce((sum, row) => sum + row.watts, 0),
    ceiling: program.direction === 'reduce' ? site.reduceLimit : site.increaseLimit,
  }));
  return {program: program.id, ...window, rows, bySite};
}
