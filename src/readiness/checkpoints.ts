import { createHash } from 'node:crypto';
import type { Actor, Bid, Checkpoint, CheckpointConcern, State } from '../model.js';
import { restrictionsFor } from '../intake/portfolio.js';
import { quote, priorStatements } from '../finance/settlement.js';
import { canonical, fields, get, key, permit, requireRule, revision, slotKey, slots, str, unused } from '../rules/input.js';

function scheduledConcerns(state:State,bid:Bid):CheckpointConcern[] {
  const issues:CheckpointConcern[]=[];
  for(const allocation of bid.allocations){
    for(const restriction of restrictionsFor(state,allocation.resource,bid)){
      issues.push({site:allocation.site,resource:allocation.resource,kind:'restriction',reference:restriction.id,
        affectedAt:Math.max(bid.from,restriction.from),detail:restriction.reason});
    }
    for(const time of slots(bid.from,bid.until)){
      const history=state.baselines[slotKey(allocation.resource,time)];
      if(!history?.length){
        issues.push({site:allocation.site,resource:allocation.resource,kind:'baseline',affectedAt:time,
          detail:'未取得事前基线'});
      }
    }
  }
  return issues;
}

function closedConcerns(state:State,bid:Bid):CheckpointConcern[] {
  if(!bid.dispatch) return [];
  const dispatch=get(state.dispatches,bid.dispatch,'响应单');
  const current=quote(state,dispatch);
  const issues:CheckpointConcern[]=current.issues.map(item=>({
    site:item.site,resource:item.resource,kind:'meter',affectedAt:item.slot,detail:item.reason,
  }));
  if(current.complete && current.earliestIssue<=state.clock){
    const last=priorStatements(state,dispatch.id).at(-1);
    if(last?.digest!==current.digest){
      for(const site of new Set(dispatch.schedule.map(row=>row.site))){
        issues.push({site,kind:'settlement',affectedAt:current.earliestIssue,reference:last?.id,
          detail:last?'按新版凭证待补正':'仍待首次签发'});
      }
    }
  }
  return issues;
}

function bySite(state:State,bid:Bid,site:string):CheckpointConcern[]{
  return (bid.stage==='reserved'?scheduledConcerns(state,bid):closedConcerns(state,bid))
    .filter(row=>row.site===site)
    .sort((a,b)=>a.affectedAt-b.affectedAt || a.kind.localeCompare(b.kind)
      || (a.resource ?? '').localeCompare(b.resource ?? '')
      || (a.reference ?? '').localeCompare(b.reference ?? ''));
}

function preview(state:State, bidId:string, site:string){
  const bid=get(state.bids,bidId,'承诺');
  get(state.sites,site,'站点');
  requireRule(bid.allocations.some(row=>row.site===site),'site_outside_commitment','本站不在此承诺的办理范围',404);
  const concerns=bySite(state,bid,site);
  const material={bid:bid.id,site,revision:bid.revision,stage:bid.stage,concerns};
  const digest=createHash('sha256').update(canonical(material)).digest('hex');
  return {...material,digest};
}

function guard(actor:Actor,site:string){
  requireRule(actor.role==='planner' || (actor.role==='site' && actor.sites.includes(site)),
    'checkpoint_forbidden','只允许调度和本站值班人员查阅交班',403);
}

export function checkpointPreview(state:State, actor:Actor, bid:string, site:string) {
  guard(actor,site);
  return preview(state,bid,site);
}

export function fileCheckpoint(state:State, actor:Actor, data:Record<string,unknown>) {
  permit(actor,'planner');
  fields(data,'id','bid','site','digest','summary');
  const id=key(data.id,'交班记录');
  unused(state.checkpoints,id);
  const view=preview(state,key(data.bid,'承诺'),key(data.site,'站点'));
  requireRule(view.digest===str(data.digest,'交班摘要',64),'checkpoint_changed','办理事项已经变化');
  requireRule(view.concerns.length>0,'checkpoint_empty','没有需交接的待办');
  requireRule(!Object.values(state.checkpoints).some(row=>row.bid===view.bid && row.site===view.site && row.closedAt===undefined),
    'checkpoint_open','已有未收尾的交班记录');
  const row:Checkpoint={
    id,bid:view.bid,site:view.site,revision:1,bidRevision:view.revision,digest:view.digest,
    concerns:view.concerns,createdBy:actor.id,createdAt:state.clock,
    summary:str(data.summary,'交接说明'),
  };
  state.checkpoints[id]=row;
  return row;
}

export function acknowledgeCheckpoint(state:State, actor:Actor, data:Record<string,unknown>) {
  permit(actor,'site');
  fields(data,'id','revision','digest','note');
  const row=get(state.checkpoints,key(data.id,'交班记录'),'交班记录');
  guard(actor,row.site);
  revision(data.revision,row.revision);
  requireRule(!row.receivedBy && row.closedAt===undefined,'checkpoint_already_received','记录已接收或已收尾');
  const live=preview(state,row.bid,row.site);
  requireRule(live.digest===row.digest && str(data.digest,'接收摘要',64)===row.digest,
    'checkpoint_changed','原待办范围已变化，需调度重新交接');
  row.receivedBy=actor.id;
  row.receivedAt=state.clock;
  row.receiveNote=str(data.note,'接班说明');
  row.revision++;
  return row;
}

export function closeCheckpoint(state:State, actor:Actor, data:Record<string,unknown>) {
  permit(actor,'planner');
  fields(data,'id','revision','reason','disposition');
  const row=get(state.checkpoints,key(data.id,'交班记录'),'交班记录');
  revision(data.revision,row.revision);
  requireRule(row.closedAt===undefined,'checkpoint_closed','交班记录已经收尾');
  const bid=get(state.bids,row.bid,'承诺');
  const live=bid.allocations.some(item=>item.site===row.site)?preview(state,row.bid,row.site):undefined;
  const disposition=data.disposition;
  requireRule(disposition==='resolved' || disposition==='replaced','checkpoint_disposition','收尾时须选择办结或转交',400);
  if(disposition==='resolved'){
    requireRule(row.receivedBy && (!live || live.concerns.length===0),
      'checkpoint_pending','值班未接收或仍有相同范围的待办');
  } else {
    requireRule(live?.digest!==row.digest,'checkpoint_current','当前交班范围仍适用');
  }
  row.closedAt=state.clock;
  row.closedBy=actor.id;
  row.closeNote=str(data.reason,'收尾依据');
  row.disposition=disposition;
  row.revision++;
  return row;
}

export function checkpointDesk(state:State, actor:Actor, site:string){
  guard(actor,site);
  get(state.sites,site,'站点');
  const rows=Object.values(state.checkpoints).filter(row=>row.site===site)
    .sort((a,b)=>a.createdAt-b.createdAt || a.id.localeCompare(b.id))
    .map(row=>{
      const bid=get(state.bids,row.bid,'承诺');
      const current=bid.allocations.some(item=>item.site===site)?preview(state,row.bid,site):undefined;
      return {...row,current:row.closedAt===undefined && row.digest===current?.digest};
    });
  return {site,at:state.clock,open:rows.filter(row=>row.closedAt===undefined).length,rows};
}
