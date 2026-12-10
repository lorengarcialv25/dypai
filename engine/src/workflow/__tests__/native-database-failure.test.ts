import { test, expect, mock, spyOn, afterAll } from 'bun:test';
let failure: Error;
mock.module('../nodes/registry',()=>({resolveNode:async(type:string)=>({type,displayName:type,parameters:[],run:async()=>{throw failure}})}));
mock.module('../../core/engineLogPersister',()=>({engineLogPersister:{enqueue:()=>{}}}));
const {stepExecutor}=await import('../stepExecutor');
const {WorkflowContext}=await import('../context');
const {userLogNode}=await import('../../core/userLog');
const emitted=spyOn(userLogNode,'failed');
const quiet=spyOn(console,'error').mockImplementation(()=>{});
afterAll(()=>{emitted.mockRestore();quiet.mockRestore()});
for(const [node,code,message,expected] of [
 ['dypai_database','53300','too many connections for database "private"','DB_CONNECTION_LIMIT'],
 ['dypai_database','08P01','server login has been failing, cached error: too many connections for database "private"','DB_CONNECTION_LIMIT'],
 ['dypai_database','42601','SQL syntax error','42601'],
 ['set_fields','53300','customer supplied code','53300'],
]) test(`${node} ${code} preserves only classified platform database causes`,async()=>{
 failure=Object.assign(new Error(message),{code});emitted.mockClear();
 const context=new WorkflowContext({}, {id:'anonymous'}, {debug:true});context.secretsLoaded=true;
 let caught:any;try{await stepExecutor.executeStep({id:'sql',node_type:node,parameters:{operation:'query'}},context)}catch(error){caught=error}
 expect(caught).toBe(failure);expect(caught.code).toBe(expected);
 if(expected==='DB_CONNECTION_LIMIT'){
  expect(caught.cause).toEqual({code:expected,origin:'infrastructure',helper:'db',operation:'query'});
  expect(emitted.mock.calls[0]?.[2]).toHaveProperty('cause.code',expected);
 }else expect(caught.cause).toBeUndefined();
});
