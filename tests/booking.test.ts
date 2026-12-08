import assert from 'node:assert/strict';
import test from 'node:test';
import type { Availability, Bid, Dispatch } from '../src/model.js';
import { availablePower, acceptedSlices, capacityPreview } from '../src/booking/capacity.js';
import { previewPlan } from '../src/booking/planning.js';
import { checkBooking } from '../src/readiness/control.js';
import { expectRule, finance, north, Office, planner, south } from './support.js';

test('多资源承诺须经过站点功率上限，失败不占用任何资源',t=>{
  const office=new Office(t).seed(4500);
  office.avail();
  office.avail('battery');
  const seq=office.db().read().seq;
  expectRule(()=>office.reserve({
    targetW:5000,allocation:[{resource:'heat-coil',powerW:3000},{resource:'battery',powerW:2000}],
  }),'capacity_unavailable');
  assert.equal(office.db().read().seq,seq);
  const empty=acceptedSlices(office.state());
  assert.deepEqual(empty,[]);
  const a=office.reserve({targetW:4500,allocation:[
    {resource:'heat-coil',powerW:3000},{resource:'battery',powerW:1500},
  ]});
  assert.equal(a.stage,'reserved');
  assert.deepEqual(a.allocations.map(row=>row.powerW),[3000,1500]);
  assert(a.allocations.every(row=>row.availabilityRev===1));
  assert.deepEqual(checkBooking(office.state(),0),[]);
});

test('日用量与站点限额独立，恢复间隔包含恰好相贴的边界',t=>{
  const office=new Office(t).seed();
  office.avail('heat-coil',15,180,{energyWm:100000});
  office.reserve();
  expectRule(()=>office.reserve({id:'too-early',from:75,until:90}),'capacity_unavailable');
  const ok=office.reserve({id:'rest-satisfied',from:90,until:105});
  assert.equal(ok.from,90);
  expectRule(()=>office.reserve({id:'too-much',from:135,until:150,targetW:800,
    allocation:[{resource:'heat-coil',powerW:800}]}),'capacity_unavailable');
  const smaller=office.reserve({id:'fits-budget',from:135,until:150,targetW:600,
    allocation:[{resource:'heat-coil',powerW:600}]});
  assert.equal(smaller.allocations[0]?.powerW,600);
  const state=office.state();
  const daily=Object.values(state.availability)[0] as Availability;
  const proposed={...smaller,from:180,until:195};
  const result=availablePower(state,daily,proposed,acceptedSlices(state));
  assert.equal(result.watts,0);
  assert.match(result.reason ?? '',/窗口/);
});

test('阻止跨日、错误的方向版本和不同站点擅自回报',t=>{
  const office=new Office(t).seed();
  expectRule(()=>office.avail('heat-coil',1425,1455),'cross_day');
  expectRule(()=>office.send(south,'availability.declare',{
    resource:'heat-coil',from:15,until:180,reduceW:5000,increaseW:0,energyWm:300000,rev:0,
  }),'site_forbidden',403);
  expectRule(()=>office.reserve({programRevision:9}),'stale_revision');
  expectRule(()=>office.reserve({from:31}),'invalid_slot',400);
  expectRule(()=>office.send(finance,'clock.advance',{at:43}),'forbidden',403);
  assert.equal(office.state().clock,0);
  office.avail();
  expectRule(()=>office.reserve({
    targetW:4000,allocation:[{resource:'heat-coil',powerW:2000},{resource:'heat-coil',powerW:2000}],
  }),'resource_duplicated');
  assert.equal(Object.keys(office.state().bids).length,0);
});

test('申报换版不得无故削减旧承诺，资源资格也不能直接被移除',t=>{
  const office=new Office(t).seed();
  office.avail();
  office.reserve();
  expectRule(()=>office.avail('heat-coil',45,180,{rev:1}),'availability_commitment');
  expectRule(()=>office.avail('heat-coil',15,180,{energyWm:30000,rev:1}),'availability_energy');
  expectRule(()=>office.send(planner,'resource.configure',{resource:'heat-coil',version:1,
    enabled:false,programs:['peak']}),'outstanding_commitment');
  const newer=office.avail('heat-coil',15,165,{rev:1,energyWm:80000}) as Availability;
  assert.equal(newer.rev,2);
  assert.equal(office.state().bids['bid-one']?.allocations[0]?.availabilityRev,1);
  const view=capacityPreview(office.state(),'peak',{from:90,until:120});
  assert.equal(view.rows.find(row=>row.resource==='heat-coil')?.watts,666);
  office.clock(16);
  expectRule(()=>office.avail('heat-coil',30,180,{rev:2}),'window_already_started');
});

