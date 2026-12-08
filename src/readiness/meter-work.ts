import type { Actor, State } from '../model.js';
import { priorStatements, quote } from '../finance/settlement.js';
import { DAY, int } from '../rules/input.js';

export function evidenceQueue(state:State, actor:Actor, day:number) {
  const start=int(day,'演练日',0,6944)*DAY;
  const end=start+DAY;
  const permitted=new Set(actor.sites);
  const actorScoped=actor.role==='site' || actor.role==='meter';
  const groups=new Map<string,{site:string;missing:number;late:number;items:unknown[]}>();
  let complete=0;
  let open=0;
  for(const dispatch of Object.values(state.dispatches)){
    if(dispatch.startedAt<start || dispatch.startedAt>=end) continue;
    const hasOwnSite=dispatch.schedule.some(row=>permitted.has(row.site));
    if(actorScoped && !hasOwnSite) continue;
    const valuation=quote(state,dispatch);
    const signed=priorStatements(state,dispatch.id).at(-1);
    if(!actorScoped && valuation.complete) complete++;
    for(const issue of valuation.issues){
      if(actorScoped && !permitted.has(issue.site)) continue;
      open++;
      const group=groups.get(issue.site) ?? {site:issue.site,missing:0,late:0,items:[]};
      const pending=Object.values(state.missingCases).filter(row=>row.dispatch===dispatch.id
        && row.resource===issue.resource && row.slot===issue.slot && row.status==='filed');
      const relevantSlot=dispatch.schedule.find(row=>row.resource===issue.resource && row.from<=issue.slot && row.until>issue.slot);
      const dueAt=valuation.earliestIssue;
      const late=state.clock>=dueAt;
      group.missing++;
      if(late) group.late++;
      group.items.push({
        ...issue, dispatch:dispatch.id, dueAt, late, latestStatement:signed?.id,
        suspectedW:relevantSlot?.powerW, pending:pending.map(row=>row.id).sort(),
      });
      groups.set(issue.site,group);
    }
  }
  return {day, clock:state.clock, open, complete:actorScoped?undefined:complete,
    sites:[...groups.values()].sort((a,b)=>a.site.localeCompare(b.site))};
}
