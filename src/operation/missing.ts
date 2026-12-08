import type { Actor, MissingCase, State } from '../model.js';
import { latestCompletion } from './dispatch.js';
import { fields, get, key, permit, requireRule, revision, sitePermit, slot, slotKey, SLOT, str, unused } from '../rules/input.js';

function situation(state:State, resource:string, time:number) {
  const index = slotKey(resource,time);
  const base = state.baselines[index]?.at(-1);
  const meter = state.readings[index]?.at(-1);
  return {
    baseRevision:base?.revision ?? 0,
    meterRevision:meter?.revision ?? 0,
    unusable: !base || meter?.quality!=='valid',
  };
}

export function openMissing(state:State, actor:Actor, data:Record<string,unknown>) {
  permit(actor,'meter');
  fields(data,'id','dispatch','resource','slot','reason');
  const id = key(data.id,'计量缺证单');
  unused(state.missingCases,id);
  const dispatch = get(state.dispatches,key(data.dispatch,'响应单'),'响应单');
  const resource = get(state.resources,key(data.resource,'资源'),'资源');
  sitePermit(actor,resource.site);
  const time = slot(data.slot,'时段');
  requireRule(time+SLOT<=state.clock, 'slot_in_progress', '时段尚未结束');
  requireRule(dispatch.schedule.some(row=>row.resource===resource.id && row.from<=time && row.until>time),
    'outside_schedule','缺证时段须有实际响应承诺');
  const evidence = situation(state,resource.id,time);
  requireRule(evidence.unusable,'evidence_present','计量和基线已有有效资料');
  requireRule(!Object.values(state.excusals).some(row=>row.dispatch===dispatch.id
    && row.resource===resource.id && row.from<=time && row.until>time),'already_excused','该时段已经确认免责');
  requireRule(!Object.values(state.missingCases).some(row=>row.dispatch===dispatch.id && row.resource===resource.id
    && row.slot===time && row.status==='filed'),'missing_duplicate','等待确认的缺证单已经存在');
  const row: MissingCase = {
    id, dispatch:dispatch.id, resource:resource.id, site:resource.site, slot:time,
    filedAt:state.clock, filedBy:actor.id, reason:str(data.reason,'报缺依据'), revision:1,
    baseRevision:evidence.baseRevision, meterRevision:evidence.meterRevision, status:'filed',
  };
  state.missingCases[id]=row;
  return row;
}

export function resolveMissing(state:State, actor:Actor, data:Record<string,unknown>) {
  permit(actor,'planner');
  fields(data,'id','revision','decision','reason');
  const row = get(state.missingCases,key(data.id,'计量缺证单'),'计量缺证单');
  revision(data.revision,row.revision);
  requireRule(row.status==='filed','missing_resolved','该申请已经处理');
  requireRule(data.decision==='charge' || data.decision==='decline',
    'invalid_decision','应指定缺证扣收或驳回',400);
  const dispatch = get(state.dispatches,row.dispatch,'响应单');
  if (data.decision==='charge') {
    requireRule(state.clock>=latestCompletion(state,dispatch),'before_cutoff','等待补报时间尚未结束');
    const evidence=situation(state,row.resource,row.slot);
    requireRule(evidence.unusable && evidence.baseRevision===row.baseRevision && evidence.meterRevision===row.meterRevision,
      'evidence_changed','实际凭据已变化，请重新核实');
    requireRule(!Object.values(state.excusals).some(x=>x.dispatch===row.dispatch
      && x.resource===row.resource && x.from<=row.slot && x.until>row.slot),'already_excused','该时段已确认免责');
  }
  row.status=data.decision==='charge'?'charged':'declined';
  row.decisionReason=str(data.reason,'处理依据');
  row.reviewedAt=state.clock;
  row.reviewedBy=actor.id;
  row.revision++;
  return row;
}

export function justifiedShortage(state:State, dispatch:string, resource:string, time:number): MissingCase | undefined {
  const evidence=situation(state,resource,time);
  if (!evidence.unusable) return undefined;
  return Object.values(state.missingCases).find(row=>row.status==='charged' && row.dispatch===dispatch
    && row.resource===resource && row.slot===time && row.baseRevision===evidence.baseRevision && row.meterRevision===evidence.meterRevision);
}

export function missingDesk(state:State, actor:Actor) {
  const cases = Object.values(state.missingCases)
    .filter(row=>actor.role==='planner' || actor.role==='finance' || actor.sites.includes(row.site))
    .sort((a,b)=>a.slot-b.slot || a.id.localeCompare(b.id))
    .map(row=>{
      const evidence=situation(state,row.resource,row.slot);
      const versionMatch=evidence.baseRevision===row.baseRevision && evidence.meterRevision===row.meterRevision;
      return {...row, currentEvidence:versionMatch && evidence.unusable};
    });
  return {at:state.clock,cases};
}