test('现场异常影响待调承诺，替换保持原价和生效范围',t=>{
  const office=new Office(t).seed();
  office.avail();
  office.avail('charger');
  office.reserve();
  office.program({unitCentsPerKwh:250},1);
  const result=office.send<{affected:string[]}>(north,'restriction.record',{id:'offline',resource:'heat-coil',
    from:30,until:60,reason:'演练维护'});
  assert.deepEqual(result.affected,['bid-one']);
  const replaced=office.send<{bid:Bid;before:Bid['allocations']}>(planner,'bid.replace',{bid:'bid-one',revision:1,
    reason:'有依据的替代',allocation:[{resource:'charger',powerW:2000}]});
  assert.equal(replaced.before[0]?.resource,'heat-coil');
  assert.equal(replaced.bid.allocations[0]?.resource,'charger');
  assert.equal(replaced.bid.program.unitCentsPerKwh,150);
  office.clock(30);
  expectRule(()=>office.activate(),'stale_revision');
  const dispatch=office.activate('dispatch-one','bid-one',2) as {dispatch:Dispatch};
  assert.equal(dispatch.dispatch.schedule[0]?.site,'south');
  expectRule(()=>office.send(planner,'bid.replace',{bid:'bid-one',revision:3,reason:'过时',
    allocation:[{resource:'charger',powerW:2000}]}),'commitment_locked');
});

test('计划分散使用两站实际余量，预览变更后不能签发过期分配',t=>{
  const office=new Office(t).seed(3500);
  office.avail();
  office.avail('battery');
  office.avail('charger');
  const draft={program:'peak',programRevision:1,from:30,until:60,targetW:4000,
    mode:'distribute',excluded:[],allowedSites:['north','south']};
  const preview=previewPlan(office.state(),planner,draft);
  assert.equal(preview.missingW,0);
  const northW=preview.plan.filter(row=>row.site==='north').reduce((sum,row)=>sum+row.powerW,0);
  assert.equal(northW,2000);
  assert.equal(preview.capacity.find(row=>row.site==='north')?.watts,3500);
  office.reserve({id:'first-manual',targetW:1000,allocation:[{resource:'charger',powerW:1000}]});
  expectRule(()=>office.send(planner,'plan.accept',{...draft,id:'planned-response',digest:preview.digest}),'stale_plan');
  const revised=previewPlan(office.state(),planner,draft);
  assert.equal(revised.missingW,500);
  expectRule(()=>office.send(planner,'plan.accept',{...draft,id:'planned-response',digest:revised.digest}),'plan_incomplete');
  const minimum={...draft,targetW:3500};
  const next=previewPlan(office.state(),planner,minimum);
  const result=office.send<{bid:Bid}>(planner,'plan.accept',{...minimum,id:'planned-response',digest:next.digest});
  assert.equal(result.bid.allocations.reduce((sum,row)=>sum+row.powerW,0),3500);
  assert.deepEqual(checkBooking(office.state(),0),[]);
});

test('提前撤回释放容量，错过现场窗口保留未调用原因',t=>{
  const office=new Office(t).seed();
  office.avail();
  office.reserve();
  const removed=office.send<Bid>(planner,'bid.release',{bid:'bid-one',revision:1,reason:'训练撤回'});
  assert.equal(removed.stage,'released');
  assert.equal(acceptedSlices(office.state()).length,0);
  office.reserve({id:'new-one'});
  office.clock(65);
  expectRule(()=>office.activate('dispatch-new','new-one'),'dispatch_time');
  expectRule(()=>office.send(planner,'bid.release',{bid:'new-one',revision:1,reason:'训练撤回'}),'release_locked');
  const missed=office.send<Bid>(planner,'bid.missed',{bid:'new-one',revision:1,reason:'交班发现未实际调用'});
  assert.equal(missed.stage,'final');
  assert.equal(missed.dispatch,undefined);
  assert.match(missed.reason ?? '',/未实际调用/);
});
