import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { request } from 'node:http';
import { Roster } from './http/identity.js';
import { makeServer } from './http/server.js';
import { Desk } from './state/journal.js';
import type { Line } from './model.js';

const actors = [
  { id:'planner-demo',role:'planner',sites:[],token:'synthetic-rehearsal-planner-01' },
  { id:'site-demo',role:'site',sites:['school','library'],token:'synthetic-rehearsal-site-01' },
  { id:'meter-demo',role:'meter',sites:['school','library'],token:'synthetic-rehearsal-meter-01' },
  { id:'ledger-demo',role:'finance',sites:[],token:'synthetic-rehearsal-finance-01' },
] as const;

const temp = await mkdtemp(join(tmpdir(),'flex-desk-demo-'));
const desk = new Desk(join(temp,'office.sqlite'));
const server = makeServer(desk,new Roster(actors));
const unexpected: unknown[] = [];
server.on('clientError',error=>unexpected.push(error));
let serial=0;
try {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=(server.address() as AddressInfo).port;

  function call(role:typeof actors[number]['role'], path:string, expected:number, raw?:unknown):Promise<unknown>{
    const actor=actors.find(row=>row.role===role);
    assert(actor);
    const body=raw===undefined ? undefined : JSON.stringify(raw);
    return new Promise((resolve,reject)=>{
      const req=request({
        host:'127.0.0.1',port,path,method:body ? 'POST' : 'GET',agent:false,
        headers:{Authorization:'Bearer '+actor.token,
          ...(body ? {'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)} : {})},
      },response=>{
        const chunks:Buffer[]=[];
        response.on('data',(chunk:Buffer)=>chunks.push(chunk));
        response.once('error',reject);
        response.on('end',()=>{
          try {
            const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));
            assert.equal(response.statusCode,expected,JSON.stringify(value));
            resolve(value);
          } catch(error) { reject(error); }
        });
      });
      req.setTimeout(10_000,()=>req.destroy(new Error('本地演练请求超时')));
      req.on('error',reject);
      req.end(body);
    });
  }

  const apply=(role:typeof actors[number]['role'],action:string,data:object,status=201,requestKey?:string)=>
    call(role,'/v1/actions',status,{request:requestKey ?? 'demo-'+(++serial),action,data});
  const progress=(at:number)=>apply('planner','clock.advance',{at});
  await apply('planner','site.register',{id:'school',name:'实验学校',circuit:'west',reduceLimit:6000,increaseLimit:6000});
  await apply('planner','site.register',{id:'library',name:'社区图书馆',circuit:'west',reduceLimit:5000,increaseLimit:5000});
  await apply('planner','program.configure',{id:'evening',name:'晚峰削减',direction:'reduce',
    unitCentsPerKwh:120,penaltyCentsPerKwh:50,toleranceW:100,graceMinutes:10,revision:0});
  await apply('planner','resource.register',{id:'heat-store',name:'储热负荷',site:'school',kind:'load',
    rampW:4000,minRestSlots:1,programs:['evening']});
  await apply('planner','resource.register',{id:'book-battery',name:'台账储能',site:'library',kind:'battery',
    rampW:4000,minRestSlots:2,programs:['evening']});
  for (const resource of ['heat-store','book-battery']) {
    await apply('site','availability.declare',{resource,from:15,until:120,reduceW:4000,increaseW:0,energyWm:300000,rev:0});
    for (const slot of [30,45]) {
      await apply('meter','baseline.set',{resource,slot,watts:5000,basis:'合成运营日记录',revision:0});
    }
  }
  const booking={id:'market-bid',program:'evening',programRevision:1,from:30,until:60,
    targetW:5000,allocation:[{resource:'heat-store',powerW:2000},{resource:'book-battery',powerW:3000}]};
  await apply('planner','bid.reserve',booking,201,'reserve-booking');
  const replay=await apply('planner','bid.reserve',booking,200,'reserve-booking') as {replayed:boolean};
  assert.equal(replay.replayed,true);
  await progress(30);
  await apply('planner','dispatch.activate',{id:'actual-response',bid:'market-bid',revision:1});
  await progress(60);
  for(const resource of ['heat-store','book-battery']){
    for(const slot of [30,45]){
      await apply('meter','reading.record',{resource,slot,watts:resource==='heat-store' ? 3300 : 2100,
        source:resource+'-'+slot,revision:0});
    }
  }
  const preview=await call('finance','/v1/quote?dispatch=actual-response',200) as {digest:string; payable:number; lines:Line[]};
  assert.equal(preview.lines.length,4);
  assert(preview.lines.some(row=>row.chargeCents>0));
  await apply('finance','statement.issue',{id:'bill-initial',dispatch:'actual-response',
    digest:preview.digest,expected:preview.payable},409);
  await progress(70);
  await apply('finance','statement.issue',{id:'bill-initial',dispatch:'actual-response',
    digest:preview.digest,expected:preview.payable});
  const certificate=await call('site','/v1/site-certificate?statement=bill-initial&site=school',200) as {lines:Line[]};
  assert(certificate.lines.every(line=>line.site==='school'));
  await progress(1440);
  const report=await call('finance','/v1/day-preview?day=0',200) as
    {book:{digest:string;netCents:number}; carry:unknown[]; maySign:boolean};
  assert(report.maySign);
  await apply('finance','day.seal',{day:0,digest:report.book.digest,expectedCents:report.book.netCents,
    carryCount:report.carry.length,comment:'演练交班已核对'});
  await apply('meter','reading.record',{resource:'heat-store',slot:45,watts:3100,revision:1,
    source:'corrected-meter-proof',reason:'复核训练设备的有效抄表记录'});
  const revised=await call('finance','/v1/quote?dispatch=actual-response',200) as {payable:number;digest:string};
  await apply('finance','statement.issue',{id:'bill-amended',dispatch:'actual-response',supersedes:'bill-initial',
    digest:revised.digest,expected:revised.payable,reason:'复核合成计量差额'});
  const closed=await call('finance','/v1/day-seal?day=0',200) as {intact:boolean};
  assert.equal(closed.intact,true);
  const reconciliation=await call('finance','/v1/reconcile?dispatch=actual-response',200) as {accumulated:number;balanced:boolean};
  assert.equal(reconciliation.accumulated,revised.payable);
  assert.equal(reconciliation.balanced,true);
  const control=await call('planner','/v1/control?day=0',200) as {ok:boolean};
  assert.equal(control.ok,true);
  assert.deepEqual(unexpected,[]);
  console.log('本地演练完成。两个站点的承诺、采表、差额、跨期追账与日结凭据均已核对。');
} finally {
  const closing=once(server,'close');
  server.close();
  await closing;
  desk.close();
  await rm(temp,{recursive:true,force:true});
}
