import type { Actor, Dispatch, Restriction, State } from '../model.js';
import { DAY, get, int, overlaps, sitePermit, slots } from '../rules/input.js';

function historyFor(state:State, block:Restriction, dispatch:Dispatch) {
  const affected=dispatch.schedule.filter(row=>row.resource===block.resource
    && overlaps(row,{from:block.from,until:block.endedAt ?? block.until}));
  return affected.flatMap(row=>{
    const start=Math.max(row.from,block.from);
    const end=Math.min(row.until,block.endedAt ?? block.until);
    const actualSlots=slots(row.from,row.until).filter(time=>time<end && time+15>start);
    const excuses=Object.values(state.excusals).filter(value=>value.dispatch===dispatch.id && value.resource===row.resource);
    const explained=actualSlots.filter(time=>excuses.some(value=>value.from<=time && value.until>time));
    return [{
      dispatch:dispatch.id, bid:dispatch.bid, site:row.site, from:start, until:end,
      watts:row.powerW, evidencedExcusals:explained,
      unresolved:actualSlots.filter(time=>!explained.includes(time) && time<state.clock),
      upcoming:actualSlots.filter(time=>time>=state.clock),
    }];
  });
}

export function restrictionDesk(state:State, actor:Actor, site:string, day:number) {
  const floor=int(day,'演练日',0,6944)*DAY;
  const ceiling=floor+DAY;
  get(state.sites,site,'站点');
  sitePermit(actor,site);
  const blocks=Object.values(state.restrictions)
    .filter(row=>state.resources[row.resource]?.site===site &&
      overlaps({from:floor,until:ceiling},{from:row.from,until:row.endedAt ?? row.until}))
    .sort((a,b)=>a.from-b.from || a.id.localeCompare(b.id));
  return {
    site, day, clock:state.clock,
    blocks:blocks.map(row=>{
      const window={from:row.from,until:row.endedAt ?? row.until};
      const booked=Object.values(state.bids).filter(bid=>bid.stage==='reserved' && overlaps(bid,window)
        && bid.allocations.some(a=>a.resource===row.resource));
      const beforeWindow=booked.filter(bid=>bid.from>state.clock);
      const missed=booked.filter(bid=>bid.until<=state.clock);
      const atRisk=booked.filter(bid=>bid.from<=state.clock && bid.until>state.clock);
      const called=Object.values(state.dispatches).flatMap(dispatch=>historyFor(state,row,dispatch));
      return {
        restriction:row,
        active:row.from<=state.clock && window.until>state.clock,
        recoverable:beforeWindow.map(bid=>({bid:bid.id,by:bid.from,revision:bid.revision})),
        immediate:atRisk.map(bid=>({bid:bid.id,cutoff:bid.until,revision:bid.revision})),
        uncalled:missed.map(bid=>bid.id),
        called,
      };
    }),
  };
}
