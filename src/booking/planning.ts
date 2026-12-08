import type { Actor, Bid, Direction, State } from '../model.js';
import { acceptedSlices, availablePower, confirmAllocations, dayEnergy, type Slice } from './capacity.js';
import { canonical, DAY, dayKey, fields, get, int, interval, key, list, permit, record,
  requireRule, revision, slots, str } from '../rules/input.js';
import { createHash } from 'node:crypto';

interface Candidate {
  resource: string;
  site: string;
  available: number;
  remainingWm: number;
  revision: number;
  reason?: string;
}

interface Draft {
  mode: 'preserve' | 'distribute';
  targetW: number;
  program: Bid['program'];
  from: number;
  until: number;
  excluded: string[];
  allowedSites: string[];
}
interface Choice {
  resource: string;
  site: string;
  powerW: number;
  availabilityRevision: number;
}

function draft(state:State, data:Record<string,unknown>): Draft {
  fields(data,'program','programRevision','from','until','targetW','mode','excluded','allowedSites','digest','id');
  const program=get(state.programs,key(data.program,'方案'),'方案');
  revision(data.programRevision,program.revision);
  const window=interval(data.from,data.until,180);
  requireRule(window.from>state.clock,'planning_past','拟签范围须在将来');
  requireRule(Math.floor(window.from/DAY)===Math.floor((window.until-1)/DAY),'cross_day','不得跨演练日');
  requireRule(data.mode==='preserve' || data.mode==='distribute','invalid_plan_mode','需选择储备优先或分站分散',400);
  const excluded=list(data.excluded,'排除资源',0,100).map(value=>key(value,'资源'));
  const allowedSites=list(data.allowedSites,'参加站点',1,100).map(value=>key(value,'站点'));
  requireRule(new Set(excluded).size===excluded.length && new Set(allowedSites).size===allowedSites.length,
    'planning_repetition','站点和排除记录均不能重复');
  for(const id of excluded) get(state.resources,id,'排除资源');
  for(const id of allowedSites) get(state.sites,id,'参加站点');
  return {
    ...window, program, mode:data.mode, excluded:excluded.sort(), allowedSites:allowedSites.sort(),
    targetW:int(data.targetW,'计划目标',1,15_000_000),
  };
}

function byCandidate(state:State, request:Draft, slices:Slice[]) {
  const covered = new Set(request.allowedSites);
  const ignore = new Set(request.excluded);
  const candidates:Candidate[] = [];
  for(const resource of Object.values(state.resources)){
    if(!covered.has(resource.site)) continue;
    const availability=state.availability[dayKey(resource.id,request.from)];
    if(ignore.has(resource.id) || !availability){
      candidates.push({resource:resource.id,site:resource.site,available:0,remainingWm:0,
        revision:availability?.rev ?? 0,reason:ignore.has(resource.id)?'本次排除':'当日无申报'});
      continue;
    }
    const result=availablePower(state,availability,request,slices);
    candidates.push({
      resource:resource.id,site:resource.site,available:result.watts,
      remainingWm:Math.max(0,availability.energyWm-dayEnergy(resource.id,Math.floor(request.from/DAY),slices)),
      revision:availability.rev,reason:result.reason,
    });
  }
  return candidates.sort((a,b)=>a.resource.localeCompare(b.resource));
}

function siteCapacity(state:State, site:string, direction:Direction,
    window:{from:number;until:number}, slices:Slice[]) {
  const location=get(state.sites,site,'参加站点');
  const ceiling=direction==='reduce'?location.reduceLimit:location.increaseLimit;
  let remaining=ceiling;
  for(const start of slots(window.from,window.until)){
    const demand=slices.filter(row=>row.site===site && row.direction===direction && row.from<=start && row.until>start)
      .reduce((sum,row)=>sum+row.powerW,0);
    remaining=Math.min(remaining,ceiling-demand);
  }
  return Math.max(0,remaining);
}

function allowances(candidates:Candidate[], room:Map<string,number>) {
  const capacity=new Map<string,number>();
  for(const row of candidates) capacity.set(row.site,(capacity.get(row.site) ?? 0)+row.available);
  for(const [site,total] of capacity) capacity.set(site,Math.min(total,room.get(site) ?? 0));
  return capacity;
}

