import type { Actor, DaySeal, State } from '../model.js';
import { exportBook } from './export.js';
import { fields, get, int, permit, requireRule, str, DAY } from '../rules/input.js';

export function prepareClose(state:State, day:number) {
  const from = day*DAY;
  const book = exportBook(state,day);
  const old = state.seals[String(day)];
  const carry = Object.values(state.bids)
    .filter(row=>row.from<from+DAY && row.stage!=='released' && row.stage!=='final')
    .sort((a,b)=>a.from-b.from || a.id.localeCompare(b.id))
    .map(row=>({bid:row.id,dispatch:row.dispatch,stage:row.stage,scheduledDay:Math.floor(row.from/DAY)}));
  return {
    period:day, book, earliest:from+DAY, signed:old, carry,
    maySign:state.clock>=from+DAY && !old,
  };
}

export function sealDay(state:State, actor:Actor, data:Record<string,unknown>) {
  permit(actor,'finance');
  fields(data,'day','digest','expectedCents','comment','carryCount');
  const day=int(data.day,'账期日',0,6944);
  const report=prepareClose(state,day);
  requireRule(report.maySign,'period_closed_or_active','尚未到达账期末或账期已经签发');
  requireRule(report.book.digest===str(data.digest,'明细摘要',64)
    && report.book.netCents===int(data.expectedCents,'预期净额',-1e12,1e12),
    'period_material_changed','账期明细已经变化');
  const carryCount=int(data.carryCount,'待接续份数');
  requireRule(report.carry.length===carryCount,'period_carry_changed','交接待办已经变化');
  const row:DaySeal={
    day, digest:report.book.digest, netCents:report.book.netCents, lines:report.book.lines,
    carry:report.carry, issuedAt:state.clock, issuedBy:actor.id,
    comment:str(data.comment,'交接说明'),
  };
  state.seals[String(day)]=row;
  return row;
}

export function closedDay(state:State, day:number) {
  const row=get(state.seals,String(day),'已签日结');
  const liveBook=exportBook(state,day);
  return {sealed:row, intact:row.digest===liveBook.digest && row.netCents===liveBook.netCents};
}
