import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../desktop/mcp-runtime/extension/background.js',import.meta.url),'utf8');
function fixture() {
 const elements=new Map(),timers=new Map(),listeners={},messages=[];let id=0,cancelled=0;
 elements.set('arena-cursor-host',{style:{}});
 const page={Date,Math,document:{querySelectorAll:()=>[elements.get('arena-cursor-host')],getElementById:id=>elements.get(id),createElement:()=>({remove(){elements.delete(this.id);}}),documentElement:{appendChild:el=>elements.set(el.id,el)},addEventListener:(name,fn)=>listeners[name]=fn},setTimeout(fn,ms){assert.equal(ms,2500);timers.set(++id,fn);return id;},clearTimeout:i=>timers.delete(i),chrome:{runtime:{sendMessage:async m=>messages.push(m)}},__arenaCursor:{cancel:()=>cancelled++},addEventListener:(name,fn)=>listeners[name]=fn};page.window=page;vm.createContext(page);
 const context={chrome:{scripting:{executeScript:async options=>{
   assert.equal(options.target.allFrames,true);
   page.args=options.args;vm.runInContext(`(${options.func.toString()})(...args)`,page);
 }}}};vm.createContext(context);
 vm.runInContext(source.slice(source.indexOf('async function arenaSetCursorVisible'),source.indexOf('async function arenaTouchCursor')),context);
 return {page,visible:v=>context.arenaSetCursorVisible(1,v),elements,timers,listeners,messages,cancelled:()=>cancelled};
}
test('a page restores the primary pointer by itself if extension heartbeats stop',async()=>{
 const f=fixture();await f.visible(true);
 assert.equal(f.elements.has('arena-hide-pointer-style'),false);
 [...f.timers.values()][0]();
 assert.equal(f.elements.has('arena-hide-pointer-style'),false);
 assert.equal(f.elements.get('arena-cursor-host').style.opacity,'0');
 assert.equal(f.cancelled(),1);
});
test('trusted human clicks cancel animations and reports takeover, synthetic input does not',async()=>{
 const f=fixture();await f.visible(true);
 f.listeners.pointerdown({isTrusted:false,type:'pointerdown'});
 assert.equal(f.messages.length,0);
 f.listeners.pointerdown({isTrusted:true,type:'pointerdown'});
 assert.equal(f.elements.has('arena-hide-pointer-style'),false);
 assert.equal(f.messages[0].t,'arena-control-interrupted');
});
test('heartbeat renewal leaves only one recovery timer, and explicit release removes it',async()=>{
 const f=fixture();await f.visible(true);await f.visible(true);
 assert.equal(f.timers.size,1);
 await f.visible(false);
 assert.equal(f.timers.size,0);
 assert.equal(f.elements.has('arena-hide-pointer-style'),false);
});

test('continued human typing extends the quiet period after initial takeover',async()=>{
 const f=fixture();await f.visible(true);
 f.listeners.pointerdown({isTrusted:true,type:'pointerdown'});
 f.listeners.keydown({isTrusted:true,type:'keydown'});
 assert.equal(f.messages.length,2);
 assert.equal(f.messages[1].t,'arena-control-human-activity');
 assert.equal(f.elements.has('arena-hide-pointer-style'),false);
});


test('Chrome CDP pointer restoration is ignored briefly but a real press still takes control',async()=>{
 const f=fixture();await f.visible(true);
 f.page.__arenaAutomatedPointer={x:100,y:200,until:Date.now()+250};
 f.listeners.pointermove({isTrusted:true,type:'pointermove',clientX:700,clientY:300,movementX:600,movementY:100});
 assert.equal(f.messages.length,0);assert.equal(f.elements.has('arena-hide-pointer-style'),false);
 f.listeners.pointerdown({isTrusted:true,type:'pointerdown',clientX:700,clientY:300});
 assert.equal(f.messages[0].t,'arena-control-interrupted');
});


test('human mouse movement stays independent of the virtual browser pointer',async()=>{
 const f=fixture();await f.visible(true);
 f.listeners.pointermove({isTrusted:true,type:'pointermove',clientX:800,clientY:300,movementX:700,movementY:100});
 assert.equal(f.messages.length,0);assert.equal(f.elements.get('arena-cursor-host').style.opacity,'1');
 assert.equal(f.elements.has('arena-hide-pointer-style'),false);
});
