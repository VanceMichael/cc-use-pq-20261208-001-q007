import assert from 'node:assert/strict';
import test from 'node:test';
import type { Checkpoint } from '../src/model.js';
import { checkpointDesk, checkpointPreview } from '../src/readiness/checkpoints.js';
import { restrictionDesk } from '../src/readiness/restriction-desk.js';
import { expectRule, north, Office, planner, south } from './support.js';

test('交班待办变化时旧摘要不能接班，以转交说明衔接后续动作',t=>{
  const office=new Office(t).seed();
  office.avail();
  office.reserve();
  const view=checkpointPreview(office.state(),planner,'bid-one','north');
  assert.deepEqual(view.concerns.map(row=>[row.kind,row.affectedAt]),[['baseline',30],['baseline',45]]);
  const item=office.send<Checkpoint>(planner,'checkpoint.file',{id:'work-first',bid:'bid-one',site:'north',
    digest:view.digest,summary:'收集时段基线'});
  expectRule(()=>office.send(south,'checkpoint.ack',{id:item.id,revision:1,digest:item.digest,note:'错误站点'}),'checkpoint_forbidden',403);
  office.baselines('heat-coil',[30]);
  expectRule(()=>office.send(north,'checkpoint.ack',{id:item.id,revision:1,digest:item.digest,note:'基线未核完'}),'checkpoint_changed');
  office.send(planner,'checkpoint.close',{id:item.id,revision:1,reason:'一段已经补齐',disposition:'replaced'});
  const next=checkpointPreview(office.state(),north,'bid-one','north');
  assert.equal(next.concerns.length,1);
  const second=office.send<Checkpoint>(planner,'checkpoint.file',{id:'work-next',bid:'bid-one',site:'north',
    digest:next.digest,summary:'等待45时段基线'});
  office.send(north,'checkpoint.ack',{id:second.id,revision:1,digest:second.digest,note:'本班跟进'});
  expectRule(()=>office.send(planner,'checkpoint.close',{id:second.id,revision:2,reason:'还缺证',disposition:'resolved'}),'checkpoint_pending');
  office.baselines('heat-coil',[45]);
  office.send(planner,'checkpoint.close',{id:second.id,revision:2,reason:'基线齐全',disposition:'resolved'});
  const desk=checkpointDesk(office.state(),north,'north');
  assert.equal(desk.open,0);
  assert.deepEqual(desk.rows.map(row=>row.disposition),['replaced','resolved']);
  assert.equal(desk.rows[1]?.receivedBy,north.id);
});

test('异常早于响应时影响可替代事项，已调用后按免责区间切分',t=>{
  const office=new Office(t).seed();
  office.avail();
  office.avail('charger');
  office.reserve();
  office.send(north,'restriction.record',{id:'primary-fault',resource:'heat-coil',from:45,until:75,reason:'训练异常'});
  const early=restrictionDesk(office.state(),north,'north',0);
  assert.equal(early.blocks[0]?.recoverable[0]?.bid,'bid-one');
  assert.equal(early.blocks[0]?.called.length,0);
  office.clock(30);
  expectRule(()=>office.activate(),'resource_restricted');
  office.clock(50);
  office.send(north,'restriction.end',{id:'primary-fault',endedAt:47});
  const current=restrictionDesk(office.state(),planner,'north',0);
  assert.equal(current.blocks[0]?.active,false);
  assert.equal(current.blocks[0]?.immediate[0]?.cutoff,60);
  expectRule(()=>restrictionDesk(office.state(),south,'north',0),'site_forbidden',403);
});
