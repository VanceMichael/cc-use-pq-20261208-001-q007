import { createHash } from 'node:crypto';
import type { State, Statement } from '../model.js';
import { canonical, DAY, int } from '../rules/input.js';
import { siteAmounts } from './settlement.js';

export interface ExportLine {
  certificate: string;
  dispatch: string;
  earlier?: string;
  at: number;
  site: string;
  previousCents: number;
  currentCents: number;
  deltaCents: number;
  deploymentDay: number;
}

function statementLines(state:State, statement:Statement): ExportLine[] {
  const previous = statement.supersedes ? state.statements[statement.supersedes] : undefined;
  const latest = new Map(siteAmounts(statement).map(row=>[row.site,row.payable]));
  const earlier = new Map(previous ? siteAmounts(previous).map(row=>[row.site,row.payable]) : []);
  const dispatch = state.dispatches[statement.dispatch];
  if (!dispatch) throw new Error('账单缺少对应响应');
  const sites = [...new Set([...latest.keys(),...earlier.keys()])].sort();
  return sites.map(site => {
    const currentCents = latest.get(site) ?? 0;
    const previousCents = earlier.get(site) ?? 0;
    return {
      certificate:statement.id, dispatch:statement.dispatch, earlier:statement.supersedes,
      at:statement.issuedAt, site, previousCents,currentCents,
      deltaCents:currentCents-previousCents, deploymentDay:Math.floor(dispatch.startedAt/DAY),
    };
  });
}

export function exportBook(state:State, day:number) {
  const from = int(day,'账期日',0,6944)*DAY;
  const statements = Object.values(state.statements)
    .filter(row=>row.issuedAt>=from && row.issuedAt<from+DAY)
    .sort((a,b)=>a.issuedAt-b.issuedAt || a.id.localeCompare(b.id));
  const lines = statements.flatMap(row=>statementLines(state,row));
  const bySite = new Map<string,number>();
  const byDispatchDay = new Map<number,number>();
  for (const row of lines) {
    bySite.set(row.site,(bySite.get(row.site) ?? 0)+row.deltaCents);
    byDispatchDay.set(row.deploymentDay,(byDispatchDay.get(row.deploymentDay) ?? 0)+row.deltaCents);
  }
  return {
    day, lines, netCents:lines.reduce((total,r)=>total+r.deltaCents,0),
    sites:[...bySite].map(([site,deltaCents])=>({site,deltaCents})),
    responseDays:[...byDispatchDay].map(([deploymentDay,deltaCents])=>({deploymentDay,deltaCents})),
    digest:createHash('sha256').update(canonical({day,lines})).digest('hex'),
  };
}
