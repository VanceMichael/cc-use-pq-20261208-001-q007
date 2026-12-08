import type { Actor, Bid, State } from '../model.js';
import { confirmAllocations } from './capacity.js';
import { DAY, fields, get, int, interval, key, list, permit, record, requireRule, revision, str, unused } from '../rules/input.js';

function proposals(raw: unknown) {
  return list(raw, '资源分配', 1, 30).map((item, index) => {
    const row = record(item);
    fields(row, 'resource', 'powerW');
    return {id: 'part-' + (index+1), resource: key(row.resource, '资源'), powerW: int(row.powerW, '承诺功率', 1, 1_000_000)};
  });
}

export function reserve(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'id', 'program', 'programRevision', 'from', 'until', 'targetW', 'allocation');
  const id = key(data.id, '承诺');
  unused(state.bids, id);
  const program = get(state.programs, key(data.program, '方案'), '方案');
  revision(data.programRevision, program.revision);
  const window = interval(data.from, data.until, 180);
  requireRule(window.from > state.clock, 'commitment_late', '须在承诺窗口开始前登记');
  requireRule(Math.floor(window.from / DAY) === Math.floor((window.until - 1) / DAY),
    'cross_day', '承诺不得跨演练日');
  const bid: Bid = {
    id, program: {...program}, ...window, targetW: int(data.targetW, '目标功率', 1, 15_000_000),
    createdAt: state.clock, allocations: [], revision: 1, stage: 'reserved',
  };
  bid.allocations = confirmAllocations(state, bid, proposals(data.allocation));
  state.bids[id] = bid;
  return bid;
}

export function replaceAllocation(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'bid', 'revision', 'allocation', 'reason');
  const bid = get(state.bids, key(data.bid, '承诺'), '承诺');
  revision(data.revision, bid.revision);
  requireRule(bid.stage === 'reserved' && state.clock < bid.from,
    'commitment_locked', '只能在窗口开始前调整尚未执行的承诺');
  const reason = str(data.reason, '变更原因');
  const before = bid.allocations;
  bid.allocations = confirmAllocations(state, bid, proposals(data.allocation), bid.id);
  bid.revision++;
  return { before, bid, reason };
}

export function release(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'bid', 'revision', 'reason');
  const bid = get(state.bids, key(data.bid, '承诺'), '承诺');
  revision(data.revision, bid.revision);
  requireRule(bid.stage === 'reserved' && state.clock < bid.from,
    'release_locked', '开始前的未调用承诺才可撤回');
  bid.stage = 'released';
  bid.reason = str(data.reason, '撤回依据');
  bid.revision++;
  return bid;
}

export function recordMissedWindow(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'bid', 'revision', 'reason');
  const bid = get(state.bids, key(data.bid, '承诺'), '承诺');
  revision(data.revision, bid.revision);
  requireRule(bid.stage === 'reserved' && state.clock >= bid.until, 'window_not_missed',
    '只有已过期的未调用承诺才可登记说明');
  bid.stage = 'final';
  bid.reason = str(data.reason, '未调用依据');
  bid.revision++;
  return bid;
}
