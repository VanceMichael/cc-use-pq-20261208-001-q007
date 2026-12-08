import type { Actor, Direction, State } from '../model.js';
import { acceptedSlices, dayEnergy } from './capacity.js';
import { restrictionsFor } from '../intake/portfolio.js';
import { DAY, dayKey, get, int, permit, SLOT, slots } from '../rules/input.js';

interface Margin {
  limit: number;
  reserved: number;
  used: number;
  free: number;
}

function limitFor(direction:Direction, site:{reduceLimit:number;increaseLimit:number}):number {
  return direction==='reduce'?site.reduceLimit:site.increaseLimit;
}

export function bookingBook(state:State, actor:Actor, siteId:string, day:number) {
  permit(actor,'planner','finance');
  const site=get(state.sites,siteId,'站点');
  const from=int(day,'演练日',0,6944)*DAY;
  const until=from+DAY;
  const slices=acceptedSlices(state).filter(row=>row.site===site.id && row.from>=from && row.from<until);
  const daySlots=slots(from,until);
  const bySlot=daySlots.map(time=>{
    const selected=slices.filter(row=>row.from<=time && row.until>time);
    const row={slot:time,reduce:{} as Margin,increase:{} as Margin, commitments:selected.map(item=>{
      const bid=get(state.bids,item.bid,'承诺');
      const restriction=restrictionsFor(state,item.resource,{from:time,until:time+SLOT}).map(a=>a.id);
      return {
        bid:bid.id, allocation:item.allocation, resource:item.resource, powerW:item.powerW, direction:item.direction,
        program:bid.program.id, version:bid.program.revision, stage:bid.stage, called:!!bid.dispatch, restriction,
      };
    })};
    for(const kind of ['reduce','increase'] as const){
      const relevant=row.commitments.filter(item=>item.direction===kind);
      const used=relevant.filter(item=>item.called).reduce((total,item)=>total+item.powerW,0);
      const reserved=relevant.filter(item=>!item.called).reduce((total,item)=>total+item.powerW,0);
      const limit=limitFor(kind,site);
      row[kind]={limit,used,reserved,free:limit-used-reserved};
    }
    return row;
  });
  const resources=Object.values(state.resources)
    .filter(resource=>resource.site===siteId)
    .map(resource=>{
      const availability=state.availability[dayKey(resource.id,from)];
      const scheduled=slices.filter(row=>row.resource===resource.id);
      const spent=dayEnergy(resource.id,day,slices);
      const next=scheduleRecovery(resource.minRestSlots,scheduled);
      return {
        id:resource.id, kind:resource.kind, enabled:resource.enabled, availability, spent,
        remaining:(availability?.energyWm ?? 0)-spent,
        recovery:next.filter(a=>a.until>state.clock),
      };
    }).sort((a,b)=>a.id.localeCompare(b.id));
  return {site:siteId, day, at:state.clock, from, until, bySlot, resources};
}

function scheduleRecovery(gap:number, slices:ReturnType<typeof acceptedSlices>) {
  if(gap===0) return [];
  return slices.map(row=>({bid:row.bid, starts:row.until, until:row.until+gap*SLOT}));
}

export function nextAvailableDay(state:State, actor:Actor, siteId:string, first:number, n:number) {
  permit(actor,'planner');
  const site=get(state.sites,siteId,'站点');
  const days=int(n,'查看天数',1,7);
  const from=int(first,'起始日',0,6944);
  const resources=Object.values(state.resources).filter(row=>row.site===site.id && row.enabled);
  const windows=[];
  for(let day=from;day<Math.min(from+days,6945);day++){
    const book=bookingBook(state,actor,siteId,day);
    const declared=book.resources.filter(row=>row.availability).length;
    let reduce=0;
    let increase=0;
    for(const row of book.bySlot){
      if(row.slot<state.clock) continue;
      const available=resources.flatMap(resource=>{
        const entry=state.availability[dayKey(resource.id,row.slot)];
        return entry && entry.from<=row.slot && entry.until>row.slot
          && !restrictionsFor(state,resource.id,{from:row.slot,until:row.slot+SLOT}).length ? [entry] : [];
      });
      if(row.reduce.free>0 && available.some(entry=>entry.reduceW>0)) reduce++;
      if(row.increase.free>0 && available.some(entry=>entry.increaseW>0)) increase++;
    }
    windows.push({day,declared,unrestrictedSiteSlots:{reduce,increase}});
  }
  return {site:siteId,resources:resources.length,windows};
}
