import type { State } from '../model.js';
import { acceptedSlices } from '../booking/capacity.js';
import { priorStatements, siteAmounts } from '../finance/settlement.js';
import { DAY, dayKey, get, int, slots } from '../rules/input.js';

export interface Anomaly {
  type: string;
  ref: string;
  detail: string;
}

export function checkBooking(state:State, day:number): Anomaly[] {
  const start = int(day,'演练日',0,6944) * DAY;
  const end = start+DAY;
  const anomalies: Anomaly[] = [];
  const all = acceptedSlices(state).filter(row=>row.from>=start && row.from<end);
  for (const site of Object.values(state.sites)) {
    for (const time of slots(start,end)) {
      const slice = all.filter(row=>row.site===site.id && row.from<=time && row.until>time);
      for (const direction of ['reduce','increase'] as const) {
        const power = slice.filter(row=>row.direction===direction).reduce((total,row)=>total+row.powerW,0);
        const ceiling = direction==='reduce' ? site.reduceLimit : site.increaseLimit;
        if (power>ceiling) anomalies.push({type:'site_ceiling',ref:site.id,detail:time+' '+direction+' '+power});
      }
    }
  }
  for (const resource of Object.values(state.resources)) {
    const availability = state.availability[dayKey(resource.id,start)];
    const slices = all.filter(row=>row.resource===resource.id).sort((a,b)=>a.from-b.from);
    if (!slices.length) continue;
    if (!availability) {
      anomalies.push({type:'availability_missing', ref:resource.id,detail:'已承诺资源缺当日申报'});
      continue;
    }
    let wattMinutes = 0;
    for (const [index,row] of slices.entries()) {
      const cap = row.direction==='reduce' ? availability.reduceW : availability.increaseW;
      if (row.from<availability.from || row.until>availability.until || row.powerW>cap) {
        anomalies.push({type:'invalid_slice',ref:row.bid,detail:resource.id+' '+row.from});
      }
      wattMinutes+=(row.until-row.from)*row.powerW;
      const previous = slices[index-1];
      if (previous && row.from-previous.until < resource.minRestSlots * 15) {
        anomalies.push({type:'rest_collision',ref:row.bid,detail:previous.bid+' '+resource.id});
      }
    }
    if (wattMinutes>availability.energyWm) {
      anomalies.push({type:'energy_ceiling',ref:resource.id,detail:String(wattMinutes)});
    }
  }
  return anomalies;
}

export function checkAccounts(state:State, day:number): Anomaly[] {
  const from = int(day,'演练日',0,6944)*DAY;
  const anomalies: Anomaly[] = [];
  for (const dispatch of Object.values(state.dispatches)) {
    const bid = get(state.bids,dispatch.bid,'承诺');
    if (bid.from<from || bid.from>=from+DAY) continue;
    const chain = priorStatements(state,dispatch.id);
    let expectedPrevious: string | undefined;
    let overall = 0;
    const siteTotals = new Map<string,number>();
    for (const statement of chain) {
      if (statement.supersedes!==expectedPrevious) anomalies.push({
        type:'statement_chain',ref:statement.id,detail:'前次账单不连续',
      });
      const sum = statement.lines.reduce((total,row)=>total+row.paymentCents-row.chargeCents,0);
      if (sum!==statement.payable) anomalies.push({
        type:'statement_sum',ref:statement.id,detail:String(sum),
      });
      overall+=statement.delta;
      if (overall!==sum) anomalies.push({
        type:'delta_sum',ref:statement.id,detail:String(overall),
      });
      siteTotals.clear();
      for (const row of siteAmounts(statement)) siteTotals.set(row.site,row.payable);
      for (const line of statement.lines) {
        const activation = dispatch.schedule.find(row=>row.resource===line.resource && row.site===line.site
          && row.from<=line.slot && row.until>line.slot && row.allocation===line.allocation);
        if (!activation || activation.powerW!==line.watts) {
          anomalies.push({type:'statement_activation',ref:statement.id,detail:line.resource+' '+line.slot});
        }
      }
      if ([...siteTotals.values()].reduce((total,x)=>total+x,0)!==overall) anomalies.push({
        type:'site_sum',ref:statement.id,detail:'分站净额不等于总额',
      });
      expectedPrevious=statement.id;
    }
  }
  return anomalies;
}

export function controlReport(state:State, day:number) {
  const booking = checkBooking(state,day);
  const accounting = checkAccounts(state,day);
  return {day, at:state.clock, booking, accounting, ok:!booking.length && !accounting.length};
}
