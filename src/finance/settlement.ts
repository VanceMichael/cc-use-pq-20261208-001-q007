import { createHash } from 'node:crypto';
import type { Actor, Dispatch, Issue, Line, State, Statement } from '../model.js';
import { justifiedShortage } from '../operation/missing.js';
import { latestCompletion } from '../operation/dispatch.js';
import { canonical, fields, get, int, key, permit, requireRule, SLOT, slotKey, slots, str, unused } from '../rules/input.js';

export function priorStatements(state: State, dispatch: string) {
  return Object.values(state.statements).filter(row => row.dispatch === dispatch)
    .sort((a,b) => a.issuedAt-b.issuedAt);
}

function cents(wattMinutes: number, rate: number): number {
  return Number(BigInt(wattMinutes) * BigInt(rate) / 60_000n);
}

export function quote(state: State, dispatch: Dispatch) {
  const bid = get(state.bids, dispatch.bid, '承诺');
  const issues: Issue[] = [];
  const lines: Line[] = [];
  const contract = bid.program;
  const excuses = Object.values(state.excusals).filter(row => row.dispatch === dispatch.id);
  for (const allocation of dispatch.schedule) {
    for (const time of slots(allocation.from, allocation.until)) {
      const base = { resource:allocation.resource, site:allocation.site, slot:time };
      const index = slotKey(allocation.resource, time);
      const excusal = excuses.find(row => row.resource === allocation.resource && row.from <= time && row.until > time);
      const reference = state.baselines[index]?.at(-1);
      const observation = state.readings[index]?.at(-1);
      const missing = justifiedShortage(state,dispatch.id,allocation.resource,time);
      if (!excusal && !missing && (!reference || observation?.quality !== 'valid')) {
        issues.push({...base, reason: !reference ? 'no_baseline' : observation ? 'rejected_reading' : 'no_reading'});
        continue;
      }
      const signedChange = reference && observation?.watts !== undefined
        ? (reference.watts - observation.watts) * (contract.direction === 'reduce' ? 1 : -1) : 0;
      const achieved = missing ? 0 : Math.max(0, Math.min(allocation.powerW, signedChange));
      const shortage = Math.max(0, allocation.powerW - achieved - contract.toleranceW);
      const verifiedWm = excusal ? 0 : achieved * SLOT;
      const shortWm = excusal ? 0 : shortage * SLOT;
      lines.push({
        ...base, allocation:allocation.allocation, watts:allocation.powerW,
        baselineRevision:reference?.revision, readingRevision:observation?.revision, measuredW:observation?.watts,
        excuse:excusal?.id, shortageCase:missing?.id, verifiedWm, shortWm,
        paymentCents:cents(verifiedWm,contract.unitCentsPerKwh), chargeCents:cents(shortWm,contract.penaltyCentsPerKwh),
      });
    }
  }
  lines.sort((a,b)=>a.slot-b.slot || a.resource.localeCompare(b.resource));
  const payable = lines.reduce((sum, line) => sum + line.paymentCents - line.chargeCents, 0);
  const digest = createHash('sha256').update(canonical({dispatch:dispatch.id,
    revision:dispatch.revision, program:contract, lines})).digest('hex');
  return { dispatch:dispatch.id, program:contract, lines, issues, payable, digest,
    earliestIssue: latestCompletion(state, dispatch), complete: !issues.length };
}

export function issue(state: State, actor: Actor, data: Record<string, unknown>) {
  permit(actor, 'finance');
  fields(data, 'id', 'dispatch', 'digest', 'expected', 'supersedes', 'reason');
  const id = key(data.id, '账单');
  unused(state.statements, id);
  const dispatch = get(state.dispatches, key(data.dispatch, '响应单'), '响应单');
  const bid = get(state.bids, dispatch.bid, '承诺');
  const previous = priorStatements(state, dispatch.id).at(-1);
  const view = quote(state, dispatch);
  requireRule(state.clock >= view.earliestIssue, 'before_cutoff', '尚未到达出具时点');
  requireRule(view.complete, 'pending_evidence', '有未闭合的计量时段');
  requireRule(view.digest === str(data.digest, '预览指纹', 64) &&
    view.payable === int(data.expected, '预览净额', -1_000_000_000_000, 1_000_000_000_000),
    'quote_changed', '签发依据变化，请重新预览');
  let reason: string | undefined;
  if (previous) {
    requireRule(key(data.supersedes, '上一账单') === previous.id, 'wrong_previous', '请引用当前最新账单');
    requireRule(previous.digest !== view.digest, 'no_amendment', '没有新的可核对依据');
    reason = str(data.reason, '补正依据');
  } else {
    requireRule(data.supersedes === undefined && data.reason === undefined,
      'invalid_first_issue', '初次账单没有被替代凭据');
  }
  const row: Statement = {
    id, dispatch: dispatch.id, kind:previous ? 'amendment' : 'initial', supersedes:previous?.id,
    digest:view.digest, lines:view.lines, payable:view.payable, delta:view.payable - (previous?.payable ?? 0),
    issuedAt:state.clock, by:actor.id, reason,
  };
  state.statements[id] = row;
  bid.stage = 'final';
  return row;
}

export function siteAmounts(statement: Statement) {
  const totals = new Map<string, {site: string; verifiedWm: number; payable: number; charged: number}>();
  for (const line of statement.lines) {
    const row = totals.get(line.site) ?? {site: line.site, verifiedWm: 0, payable: 0, charged: 0};
    row.verifiedWm += line.verifiedWm;
    row.payable += line.paymentCents - line.chargeCents;
    row.charged += line.chargeCents;
    totals.set(row.site, row);
  }
  return [...totals.values()].sort((a,b) => a.site.localeCompare(b.site));
}

export function reconcile(state: State, dispatchId: string) {
  const dispatch = get(state.dispatches, dispatchId, '响应单');
  const statements = priorStatements(state, dispatch.id);
  const row = statements.at(-1);
  const current = quote(state, dispatch);
  const accumulated = statements.reduce((sum, item) => sum + item.delta, 0);
  const changed = row ? row.digest !== current.digest || !current.complete : false;
  return {
    dispatch:dispatch.id, statements:statements.map(s=>({id:s.id, kind:s.kind,
      supersedes:s.supersedes, payable:s.payable, delta:s.delta, sites:siteAmounts(s)})),
    currentIssues:current.issues, pendingAmendment:changed, accumulated, balanced: accumulated === (row?.payable ?? 0),
  };
}
