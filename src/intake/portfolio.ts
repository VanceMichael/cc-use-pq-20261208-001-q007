import type { Actor, Availability, Program, Resource, Site, State } from '../model.js';
import {
  bool, choice, dayKey, DAY, fields, get, int, interval, key, list, overlaps,
  permit, requireRule, revision, sitePermit, str, unused,
} from '../rules/input.js';

export function registerSite(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'id', 'name', 'reduceLimit', 'increaseLimit', 'circuit');
  const id = key(data.id, '站点');
  unused(state.sites, id);
  const value: Site = {
    id, name: str(data.name, '站名'), circuit: key(data.circuit, '片区'),
    reduceLimit: int(data.reduceLimit, '削减上限', 1, 5_000_000),
    increaseLimit: int(data.increaseLimit, '增用上限', 1, 5_000_000),
  };
  state.sites[id] = value;
  return value;
}

export function configureProgram(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'id', 'name', 'direction', 'unitCentsPerKwh', 'penaltyCentsPerKwh',
    'toleranceW', 'graceMinutes', 'revision');
  const id = key(data.id, '方案');
  const old = state.programs[id];
  revision(data.revision, old?.revision ?? 0);
  const value: Program = {
    id, name: str(data.name, '方案名'),
    direction: choice(data.direction, '调节方向', ['reduce','increase']),
    unitCentsPerKwh: int(data.unitCentsPerKwh, '履约单价', 1, 50_000),
    penaltyCentsPerKwh: int(data.penaltyCentsPerKwh, '缺额单价', 0, 50_000),
    toleranceW: int(data.toleranceW, '容差', 0, 50_000),
    graceMinutes: int(data.graceMinutes, '补报等待分钟', 0, DAY),
    revision: (old?.revision ?? 0) + 1,
  };
  state.programs[id] = value;
  return value;
}

function contractedPrograms(state: State, value: unknown): string[] {
  const programs = list(value, '可参加方案').map(raw => key(raw, '方案'));
  requireRule(new Set(programs).size === programs.length, 'duplicate_program', '方案不能重复');
  for (const id of programs) get(state.programs, id, '方案');
  return programs.sort();
}

export function registerResource(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'id', 'name', 'site', 'kind', 'rampW', 'minRestSlots', 'programs');
  const id = key(data.id, '资源');
  unused(state.resources, id);
  const site = get(state.sites, key(data.site, '站点'), '站点');
  const value: Resource = {
    id, name: str(data.name, '资源名'), site: site.id,
    kind: choice(data.kind, '资源类型', ['battery', 'load', 'charger']),
    rampW: int(data.rampW, '单时段调节上限', 1, 1_000_000),
    minRestSlots: int(data.minRestSlots, '恢复时段', 0, 8),
    programs: contractedPrograms(state, data.programs),
    enabled: true, version: 1,
  };
  state.resources[id] = value;
  return value;
}

export function configureResource(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'resource', 'version', 'programs', 'enabled');
  const row = get(state.resources, key(data.resource, '资源'), '资源');
  revision(data.version, row.version);
  const permitted = contractedPrograms(state, data.programs);
  const enabled = bool(data.enabled, '是否启用');
  const active = Object.values(state.bids).filter(bid => ['reserved','called'].includes(bid.stage)
    && bid.until > state.clock && bid.allocations.some(allocation => allocation.resource === row.id));
  requireRule(active.every(bid => enabled && permitted.includes(bid.program.id)),
    'outstanding_commitment', '资源还有已确认承诺，不能直接停用或撤掉方案');
  row.programs = permitted;
  row.enabled = enabled;
  row.version++;
  return row;
}

export function declareAvailability(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'site');
  fields(data, 'resource', 'from', 'until', 'reduceW', 'increaseW', 'energyWm', 'rev');
  const resource = get(state.resources, key(data.resource, '资源'), '资源');
  sitePermit(actor, resource.site);
  const bounds = interval(data.from, data.until);
  requireRule(Math.floor(bounds.from / DAY) === Math.floor((bounds.until - 1) / DAY),
    'cross_day', '可用申报不得跨演练日');
  const index = dayKey(resource.id, bounds.from);
  const previous = state.availability[index];
  revision(data.rev, previous?.rev ?? 0);
  requireRule(bounds.from >= state.clock && (!previous || previous.from >= state.clock),
    'window_already_started', '时段开始后，请使用现场异常登记');
  const reduceW = int(data.reduceW, '削减功率', 0, resource.rampW);
  const increaseW = int(data.increaseW, '增用功率', 0, resource.rampW);
  const energyWm = int(data.energyWm, '本日调节预算', 1, 1_500_000_000);
  requireRule(reduceW > 0 || increaseW > 0, 'no_availability', '至少申报一个方向');
  const reservations = Object.values(state.bids).filter(bid => bid.stage !== 'released'
    && Math.floor(bid.from / DAY) === Math.floor(bounds.from / DAY))
    .flatMap(bid => bid.allocations.filter(allocation => allocation.resource === resource.id)
      .map(allocation => ({bid, allocation})));
  let committed = 0;
  for (const {bid, allocation} of reservations) {
    const ceiling = bid.program.direction === 'reduce' ? reduceW : increaseW;
    requireRule(bid.from >= bounds.from && bid.until <= bounds.until && allocation.powerW <= ceiling,
      'availability_commitment', '新申报须保留已经承诺的功率与窗口');
    committed += (bid.until - bid.from) * allocation.powerW;
  }
  requireRule(committed <= energyWm, 'availability_energy', '新预算小于已经承诺的用量');
  const value: Availability = {
    ...bounds, resource: resource.id, day: String(Math.floor(bounds.from / DAY)),
    reduceW, increaseW, energyWm, rev: (previous?.rev ?? 0) + 1,
  };
  state.availability[index] = value;
  return value;
}

export function addRestriction(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'site');
  fields(data, 'id', 'resource', 'from', 'until', 'reason');
  const resource = get(state.resources, key(data.resource, '资源'), '资源');
  sitePermit(actor, resource.site);
  const id = key(data.id, '限制记录');
  unused(state.restrictions, id);
  const window = interval(data.from, data.until, DAY * 3);
  requireRule(window.until > state.clock && window.from + DAY >= state.clock,
    'invalid_restriction_time', '只可登记当前仍有效的异常');
  const row = { id, resource: resource.id, ...window, reason: str(data.reason, '原因'), writtenAt: state.clock };
  state.restrictions[id] = row;
  const affected = Object.values(state.bids).filter(bid => bid.stage !== 'released' && overlaps(bid, row)
    && bid.allocations.some(alloc => alloc.resource === resource.id)).map(bid => bid.id);
  return { restriction: row, affected };
}

export function endRestriction(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'site');
  fields(data, 'id', 'endedAt');
  const row = get(state.restrictions, key(data.id, '限制记录'), '限制记录');
  sitePermit(actor, get(state.resources, row.resource, '资源').site);
  requireRule(row.endedAt === undefined, 'restriction_closed', '异常已复核解除');
  const endedAt = int(data.endedAt, '解除时间', row.from + 1, row.until - 1);
  requireRule(endedAt <= state.clock, 'future_restoration', '不能提前确认尚未发生的恢复');
  row.endedAt = endedAt;
  return row;
}

export function restrictionsFor(state: State, resource: string, window: {from: number; until: number}) {
  return Object.values(state.restrictions).filter(row => row.resource === resource
    && overlaps(window, {...row, until: row.endedAt ?? row.until}));
}
