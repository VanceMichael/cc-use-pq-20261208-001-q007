import type { Actor, Baseline, Reading, State } from '../model.js';
import { fields, get, int, key, permit, requireRule, revision, sitePermit, slot, slotKey, SLOT, str } from '../rules/input.js';

export function setBaseline(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'meter');
  fields(data, 'resource', 'slot', 'watts', 'basis', 'revision', 'correction');
  const resource = get(state.resources, key(data.resource, '资源'), '资源');
  sitePermit(actor, resource.site);
  const start = slot(data.slot, '时段');
  const index = slotKey(resource.id, start);
  const baseline = state.baselines[index] ?? [];
  revision(data.revision, baseline.length);
  requireRule(start > state.clock || baseline.length > 0,
    'baseline_missing_before_start', '开始前缺失的基线不能在事后补建');
  const correction = data.correction === undefined ? undefined : str(data.correction, '修订理由');
  requireRule(start > state.clock || correction,
    'baseline_correction_required', '开始后更正必须说明依据');
  const value: Baseline & {correction?: string} = {
    resource: resource.id, slot: start, watts: int(data.watts, '基线功率', -2_000_000, 2_000_000),
    basis: str(data.basis, '基线原始凭据'), by: actor.id, writtenAt: state.clock,
    revision: baseline.length + 1, correction,
  };
  state.baselines[index] = [...baseline, value];
  return value;
}

export function recordReading(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'meter');
  fields(data, 'resource', 'slot', 'watts', 'source', 'reason', 'revision');
  const resource = get(state.resources, key(data.resource, '资源'), '资源');
  sitePermit(actor, resource.site);
  const start = slot(data.slot, '计量时段');
  requireRule(start + SLOT <= state.clock, 'reading_too_early', '计量时段尚未结束');
  const index = slotKey(resource.id, start);
  const history = state.readings[index] ?? [];
  revision(data.revision, history.length);
  const source = str(data.source, '采表凭据');
  requireRule(!history.some(value => value.source === source), 'meter_receipt_reused', '相同采表凭据已经登记');
  const reason = data.reason === undefined ? undefined : str(data.reason, '补录或修正依据');
  requireRule(!history.length || reason, 'reading_correction_required', '覆盖既有计量须说明理由');
  const value: Reading = {
    resource: resource.id, slot: start,
    watts: int(data.watts, '计量功率', -2_000_000, 2_000_000), quality: 'valid',
    source, reason, writtenAt: state.clock, by: actor.id, revision: history.length + 1,
  };
  state.readings[index] = [...history, value];
  return value;
}

export function rejectReading(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'meter');
  fields(data, 'resource', 'slot', 'revision', 'reason');
  const row = get(state.resources, key(data.resource, '资源'), '资源');
  sitePermit(actor, row.site);
  const start = slot(data.slot, '计量时段');
  const index = slotKey(row.id, start);
  const history = state.readings[index] ?? [];
  revision(data.revision, history.length);
  const previous = history.at(-1);
  requireRule(previous?.quality === 'valid', 'reading_not_valid', '只可作废目前有效的计量');
  const value: Reading = {
    resource: row.id, slot: start, quality: 'rejected', source: previous.source,
    reason: str(data.reason, '作废依据'), by: actor.id, writtenAt: state.clock,
    revision: history.length + 1,
  };
  state.readings[index] = [...history, value];
  return value;
}

export function evidenceDesk(state: State, actor: Actor, resourceId: string, time: number) {
  const resource = get(state.resources, resourceId, '资源');
  sitePermit(actor, resource.site);
  const index = slotKey(resource.id, time);
  return {resource: resource.id, site: resource.site, slot: time,
    baselines: state.baselines[index] ?? [], readings: state.readings[index] ?? []};
}
