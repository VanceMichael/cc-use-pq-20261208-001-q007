import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TestContext } from 'node:test';
import type { Actor, Bid, Program } from '../src/model.js';
import { RuleError } from '../src/rules/input.js';
import { Desk } from '../src/state/journal.js';

export const planner:Actor={id:'planning',role:'planner',sites:[]};
export const meter:Actor={id:'metering',role:'meter',sites:['north','south']};
export const north:Actor={id:'north-site',role:'site',sites:['north']};
export const south:Actor={id:'south-site',role:'site',sites:['south']};
export const finance:Actor={id:'finance',role:'finance',sites:[]};

export function expectRule(run:()=>unknown, code:string, status=409){
  assert.throws(run,(error:unknown)=>{
    assert(error instanceof RuleError);
    assert.equal(error.status,status);
    assert.equal(error.code,code);
    return true;
  });
}

export class Office {
  private requestNo=0;
  private service:Desk;
  path:string;

  constructor(t:TestContext){
    const folder=mkdtempSync(join(tmpdir(),'flex-suite-'));
    this.path=join(folder,'desk.sqlite');
    this.service=new Desk(this.path);
    t.after(()=>{
      this.service.close();
      rmSync(folder,{recursive:true,force:true});
    });
  }

  state(){
    return this.service.read().state;
  }

  db(){
    return this.service;
  }

  restart(){
    this.service.close();
    this.service=new Desk(this.path);
  }

  send<T=unknown>(actor:Actor, action:string, data:object, request?:string){
    return this.service.submit(actor,{request:request ?? 'test-'+(++this.requestNo),action,data}).value as T;
  }

  clock(at:number){
    return this.send(planner,'clock.advance',{at});
  }

  seed(siteLimit=6000){
    this.send(planner,'site.register',{id:'north',name:'北站',reduceLimit:siteLimit,increaseLimit:siteLimit,circuit:'ring-one'});
    this.send(planner,'site.register',{id:'south',name:'南站',reduceLimit:9000,increaseLimit:9000,circuit:'ring-one'});
    this.program();
    this.resource('heat-coil','north',2,'load');
    this.resource('battery','north',0,'battery');
    this.resource('charger','south',0,'charger');
    return this;
  }

  program(overrides:Partial<Program>={}, revision=0){
    return this.send<Program>(planner,'program.configure',{id:'peak',name:'晚峰承诺',
      direction:'reduce',unitCentsPerKwh:150,penaltyCentsPerKwh:100,toleranceW:100,graceMinutes:10,
      ...overrides,revision});
  }

  resource(id:string, site:string, minRestSlots:number, kind:'load'|'battery'|'charger'){
    return this.send(planner,'resource.register',{id,site,name:id,kind,minRestSlots,rampW:8000,programs:['peak']});
  }

  avail(id='heat-coil', from=15, until=180, options:Record<string,unknown>={}){
    return this.send(id==='charger'?south:north,'availability.declare',{
      resource:id,from,until,reduceW:5000,increaseW:5000,energyWm:200000,rev:0,...options,
    });
  }

  reserve(data:Record<string,unknown>={}){
    return this.send<Bid>(planner,'bid.reserve',{id:'bid-one',program:'peak',programRevision:1,
      from:30,until:60,targetW:2000,allocation:[{resource:'heat-coil',powerW:2000}],...data});
  }

  baselines(resource='heat-coil', starts=[30,45], watts=4800){
    for(const slot of starts) this.send(meter,'baseline.set',{resource,slot,watts,basis:'前置训练数据',revision:0});
  }

  readings(resource='heat-coil', starts=[30,45], watts=2800){
    for(const slot of starts) this.send(meter,'reading.record',{resource,slot,watts,source:resource+'-'+slot,revision:0});
  }

  activate(id='dispatch-one', bid='bid-one', revision=1){
    return this.send(planner,'dispatch.activate',{id,bid,revision});
  }
}
