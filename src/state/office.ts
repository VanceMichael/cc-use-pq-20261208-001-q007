import type { Actor, State } from '../model.js';
import { fields, int, MAX_TIME, permit, requireRule } from '../rules/input.js';
import { addRestriction, configureProgram, configureResource, declareAvailability, endRestriction,
  registerResource, registerSite } from '../intake/portfolio.js';
import { acceptPlan } from '../booking/planning.js';
import { recordMissedWindow, release, replaceAllocation, reserve } from '../booking/bids.js';
import { activate, recordExcusal, stop } from '../operation/dispatch.js';
import { recordReading, rejectReading, setBaseline } from '../operation/evidence.js';
import { acknowledgeCheckpoint, closeCheckpoint, fileCheckpoint } from '../readiness/checkpoints.js';
import { openMissing, resolveMissing } from '../operation/missing.js';
import { sealDay } from '../finance/period.js';
import { issue } from '../finance/settlement.js';

function moveClock(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'planner');
  fields(data, 'at');
  const next = int(data.at, '演练时间', 0, MAX_TIME);
  requireRule(next > state.clock, 'clock_monotonic', '演练时间只能前进');
  const previous = state.clock;
  state.clock = next;
  const missed = Object.values(state.bids).filter(row => row.stage === 'reserved' && row.until <= next)
    .map(row => row.id).sort();
  return {previous, current:next, missed};
}

type Handler = (state: State, actor: Actor, data: Record<string, unknown>) => unknown;
const handlers: Readonly<Record<string, Handler>> = {
  'clock.advance': moveClock,
  'site.register': registerSite,
  'program.configure': configureProgram,
  'resource.register': registerResource,
  'resource.configure': configureResource,
  'availability.declare': declareAvailability,
  'restriction.record': addRestriction,
  'restriction.end': endRestriction,
  'bid.reserve': reserve,
  'plan.accept': acceptPlan,
  'bid.replace': replaceAllocation,
  'bid.release': release,
  'bid.missed': recordMissedWindow,
  'dispatch.activate': activate,
  'dispatch.stop': stop,
  'dispatch.excuse': recordExcusal,
  'baseline.set': setBaseline,
  'reading.record': recordReading,
  'reading.reject': rejectReading,
  'statement.issue': issue,
  'meter-missing.open': openMissing,
  'meter-missing.resolve': resolveMissing,
  'day.seal': sealDay,
  'checkpoint.file': fileCheckpoint,
  'checkpoint.ack': acknowledgeCheckpoint,
  'checkpoint.close': closeCheckpoint,
};

export function perform(state: State, actor: Actor, type: string, data: Record<string, unknown>) {
  const handler = Object.hasOwn(handlers, type) ? handlers[type] : undefined;
  requireRule(handler, 'unknown_action', '没有该办理入口', 404);
  return handler(state, actor, data);
}
