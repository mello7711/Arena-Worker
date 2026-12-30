import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function cursorRuntime() {
  const nodes=[],timers=[];
  function node() { const n={style:{},appendChild(){},remove(){nodes.splice(nodes.indexOf(n),1);}}; nodes.push(n); return n; }
  const document={querySelectorAll:()=>nodes.filter(n=>n.id==='arena-cursor-host'),createElement:node,createElementNS:node,documentElement:{contains:n=>nodes.includes(n),appendChild(){}},body:{appendChild(){}}};
  const context={document,innerWidth:1000,innerHeight:800,setTimeout:(fn,ms)=>timers.push({fn,ms}),requestAnimationFrame:fn=>fn()};
  context.window=context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../desktop/mcp-runtime/extension/cursor.js',import.meta.url),'utf8'),context);
  return {context,cursor:context.__arenaCursor,timers,arrow:()=>nodes.find(n=>n.id==='arena-cursor-arrow')};
}
const target=(x,y)=>({getBoundingClientRect:()=>({left:x-10,top:y-10,width:20,height:20})});

test('a previous click animation cannot pull the cursor away from a newer target',()=>{
 const {cursor,timers,arrow}=cursorRuntime();
 cursor.click(target(100,200));
 cursor.point(target(500,600));
 for(const {fn} of timers)fn();
 assert.equal(arrow().style.transform,'translate(500px, 600px)');
});

test('a previous scroll swipe cannot overwrite a newer click position',()=>{
 const {cursor,timers,arrow}=cursorRuntime();
 cursor.swipe(null,'600');
 cursor.point(target(200,300));
 for(const {fn} of timers)fn();
 assert.equal(arrow().style.transform,'translate(200px, 300px)');
});

test('click feedback begins when the glide ends and uses a subtle press',()=>{
 const {cursor,timers,arrow}=cursorRuntime();
 cursor.click(target(100,200));
 const dur=Math.max(160,Math.min(480,160+Math.hypot(100-500,200-400)*0.35));
 const atDur=timers.filter(t2=>t2.ms===dur);
 assert.equal(atDur.length,1);
 atDur[0].fn();
 assert.match(arrow().style.transform,/translate\(100px, 200px\)/);
 assert.match(arrow().style.transform,/scale\(\.92\)/);
 const rel=timers.find(t2=>t2.ms===dur+120);
 assert.ok(rel);
 rel.fn();
 assert.match(arrow().style.transform,/scale\(1\)/);
});


test('native wheel gestures animate without also scrolling the document',()=>{
 const {context,cursor,timers}=cursorRuntime();let scrolls=0;
 context.document.documentElement.scrollHeight=5000;context.scrollBy=()=>scrolls++;
 cursor.swipe(null,'600');
 let budget=1000;while(timers.length&&budget-->0)timers.shift().fn();
 assert.ok(budget>0);assert.equal(scrolls,0);
});


test('short arc segments start at the current point instead of teleporting',()=>{
 const {cursor,timers,arrow}=cursorRuntime();
 cursor.pointAt(null,JSON.stringify({x:510,y:405,path:'arc'}));
 assert.equal(arrow().style.transform,'translate(500px, 400px)');
 let budget=1000;while(timers.length&&budget-->0)timers.shift().fn();
 assert.equal(arrow().style.transform,'translate(510px, 405px)');
});
