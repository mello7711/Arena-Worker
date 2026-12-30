import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../desktop/mcp-runtime/extension/background.js',import.meta.url),'utf8');
function runtime(){
 const timers=new Map(),restored=[];let sequence=0;
 const context={setInterval(){},send(){},setTimeout(fn,ms){assert.equal(ms,10000);timers.set(++sequence,fn);return sequence;},clearTimeout(id){timers.delete(id);},chrome:{runtime:{onMessage:{addListener(fn){context.message=fn;}}},tabs:{onRemoved:{addListener(fn){context.remove=fn;}},onUpdated:{addListener(){}}},scripting:{executeScript:async v=>{if(v.args?.[0]===false)restored.push(v.target.tabId);}}},cursorInject:async()=>true,cursorCall:async()=>{}};
 vm.createContext(context);vm.runInContext(source.slice(source.indexOf('const ARENA_HIDE_POINTER_CSS'),source.indexOf('async function act')),context);
 return {context,timers,restored};
}
test('each controlled tab restores its own pointer ten seconds after its action',async()=>{
 const {context:c,timers,restored}=runtime();
 await c.arenaTouchCursor(10);c.arenaCursorRelease(10);
 await c.arenaTouchCursor(20);c.arenaCursorRelease(20);
 assert.equal(timers.size,2);
 for(const fn of [...timers.values()])fn();
 assert.deepEqual(restored,[10,20]);
});

test('release restores every tab and invalidates in-flight input before a desktop handoff',async()=>{
 const {context:c,timers,restored}=runtime();
 await c.arenaTouchCursor(10);c.arenaCursorRelease(10);
 await c.arenaTouchCursor(20);c.arenaCursorRelease(20);
 await c.arenaReleaseAll();
 assert.equal(timers.size,0);
 assert.deepEqual(restored,[10,20]);
 assert.equal(vm.runInContext('arenaControlEpoch',c),1);
 assert.equal(vm.runInContext('arenaCursorTabs.size',c),0);
});

test('trusted page takeover releases browser input and discards its remembered tabs',async()=>{
 const {context:c,restored}=runtime();
 await c.arenaTouchCursor(10);
 c.message({t:'arena-control-interrupted'},{tab:{id:10}});
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(restored,[10]);
 assert.equal(vm.runInContext('arenaControlEpoch',c),1);
});
test('a repeated action cancels only its tab timer and closing a tab clears its timer',async()=>{
 const {context:c,timers}=runtime();
 await c.arenaTouchCursor(10);c.arenaCursorRelease(10);
 await c.arenaTouchCursor(20);c.arenaCursorRelease(20);
 await c.arenaTouchCursor(10);assert.equal(timers.size,1);
 c.arenaCursorRelease(10);c.remove(10);assert.equal(timers.size,1);
});

test('overlapping operations on a tab restore its pointer only after the last operation',async()=>{
 const {context:c,timers}=runtime();
 c.arenaCursorBegin(10);await c.arenaTouchCursor(10);
 c.arenaCursorBegin(10);await c.arenaTouchCursor(10);
 c.arenaCursorRelease(10);assert.equal(timers.size,0);
 c.arenaCursorRelease(10);assert.equal(timers.size,1);
 c.arenaCursorBegin(10);assert.equal(timers.size,0);
 c.arenaCursorRelease(10);assert.equal(timers.size,1);
});
