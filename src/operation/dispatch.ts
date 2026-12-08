import type { Actor, Dispatch, State } from '../model.js';
import { restrictionsFor } from '../intake/portfolio.js';
import { fields, get, interval, key, overlaps, permit, requireRule, revision, slot, SLOT, str, unused } from '../rules/input.js';

export function activate(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'id', 'bid', 'revision');
  const id = key(data.id, '响应单');
  unused(state.dispatches, id);
  const bid = get(state.bids, key(data.bid, '承诺'), '承诺');
  revision(data.revision, bid.revision);
  requireRule(bid.stage === 'reserved', 'not_reserved', '只有未执行的承诺可调用');
  requireRule(state.clock === bid.from, 'dispatch_time', '只在已承诺窗口的起点登记响应');
  const affected = bid.allocations.filter(row => restrictionsFor(state, row.resource, bid).length);
  requireRule(!affected.length, 'resource_restricted',
    '现场限制覆盖已分配资源 ' + affected.map(row => row.resource).join(', '));
  const row: Dispatch = {
    id, bid: bid.id, startedAt: state.clock, revision: 1,
    schedule: bid.allocations.map(value => ({
      allocation: value.id, resource: value.resource, site: value.site,
      powerW: value.powerW, from: bid.from, until: bid.until,
    })),
  };
  bid.dispatch = id;
  bid.stage = 'called';
  bid.revision++;
  state.dispatches[id] = row;
  return {dispatch: row, bid};
}

export function stop(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'id', 'revision', 'endAt', 'reason');
  const row = get(state.dispatches, key(data.id, '响应单'), '响应单');
  revision(data.revision, row.revision);
  const bid = get(state.bids, row.bid, '承诺');
  requireRule(bid.stage === 'called' && row.endAt === undefined, 'dispatch_closed', '响应已结束或正在办理完结');
  const endAt = slot(data.endAt, '停止时间');
  requireRule(endAt > row.startedAt && endAt < bid.until && endAt >= state.clock,
    'stop_window', '停止时点须在已开始的窗口内、不能删改已过去时段');
  const reason = str(data.reason, '停止理由');
  const existing = Object.values(state.excusals).filter(value => value.dispatch === row.id);
  requireRule(existing.every(value => value.until <= endAt), 'excusal_conflict', '请先核对停止与已有免责记录的时段');
  row.schedule = row.schedule.map(a => ({...a, until: Math.min(endAt, a.until)}));
  row.endAt = endAt;
  row.endReason = reason;
  row.revision++;
  return row;
}

export function recordExcusal(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'id', 'dispatch', 'resource', 'from', 'until', 'reason', 'restriction');
  const id = key(data.id, '免责记录');
  unused(state.excusals, id);
  const dispatch = get(state.dispatches, key(data.dispatch, '响应单'), '响应单');
  const bid = get(state.bids, dispatch.bid, '承诺');
  requireRule(bid.stage === 'called', 'closed_evidence', '首次签发后不能改免责记录');
  const resource = key(data.resource, '资源');
  const window = interval(data.from, data.until, 180);
  requireRule(window.until <= state.clock, 'excusal_future', '不可对未发生时段确认免责');
  requireRule(dispatch.schedule.some(row => row.resource === resource && window.from >= row.from && window.until <= row.until),
    'outside_schedule', '免责范围须属于该资源的实际响应窗口');
  const restriction = get(state.restrictions, key(data.restriction, '异常'), '现场异常');
  requireRule(restriction.resource === resource && window.from >= restriction.from
    && window.until <= (restriction.endedAt ?? restriction.until), 'excusal_evidence', '现场异常须覆盖免责范围');
  const duplicate = Object.values(state.excusals).some(row => row.dispatch === dispatch.id
    && row.resource === resource && overlaps(row, window));
  requireRule(!duplicate, 'excusal_overlap', '该时段已经登记免责');
  const row = {
    id, dispatch: dispatch.id, resource, ...window, reason: str(data.reason, '免责依据'),
    writtenAt: state.clock, restriction: restriction.id,
  };
  state.excusals[id] = row;
  return row;
}

export function latestCompletion(state: State, dispatch: Dispatch): number {
  const bid = get(state.bids, dispatch.bid, '承诺');
  return (dispatch.endAt ?? bid.until) + bid.program.graceMinutes;
}

export function siteDesk(state: State, site: string) {
  get(state.sites, site, '站点');
  const scheduled = Object.values(state.dispatches).flatMap(dispatch => {
    const bid = get(state.bids, dispatch.bid, '承诺');
    return bid.stage === 'called' ? dispatch.schedule.filter(row => row.site === site)
      .map(row => ({...row, dispatch: dispatch.id, direction: bid.program.direction,
        active: row.from <= state.clock && row.until > state.clock})) : [];
  });
  const restrictions = Object.values(state.restrictions).filter(row =>
    get(state.resources, row.resource, '资源').site === site && (row.endedAt ?? row.until) > state.clock);
  const remaining = scheduled.filter(row => row.until >= state.clock + SLOT);
  return {site, clock: state.clock, scheduled, restrictions, remaining};
}
