import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type { Dispatch, Line, Reading, Statement } from '../src/model.js';
import { quote, reconcile } from '../src/finance/settlement.js';
import { exportBook } from '../src/finance/export.js';
import { prepareClose, closedDay } from '../src/finance/period.js';
import { statementProof } from '../src/finance/verify.js';
import { controlReport } from '../src/readiness/control.js';
import { handoverReport, siteCertificate } from '../src/readiness/reports.js';
import { evidenceQueue } from '../src/readiness/meter-work.js';
import { expectRule, finance, meter, north, Office, planner } from './support.js';

const dispatchId='dispatch-one';

function desk(t:TestContext, steps?:{direction:'increase'; toleranceW:number}, baseline=true) {
  const office=new Office(t).seed();
  if(steps) office.program(steps,1);
  office.avail();
  office.reserve({programRevision:steps?2:1});
  if(baseline) office.baselines();
  office.clock(30);
  office.activate();
  return office;
}
function preview(o:Office) {
  const state=o.state();
  return quote(state,state.dispatches[dispatchId] as Dispatch);
}
function issue(o:Office,id:string,extra:Record<string,unknown>={}) {
  const view=preview(o);
  return o.send<Statement>(finance,'statement.issue',{id,dispatch:dispatchId,
    digest:view.digest,expected:view.payable,...extra});
}

test('逐时段计算容差、兑现上限与反向偏差，先签后补保持历史原样',t=>{
  const office=desk(t);
  const open=preview(office);
  assert.equal(open.complete,false);
  assert.deepEqual(open.issues.map(row=>row.reason),['no_reading','no_reading']);
  expectRule(()=>issue(office,'statement-first'),'before_cutoff');
  office.clock(60);
  office.readings('heat-coil',[30],2000);
  office.readings('heat-coil',[45],5800);
  const ready=preview(office);
  assert.equal(ready.complete,true);
  assert.deepEqual(ready.lines.map(row=>row.verifiedWm),[30000,0]);
  assert.deepEqual(ready.lines.map(row=>row.shortWm),[0,28500]);
  assert.equal(ready.payable,28);
  office.clock(70);
  const first=issue(office,'statement-first');
  office.program({unitCentsPerKwh:900,penaltyCentsPerKwh:500},1);
  office.send(meter,'reading.record',{resource:'heat-coil',slot:45,watts:2900,source:'verified-45',
    reason:'计量岗复核',revision:1});
  const revised=preview(office);
  assert.equal(revised.program.unitCentsPerKwh,150);
  assert.equal(revised.payable,146);
  expectRule(()=>issue(office,'statement-next',{supersedes:'wrong-bill',reason:'原错误读数'}),'wrong_previous');
  const renewed=issue(office,'statement-next',{supersedes:'statement-first',reason:'原错误读数'});
  assert.equal(renewed.delta,118);
  assert.deepEqual(office.state().statements['statement-first'],JSON.parse(JSON.stringify(first)));
  assert.equal(reconcile(office.state(),dispatchId).balanced,true);
  const historical=statementProof(office.state(),'statement-first');
  assert.equal(historical.ok,true);
  assert.equal(historical.references[1]?.reading?.watts,5800);
  assert.equal(statementProof(office.state(),'statement-next').references[1]?.reading?.watts,2900);
});

test('针对增用方向计算实际差值，容差不增加已交付电量',t=>{
  const office=desk(t,{direction:'increase',toleranceW:250});
  office.clock(70);
  office.readings('heat-coil',[30],5000);
  office.readings('heat-coil',[45],6600);
  const bill=issue(office,'bill-increase');
  assert.deepEqual(bill.lines.map(row=>row.verifiedWm),[3000,27000]);
  assert.deepEqual(bill.lines.map(row=>row.shortWm),[23250,0]);
  assert.deepEqual(bill.lines.map(row=>row.paymentCents),[7,67]);
  assert.equal(bill.lines[0]?.chargeCents,38);
  assert.equal(bill.payable,36);
  assert.equal(siteCertificate(office.state(),bill.id,'north').current,36);
});

test('签发前需要最新的预览摘要，作废原计量后回到待补证',t=>{
  const office=desk(t);
  office.clock(70);
  office.readings();
  const view=preview(office);
  office.send<Reading>(meter,'reading.reject',{resource:'heat-coil',slot:30,revision:1,reason:'表号与现场不符'});
  const current=preview(office);
  assert.notEqual(current.digest,view.digest);
  assert.equal(current.issues[0]?.reason,'rejected_reading');
  expectRule(()=>issue(office,'invalid-issue'),'pending_evidence');
  office.send(meter,'reading.record',{resource:'heat-coil',slot:30,revision:2,watts:3200,source:'recheck-30',reason:'新表号记录'});
  expectRule(()=>issue(office,'stale-issue',{digest:view.digest,expected:view.payable}),'quote_changed');
  const repaired=issue(office,'valid-issue');
  assert.equal(repaired.lines[0]?.readingRevision,3);
  assert.equal(statementProof(office.state(),repaired.id).ok,true);
  const evidence=office.state().readings['heat-coil:30'];
  assert.deepEqual(evidence?.map(r=>r.quality),['valid','rejected','valid']);
});

