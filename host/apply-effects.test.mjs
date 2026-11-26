import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { applyDeadlineGate } from './apply-gate.mjs';
import { finishApplyEffects, abortApplyEffects, registerApplyEffect, registerApplyValue } from './apply-effects.mjs';

test('successful apply joins participants and recursively resolves deferred return fields',async()=>{
  const gate={active:true};let flushed=0;
  const deferred={};registerApplyValue(deferred,async()=>{assert.equal(flushed,1);return 7;});
  const result=await applyDeadlineGate.run({flowId:'f',applyGate:gate},async()=>{
    const effect={flush:async()=>{flushed++;}};
    registerApplyEffect(effect,'f');registerApplyEffect(effect,'f');
    return finishApplyEffects({nested:[deferred],ordinary:'ok'},gate);
  });
  assert.deepEqual(result,{nested:[7],ordinary:'ok'});assert.equal(flushed,1);
});

test('abort reaches only current apply effects; cross-flow and expired calls rejected',()=>{
  const gate={active:true};let aborted;
  applyDeadlineGate.run({flowId:'f',applyGate:gate},()=>{
    assert.throws(()=>registerApplyEffect({},'another'),{code:'HOST_APPLY_INACTIVE'});
    registerApplyEffect({abort:cause=>{aborted=cause;}},'f');
    const cause=new Error('failure');abortApplyEffects(gate,cause);assert.equal(aborted,cause);
    gate.active=false;assert.throws(()=>registerApplyEffect({},'f'),{code:'HOST_APPLY_INACTIVE'});
  });
});

test('deferred results traverse VM data records without flattening capability instances',async()=>{
  class Capability {
    constructor() { Object.defineProperty(this, 'unsafe', {enumerable:true,get(){throw Error('must not traverse capability');}}); }
    method(){return 'retained';}
  }
  const capability=new Capability(), deferred={};
  registerApplyValue(deferred,async()=>7);
  const value=vm.runInNewContext('({nested:[deferred,capability],plain:Object.create(null)})',{deferred,capability});
  const result=await finishApplyEffects(value,{active:true});
  assert.equal(result.nested[0],7);
  assert.equal(result.nested[1],capability);
  assert.equal(result.nested[1].method(),'retained');
  assert.deepEqual(result.plain,{});
});
