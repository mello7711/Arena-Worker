import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../desktop/mcp-runtime/extension/background.js',import.meta.url),'utf8');
function fixture(message){
 let fallbacks=0,detaches=0;
 const context=vm.createContext({arenaControlEpoch:4,chrome:{debugger:{async attach(){throw new Error(message)},async detach(){detaches++}}},async pageWheelFallback(tab,delta,epoch){fallbacks++;return {ok:true,transport:'page-scroll',moved:delta}}});
 vm.runInContext(source.slice(source.indexOf('async function cdpWheelScroll('),source.indexOf('async function act(')),context);
 return {context,fallbacks:()=>fallbacks,detaches:()=>detaches};
}
test('occupied debugger falls back without detaching the other owner',async()=>{
 const f=fixture('Another debugger is already attached');const result=await f.context.cdpWheelScroll(1,450,4);assert.equal(result.ok,true);assert.equal(result.transport,'page-scroll');assert.equal(result.moved,450);assert.equal(f.fallbacks(),1);assert.equal(f.detaches(),0);
});
test('permission errors remain visible and do not trigger the debugger fallback',async()=>{
 const f=fixture('Cannot access a chrome:// URL');const result=await f.context.cdpWheelScroll(1,450,4);assert.equal(result.ok,false);assert.equal(f.fallbacks(),0);
});
test('page fallback refuses an interrupted control generation',async()=>{
 const ctx=vm.createContext({arenaControlEpoch:5});vm.runInContext(source.slice(source.indexOf('async function pageWheelFallback('),source.indexOf('// 原生滚轮')),ctx);
 const result=await ctx.pageWheelFallback(1,200,4);assert.equal(result.ok,false);assert.match(result.error,/USER_CONTROL/);
});