test('缺证与免责可按不同依据结束，下一期收到实测时可补正扣款',t=>{
  const office=desk(t);
  office.clock(45);
  office.send(meter,'meter-missing.open',{id:'missing-first',dispatch:dispatchId,resource:'heat-coil',slot:30,reason:'抄表凭据损坏'});
  expectRule(()=>office.send(planner,'meter-missing.resolve',{id:'missing-first',revision:1,decision:'charge',
    reason:'未取得可用计量'}),'before_cutoff');
  office.send(north,'restriction.record',{id:'heat-trouble',resource:'heat-coil',from:45,until:75,reason:'设备台账临时停止'});
  office.clock(60);
  office.send(planner,'dispatch.excuse',{id:'excuse-second',dispatch:dispatchId,resource:'heat-coil',
    from:45,until:60,reason:'现场证明覆盖此时段',restriction:'heat-trouble'});
  assert.equal(preview(office).issues.length,1);
  assert.equal(evidenceQueue(office.state(),north,0).open,1);
  office.clock(70);
  office.send(planner,'meter-missing.resolve',{id:'missing-first',revision:1,decision:'charge',reason:'按约扣收'});
  const original=issue(office,'statement-first');
  assert.equal(original.lines[0]?.shortageCase,'missing-first');
  assert.equal(original.lines[0]?.readingRevision,undefined);
  assert.equal(original.lines[1]?.excuse,'excuse-second');
  assert.equal(original.lines[1]?.chargeCents,0);
  assert.equal(evidenceQueue(office.state(),north,0).open,0);
  expectRule(()=>office.send(planner,'dispatch.excuse',{id:'excuse-late',dispatch:dispatchId,resource:'heat-coil',
    from:45,until:60,reason:'已出凭证',restriction:'heat-trouble'}),'closed_evidence');
  office.clock(1440);
  office.readings('heat-coil',[30]);
  const changed=issue(office,'statement-late',{supersedes:original.id,reason:'复核抄表补到'});
  assert.notEqual(changed.lines[0]?.shortageCase,'missing-first');
  assert(changed.delta>0);
  assert.equal(statementProof(office.state(),original.id).ok,true);
  assert.equal(statementProof(office.state(),changed.id).ok,true);
});

test('账期只包含实际签发净额，过日补正接续原站凭证和交接',t=>{
  const office=desk(t);
  office.clock(70);
  office.readings();
  const first=issue(office,'bill-original');
  const exports=exportBook(office.state(),0);
  assert.equal(exports.netCents,first.payable);
  assert.equal(exports.lines[0]?.deploymentDay,0);
  office.clock(1440);
  const close=prepareClose(office.state(),0);
  assert.equal(close.maySign,true);
  const request={day:0,digest:close.book.digest,expectedCents:close.book.netCents,
    comment:'交接核过',carryCount:0};
  expectRule(()=>office.send(finance,'day.seal',{...request,carryCount:1}),'period_carry_changed');
  office.send(finance,'day.seal',request);
  expectRule(()=>office.send(finance,'day.seal',request),'period_closed_or_active');
  office.send(meter,'baseline.set',{resource:'heat-coil',slot:30,watts:4700,basis:'比对基线原记录',
    revision:1,correction:'经观察误录'});
  const update=issue(office,'bill-update',{supersedes:first.id,reason:'计量修订'});
  const old=closedDay(office.state(),0);
  assert.equal(old.intact,true);
  assert.equal(old.sealed.netCents,first.payable);
  const next=exportBook(office.state(),1);
  assert.equal(next.netCents,update.delta);
  assert.equal(next.lines[0]?.earlier,first.id);
  assert.equal(next.lines[0]?.deploymentDay,0);
  assert.equal(handoverReport(office.state(),1).sites.find(row=>row.site==='north')?.adjustmentNet,update.delta);
  assert.equal(controlReport(office.state(),0).ok,true);
  office.restart();
  assert.equal(closedDay(office.state(),0).intact,true);
});

test('未按时采基线只能按缺证处置，早停只核实际承诺且归还未来容量',t=>{
  const office=desk(t,undefined,false);
  office.clock(35);
  const stopped=office.send<Dispatch>(planner,'dispatch.stop',{id:dispatchId,revision:1,endAt:45,reason:'模拟提前停调'});
  assert.equal(stopped.schedule[0]?.until,45);
  expectRule(()=>office.send(meter,'baseline.set',{resource:'heat-coil',slot:30,watts:4800,
    basis:'事后估算',revision:0,correction:'没有旧表'}),'baseline_missing_before_start');
  office.clock(55);
  assert.equal(preview(office).issues[0]?.reason,'no_baseline');
  assert.equal(preview(office).issues.length,1);
  office.send(meter,'meter-missing.open',{id:'missing-base',dispatch:dispatchId,resource:'heat-coil',slot:30,reason:'原基线文件缺失'});
  office.send(planner,'meter-missing.resolve',{id:'missing-base',revision:1,decision:'charge',reason:'到了补报截止'});
  const billed=issue(office,'bill-early-stop');
  assert.equal(billed.lines.length,1);
  assert.equal((billed.lines[0] as Line).shortageCase,'missing-base');
  assert.equal(controlReport(office.state(),0).ok,true);
});
