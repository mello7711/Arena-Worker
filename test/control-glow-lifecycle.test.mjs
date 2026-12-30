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