function reserveFirst(ranked:Candidate[], target:number, budgets:Map<string,number>) {
  const plan:Choice[]=[];
  for(const row of ranked){
    const remaining=budgets.get(row.site) ?? 0;
    const powerW=Math.min(target,row.available,remaining);
    if(!powerW) continue;
    plan.push({resource:row.resource,site:row.site,powerW,availabilityRevision:row.revision});
    budgets.set(row.site,remaining-powerW);
    target-=powerW;
  }
  return plan;
}

function spreadTarget(target:number, limits:Map<string,number>) {
  const sites=[...limits.keys()].sort();
  let high=Math.max(0,...limits.values());
  let low=0;
  while(low<high){
    const candidate=Math.floor((low+high+1)/2);
    const need=sites.reduce((sum,site)=>sum+Math.min(candidate,limits.get(site) ?? 0),0);
    if(need<=target) low=candidate;
    else high=candidate-1;
  }
  const distribution=new Map(sites.map(site=>[site,Math.min(low,limits.get(site) ?? 0)]));
  let rest=target-[...distribution.values()].reduce((sum,x)=>sum+x,0);
  for(const site of sites){
    const current=distribution.get(site) ?? 0;
    if(rest>0 && current<(limits.get(site) ?? 0)){
      distribution.set(site,current+1);
      rest--;
    }
  }
  return distribution;
}

function remainingSiteRoom(state:State, request:Draft, slices:Slice[]) {
  return new Map(request.allowedSites.map(site=>[site, siteCapacity(state,site,request.program.direction,request,slices)]));
}

export function previewPlan(state:State, actor:Actor, data:Record<string,unknown>) {
  permit(actor,'planner');
  const request=draft(state,data);
  const installed=acceptedSlices(state);
  const candidates=byCandidate(state,request,installed);
  const room=remainingSiteRoom(state,request,installed);
  const budgets=allowances(candidates,room);
  const total=[...budgets.values()].reduce((sum,w)=>sum+w,0);
  const offered=Math.min(total,request.targetW);
  const ranked=[...candidates].sort((a,b)=>b.remainingWm-a.remainingWm || b.available-a.available
    || a.resource.localeCompare(b.resource));
  const perSite=request.mode==='distribute'?spreadTarget(offered,budgets):new Map(budgets);
  const plan=reserveFirst(ranked,offered,new Map(perSite));
  const material={
    request, candidates, capacity:[...budgets].map(([site,watts])=>({site,watts})), plan,
    missingW:request.targetW-offered,
  };
  const digest=createHash('sha256').update(canonical(material)).digest('hex');
  return {...material,digest};
}

export function acceptPlan(state:State, actor:Actor, data:Record<string,unknown>) {
  permit(actor,'planner');
  const preview=previewPlan(state,actor,data);
  requireRule(preview.digest===str(data.digest,'计划摘要',64),'stale_plan','可用量或窗口已经变化');
  requireRule(preview.missingW===0,'plan_incomplete','候选计划仍缺容量');
  requireRule(preview.plan.length<=30,'too_many_allocations','计划超过单份承诺的资源容量');
  const id=key(data.id,'承诺');
  requireRule(!Object.hasOwn(state.bids,id),'duplicate_id','承诺已存在');
  const {program,from,until,targetW}=preview.request;
  const bid:Bid={id,program:{...program},from,until,targetW,createdAt:state.clock,allocations:[],revision:1,stage:'reserved'};
  bid.allocations=confirmAllocations(state,bid,preview.plan.map((row,i)=>({
    resource:row.resource,id:'part-'+(i+1),powerW:row.powerW,
  })));
  state.bids[id]=bid;
  return {bid,digest:preview.digest,mode:preview.request.mode};
}

export function queryPlan(state:State, actor:Actor, payload:unknown) {
  const data=record(payload);
  requireRule(data.digest===undefined && data.id===undefined,'invalid_preview','预览不能附带签发字段',400);
  return previewPlan(state,actor,data);
}
