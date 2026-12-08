import { createHash } from 'node:crypto';
import type { Baseline, Bid, Dispatch, Line, Reading, State, Statement } from '../model.js';
import { canonical, get, SLOT, slotKey, slots } from '../rules/input.js';

interface Finding {
  resource?: string;
  slot?: number;
  detail: string;
}

function findRevision<T extends {revision:number}>(history:T[] | undefined, version:number | undefined) {
  return version === undefined ? undefined : history?.find(row=>row.revision===version);
}

function money(units:number, rate:number) {
  return Number(BigInt(units)*BigInt(rate)/60_000n);
}

function reconstruct(state:State, dispatch:Dispatch, bid:Bid, statement:Statement, line:Line) {
  const issues: Finding[]=[];
  const at={resource:line.resource,slot:line.slot};
  const index=slotKey(line.resource,line.slot);
  const baseline=findRevision<Baseline>(state.baselines[index],line.baselineRevision);
  const reading=findRevision<Reading>(state.readings[index],line.readingRevision);
  const target=dispatch.schedule.find(row=>row.resource===line.resource && row.site===line.site
    && line.slot>=row.from && line.slot<row.until && row.allocation===line.allocation);
  if(!target || target.powerW!==line.watts){
    issues.push({...at,detail:'账单未引用确切的响应分配'});
    return {issues,baseline,reading};
  }
  if((line.baselineRevision!==undefined && !baseline)
    || (line.readingRevision!==undefined && !reading)
    || (reading && reading.watts!==line.measuredW)){
    issues.push({...at,detail:'引用的计量或基线原记录已无法读取'});
  }
  if((baseline && baseline.writtenAt>statement.issuedAt) || (reading && reading.writtenAt>statement.issuedAt)){
    issues.push({...at,detail:'引用的证据晚于签发时刻'});
  }
  let verified=0;
  let shortage=0;
  if(line.excuse){
    const row=state.excusals[line.excuse];
    if(!row || row.resource!==line.resource || row.dispatch!==dispatch.id || row.from>line.slot || row.until<=line.slot
      || row.writtenAt>statement.issuedAt){
      issues.push({...at,detail:'免责记录无法证明此时段'});
    }
  } else if(line.shortageCase){
    const row=state.missingCases[line.shortageCase];
    if(!row || row.dispatch!==dispatch.id || row.resource!==line.resource || row.slot!==line.slot
      || row.status!=='charged' || row.reviewedAt===undefined || row.reviewedAt>statement.issuedAt
      || row.baseRevision!==(line.baselineRevision ?? 0) || row.meterRevision!==(line.readingRevision ?? 0)){
      issues.push({...at,detail:'当时的缺证裁决无法证明此扣收'});
    }
    shortage=Math.max(0,target.powerW-bid.program.toleranceW)*SLOT;
  } else if(baseline && reading?.quality==='valid' && reading.watts!==undefined){
    const factor=bid.program.direction==='reduce'?1:-1;
    const response=Math.min(target.powerW,Math.max(0,(baseline.watts-reading.watts)*factor));
    verified=response*SLOT;
    shortage=Math.max(0,target.powerW-response-bid.program.toleranceW)*SLOT;
  } else {
    issues.push({...at,detail:'计量未取得证明，且没有免责或缺证扣收依据'});
  }
  const payment=money(verified,bid.program.unitCentsPerKwh);
  const deduction=money(shortage,bid.program.penaltyCentsPerKwh);
  if(line.verifiedWm!==verified || line.shortWm!==shortage ||
    line.paymentCents!==payment || line.chargeCents!==deduction){
    issues.push({...at,detail:'不能按签发时凭据重核该时段金额'});
  }
  return {issues,baseline,reading};
}

export function statementProof(state:State, id:string) {
  const statement=get(state.statements,id,'账单');
  const dispatch=get(state.dispatches,statement.dispatch,'响应单');
  const bid=get(state.bids,dispatch.bid,'承诺');
  const keys=new Set<string>();
  const findings:Finding[]=[];
  const references=statement.lines.map(line=>{
    const identity=slotKey(line.resource,line.slot);
    if(keys.has(identity)) findings.push({resource:line.resource,slot:line.slot,detail:'重复的实物响应时段'});
    keys.add(identity);
    const reconstructed=reconstruct(state,dispatch,bid,statement,line);
    findings.push(...reconstructed.issues);
    return {resource:line.resource,slot:line.slot,site:line.site,baseline:reconstructed.baseline,reading:reconstructed.reading,
      excusal:line.excuse,shortageCase:line.shortageCase};
  });
  for(const segment of dispatch.schedule){
    for(const slot of slots(segment.from,segment.until)){
      if(!keys.has(slotKey(segment.resource,slot))) findings.push({
        resource:segment.resource, slot, detail:'原分配时段缺签发明细',
      });
    }
  }
  const previous=statement.supersedes ? state.statements[statement.supersedes] : undefined;
  const payable=statement.lines.reduce((total,line)=>total+line.paymentCents-line.chargeCents,0);
  const digest=createHash('sha256').update(canonical({
    dispatch:dispatch.id, revision:dispatch.revision, program:bid.program, lines:statement.lines,
  })).digest('hex');
  if(digest!==statement.digest) findings.push({detail:'原签发摘要无法重建'});
  if(statement.supersedes && (!previous || previous.dispatch!==statement.dispatch))
    findings.push({detail:'补正的上一账单无法追溯'});
  if(payable!==statement.payable || payable-(previous?.payable ?? 0)!==statement.delta)
    findings.push({detail:'原账单金额与差额无法重建'});
  return {
    id, dispatch:dispatch.id, contract:bid.program, issuedAt:statement.issuedAt, payable, digest,
    references, findings, ok:findings.length===0,
  };
}
