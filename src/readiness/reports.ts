import type { Bid, State, Statement } from '../model.js';
import { acceptedSlices } from '../booking/capacity.js';
import { quote, priorStatements, siteAmounts } from '../finance/settlement.js';
import { restrictionsFor } from '../intake/portfolio.js';
import { DAY, int, get, requireRule, slots } from '../rules/input.js';

function exposure(state:State, bid:Bid) {
  const dispatch = bid.dispatch ? get(state.dispatches,bid.dispatch,'响应单') : undefined;
  if (bid.stage === 'released') {
    return {bid:bid.id, stage:bid.stage, action:'none', reason:bid.reason};
  }
  if (bid.stage === 'reserved') {
    const unavailable = bid.allocations.flatMap(row => restrictionsFor(state,row.resource,bid)
      .map(block => ({resource:row.resource, restriction:block.id, site:row.site})));
    return {bid:bid.id, stage:bid.stage, action:state.clock >= bid.until ? 'write_missed' :
      unavailable.length ? 'replace' : state.clock === bid.from ? 'activate' : 'await_window',
      unavailable, decisionAt:bid.from};
  }
  if (!dispatch) return {bid:bid.id, stage:bid.stage, action:'none', reason:bid.reason};
  const pending = quote(state,dispatch);
  const last = priorStatements(state,dispatch.id).at(-1);
  let action = 'none';
  if (state.clock < pending.earliestIssue) action = 'await_cutoff';
  else if (!pending.complete) action = 'complete_evidence';
  else if (!last) action = 'issue';
  else if (last.digest !== pending.digest) action = 'amend';
  return {
    bid:bid.id, dispatch:dispatch.id, stage:bid.stage, action,
    decisionAt:pending.earliestIssue, issues:pending.issues,
    lastStatement:last?.id, signedCents:last?.payable,
  };
}

export function portfolioStatus(state:State) {
  const actions = Object.values(state.bids).sort((a,b) => a.from-b.from || a.id.localeCompare(b.id))
    .map(bid=>exposure(state,bid));
  const byAction: Record<string,number> = {};
  for (const row of actions) byAction[row.action] = (byAction[row.action] ?? 0) + 1;
  return {clock:state.clock, byAction, actions};
}

export function handoverReport(state:State, day:number) {
  const from = int(day,'演练日',0,6_944) * DAY;
  const until = from + DAY;
  const refs = Object.values(state.bids).filter(row=>row.from>=from && row.from<until);
  const sections = acceptedSlices(state).filter(row=>row.from>=from && row.from<until);
  const actions = refs.map(bid=>exposure(state,bid)).filter(row=>row.action!=='none');
  const sites = Object.values(state.sites).map(site => {
    const relevant = sections.filter(row=>row.site===site.id);
    const obligations = refs.filter(row=>row.allocations.some(a=>a.site===site.id) && row.stage!=='released');
    const peakBooked = {reduce:0,increase:0};
    for (const start of slots(from,until)) {
      const at = relevant.filter(row=>row.from<=start && row.until>start);
      for (const dir of ['reduce','increase'] as const) {
        const sum = at.filter(row=>row.direction===dir).reduce((total,row)=>total+row.powerW,0);
        peakBooked[dir] = Math.max(peakBooked[dir],sum);
      }
    }
    const settled = Object.values(state.statements)
      .filter(row=>row.issuedAt>=from && row.issuedAt<until)
      .map(row=>siteCashDelta(state,row,site.id)).filter(Boolean);
    return {site:site.id, circuit:site.circuit, declared: Object.values(state.availability)
        .filter(a=>a.day===String(day) && state.resources[a.resource]?.site===site.id).length,
      obligations:obligations.map(row=>row.id).sort(), peakBooked, settled,
      adjustmentNet: settled.reduce((total,row)=>total+(row?.delta ?? 0),0)};
  });
  return {day, from, until, actions, sites, reportedAt:state.clock};
}

function siteCashDelta(state:State, statement:Statement, site:string) {
  const sameSite = siteAmounts(statement).find(row=>row.site===site);
  const previous = statement.supersedes
    ? siteAmounts(get(state.statements,statement.supersedes,'前次账单')).find(row=>row.site===site) : undefined;
  if (!sameSite && !previous) return undefined;
  const current = sameSite?.payable ?? 0;
  return {statement:statement.id, dispatch:statement.dispatch, kind:statement.kind,
    current, previous:previous?.payable ?? 0, delta:current-(previous?.payable ?? 0)};
}

export function siteCertificate(state:State, statementId:string, siteId:string) {
  get(state.sites,siteId,'站点');
  const statement = get(state.statements,statementId,'账单');
  const breakdown = siteCashDelta(state,statement,siteId);
  requireRule(breakdown,'statement_not_at_site','本站没有该账单的交付记录',404);
  return {
    ...breakdown, site:siteId, issuedAt:statement.issuedAt,
    lines:statement.lines.filter(row=>row.site===siteId), supersedes:statement.supersedes,
  };
}
