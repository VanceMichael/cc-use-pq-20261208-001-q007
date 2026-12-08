import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, {type TestContext} from 'node:test';
import { Roster } from '../src/http/identity.js';
import { makeServer } from '../src/http/server.js';
import { Desk } from '../src/state/journal.js';
import { expectRule, Office, planner } from './support.js';

const actors=[
  {id:'admin-demo',role:'planner',sites:[],token:'synthetic-planner-credential-test'},
  {id:'north-demo',role:'site',sites:['north'],token:'synthetic-north-credential-test'},
  {id:'meter-demo',role:'meter',sites:['south'],token:'synthetic-meter-credential-test'},
];

function launch(t:TestContext,office:Office){
  const unexpected:unknown[]=[];
  const server=makeServer(office.db(),new Roster(actors),error=>unexpected.push(error));
  server.listen(0,'127.0.0.1');
  t.after(async()=>{
    const closed=once(server,'close');
    server.close();
    await closed;
    assert.deepEqual(unexpected,[]);
  });
  return once(server,'listening').then(()=>{
    const address=server.address() as AddressInfo;
    return 'http://127.0.0.1:'+address.port;
  });
}

test('HTTP岗位访问约束对证据与规划接口一致',async t=>{
  const office=new Office(t).seed();
  office.avail();
  office.baselines();
  const url=await launch(t,office);
  const noAuth=await fetch(url+'/v1/clock');
  assert.equal(noAuth.status,401);
  assert.equal((await noAuth.json() as {code:string}).code,'unauthorized');
  const token=actors[2]?.token;
  const req={headers:{Authorization:'Bearer '+token}};
  const site=await fetch(url+'/v1/site?id=south',req);
  assert.equal(site.status,200);
  assert.equal((await site.json() as {site:string}).site,'south');
  const forbidden=await fetch(url+'/v1/evidence?resource=heat-coil&slot=30',req);
  assert.equal(forbidden.status,403);
  assert.equal((await forbidden.json() as {code:string}).code,'site_forbidden');
  const audit=await fetch(url+'/v1/audit',req);
  assert.equal(audit.status,403);
  await audit.text();
  const anonymousHealth=await fetch(url+'/health');
  assert.equal(anonymousHealth.status,200);
  assert.deepEqual(await anonymousHealth.json(),{ok:true,status:'ready'});
});

test('相同HTTP请求重试返回同一回执，变化的请求正文冲突',async t=>{
  const office=new Office(t).seed();
  office.avail();
  const url=await launch(t,office);
  const headers={Authorization:'Bearer '+actors[0]?.token,'Content-Type':'application/json'};
  const requestKey='remote-bid-request';
  const data={id:'bid-via-api',program:'peak',programRevision:1,from:30,until:60,targetW:2000,
    allocation:[{resource:'heat-coil',powerW:2000}]};
  const submit=(payload:unknown)=>fetch(url+'/v1/actions',{method:'POST',headers,body:JSON.stringify(payload)});
  const first=await submit({data,action:'bid.reserve',request:requestKey});
  const firstReceipt=await first.json() as {sequence:number;replayed:boolean};
  assert.equal(first.status,201);
  assert.equal(firstReceipt.replayed,false);
  const replay=await submit({request:requestKey,action:'bid.reserve',data:{...data,id:'bid-via-api'}});
  const replayReceipt=await replay.json() as {sequence:number;replayed:boolean};
  assert.equal(replay.status,200);
  assert.deepEqual(replayReceipt,{...firstReceipt,replayed:true});
  const conflict=await submit({request:requestKey,action:'bid.reserve',data:{...data,targetW:3000}});
  assert.equal(conflict.status,409);
  assert.equal((await conflict.json() as {code:string}).code,'idempotency_collision');
  const logs=await fetch(url+'/v1/audit?aggregate=bid-via-api&limit=1',{headers});
  const audit=await logs.json() as Array<{sequence:number;action:string}>;
  assert.deepEqual(audit.map(row=>[row.sequence,row.action]),[[firstReceipt.sequence,'bid.reserve']]);
});

test('两个数据库连接按真实提交顺序看到相同承诺，拒绝的业务过程不消耗快照序号',t=>{
  const office=new Office(t).seed();
  office.avail();
  const second=new Desk(office.path);
  try {
    const firstSeq=second.read().seq;
    office.reserve();
    assert.equal(second.read().state.bids['bid-one']?.stage,'reserved');
    expectRule(()=>second.submit(planner,{action:'bid.reserve',request:'overlap-other',
      data:{id:'other-commitment',program:'peak',programRevision:1,from:45,until:75,
        targetW:2000,allocation:[{resource:'heat-coil',powerW:2000}]}},
    ),'capacity_unavailable');
    assert.equal(second.read().seq,firstSeq+1);
    const changed=second.submit(planner,{action:'bid.release',request:'release-other',
      data:{bid:'bid-one',revision:1,reason:'其他终端确认撤回'}});
    office.restart();
    assert.equal(office.state().bids['bid-one']?.stage,'released');
    assert.equal(office.db().read().seq,changed.sequence);
    const stillThere=office.db().submit(planner,{action:'bid.release',request:'release-other',
      data:{bid:'bid-one',revision:1,reason:'其他终端确认撤回'}});
    assert.equal(stillThere.replayed,true);
    assert.equal(stillThere.sequence,changed.sequence);
  } finally {
    second.close();
  }
});

test('请求体错误不会写入快照，未知字段不默默改变处理口径',async t=>{
  const office=new Office(t).seed();
  const before=office.db().read().seq;
  const url=await launch(t,office);
  const token=actors[0]?.token;
  const bad=await fetch(url+'/v1/actions',{method:'POST',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{'});
  assert.equal(bad.status,400);
  assert.equal((await bad.json() as {code:string}).code,'invalid_json');
  const mime=await fetch(url+'/v1/actions',{method:'POST',
    headers:{Authorization:'Bearer '+token,'Content-Type':'text/plain'},body:'{}'});
  assert.equal(mime.status,415);
  await mime.text();
  const unexpected=await fetch(url+'/v1/actions',{method:'POST',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({request:'bad-field',action:'clock.advance',data:{at:40,future:false}})});
  assert.equal(unexpected.status,400);
  assert.equal((await unexpected.json() as {code:string}).code,'unexpected_field');
  assert.equal(office.db().read().seq,before);
  assert.equal(office.state().clock,0);
});

test('名册拒绝重复凭据和无范围的现场角色',()=>{
  expectRule(()=>new Roster([actors[0],{...actors[1],token:actors[0]?.token}]),'duplicate_account',400);
  expectRule(()=>new Roster([{...actors[2],sites:[]}]),'invalid_account',400);
});
