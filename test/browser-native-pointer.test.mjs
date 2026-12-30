import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {McpManager} from '../desktop/mcp-manager.cjs';
const source=fs.readFileSync(new URL('../desktop/mcp-runtime/extension/background.js',import.meta.url),'utf8');
function fixture(failPress=false) {
 const commands=[];let attached=0,detached=0;
 const context={arenaControlEpoch:7,arenaTouchCursor:async()=>({duration:1}),cursorCall:async()=>true,setTimeout:fn=>fn(),chrome:{scripting:{executeScript:async()=>[{result:{width:1000,height:700}}]},debugger:{attach:async()=>{attached++;},detach:async()=>{detached++;},sendCommand:async(target,method,args)=>{commands.push(args.type);if(failPress&&args.type==='mousePressed')throw new Error('input failed');}}}};
 vm.createContext(context);vm.runInContext(source.slice(source.indexOf('async function nativePointer'),source.indexOf('const CURSOR_ACTIONS')),context);
 return {context,commands,attached:()=>attached,detached:()=>detached};
}
test('viewport coordinate clicks use real browser input and always detach the debugger',async()=>{
 const f=fixture();await f.context.nativePointer({tabId:1,_arenaEpoch:7,x:100,y:200,path:'straight',type:'click'});
 assert.deepEqual(f.commands,['mouseMoved','mousePressed','mouseReleased']);
 assert.equal(f.attached(),1);assert.equal(f.detached(),1);
});
test('an interrupted click still releases its mouse button and debugger session',async()=>{
 const f=fixture(true);
 await assert.rejects(f.context.nativePointer({tabId:1,_arenaEpoch:7,x:100,y:200,path:'arc',type:'click'}),/input failed/);
 assert.deepEqual(f.commands,['mouseMoved','mousePressed','mouseReleased']);assert.equal(f.detached(),1);
});
test('coordinates outside the target viewport are rejected before native input',async()=>{
 const f=fixture();
 await assert.rejects(f.context.nativePointer({tabId:1,_arenaEpoch:7,x:1001,y:200,path:'arc',type:'move'}),/outside/);
 assert.equal(f.attached(),0);
});
test('the gateway routes coordinate moves without changing selector-based clicks',async()=>{
 const manager=Object.create(McpManager.prototype),calls=[];manager._sendExt=async(action,args)=>{calls.push({action,args});return true;};
 await manager._callBrowserTool('browser_move',{tabId:1,x:10,y:20,path:'straight'});
 await manager._callBrowserTool('browser_click',{tabId:1,selector:'#button'});
 assert.equal(calls[0].action,'pointer');assert.equal(calls[0].args.type,'move');
 assert.equal(calls[1].action,'act');assert.equal(calls[1].args.selector,'#button');
 await assert.rejects(manager._callBrowserTool('browser_click',{tabId:1,selector:'#button',x:1,y:2}),/without a selector/);
});


test('virtual browser movement never sends native pointer input',async()=>{
 const f=fixture();const result=await f.context.nativePointer({tabId:1,_arenaEpoch:7,x:100,y:200,path:'arc',type:'move'});
 assert.equal(f.attached(),0);assert.deepEqual(f.commands,[]);assert.equal(result.transport,'page-virtual-pointer');
});
