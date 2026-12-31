import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

function fixture() {
 const source=fs.readFileSync(new URL('../desktop/main.cjs',import.meta.url),'utf8'),pending=[];
 class Window {
  constructor(){this.shown=0;this.webContents={isLoading:()=>true,once:(event,fn)=>pending.push(fn)};}
  setAlwaysOnTop(){}setIgnoreMouseEvents(){}loadFile(){}setBounds(){}moveTop(){}hide(){}
  isDestroyed(){return false;}showInactive(){this.shown++;}
 }
 const context={BrowserWindow:Window,screen:{getPrimaryDisplay:()=>({bounds:{x:0,y:0,width:100,height:100}})},mcpManager:{controlSession:{owner:'desktop',epoch:1}},path,__dirname:'.',setTimeout(){return 1;},clearTimeout(){},trace(){}};
 vm.createContext(context);
 vm.runInContext('let glowWin=null,glowTimer=null;'+source.slice(source.indexOf('function showGlow()'),source.indexOf('mcpManager.activityHandler=')),context);
 return {context,pending,window:()=>vm.runInContext('glowWin',context)};
}
test('a delayed glow window cannot reappear after input has been released',()=>{
 const f=fixture();f.context.showGlow();
 f.context.mcpManager.controlSession.owner=null;f.context.mcpManager.controlSession.epoch++;
 for(const fn of f.pending)fn();
 assert.equal(f.window().shown,0);
});
test('only the current owner can display a glow window after an async handoff',()=>{
 const f=fixture();f.context.showGlow();
 f.context.mcpManager.controlSession.owner='browser';f.context.mcpManager.controlSession.epoch++;
 f.context.showGlow();for(const fn of f.pending)fn();
 assert.equal(f.window().shown,1);
});

test('browser activity shows glow without a normal capsule, desktop shows both',()=>{
 const source=fs.readFileSync(new URL('../desktop/main.cjs',import.meta.url),'utf8');const events=[];
 const ctx=vm.createContext({mcpManager:{},clearTimeout(){},glowTimer:null,glowWin:null,capsuleResolve:null,showGlow(){events.push('glow')},showCapsule(){events.push('capsule')},destroyCapsule(){events.push('release')}});
 vm.runInContext(source.slice(source.indexOf('mcpManager.activityHandler='),source.indexOf('mcpManager.approveHandler=')),ctx);
 ctx.mcpManager.activityHandler({phase:'start',tool:'browser_click',args:{}});assert.deepEqual(events,['glow']);
 events.length=0;ctx.mcpManager.activityHandler({phase:'start',tool:'Click',args:{loc:[10,20]}});assert.deepEqual(events,['glow','capsule']);
 events.length=0;ctx.mcpManager.activityHandler({phase:'release'});assert.deepEqual(events,['release']);
});
