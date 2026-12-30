import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {McpManager} from '../desktop/mcp-manager.cjs';
const manager=()=>Object.assign(Object.create(McpManager.prototype),{_extPending:new Map(),_extSeq:0});
function connect(m,origin='chrome-extension://'+'a'.repeat(32)){
  const s=Object.assign(new EventEmitter(),{remoteAddress:'127.0.0.1',write(){},destroy(){this.destroyed=true;}});
  m._handleExtUpgrade({url:'/ext',headers:{origin,host:'127.0.0.1:18800','sec-websocket-key':'test'}},s);
  s.message=obj=>{
    const data=Buffer.from(JSON.stringify(obj));
    s.emit('data',Buffer.concat([Buffer.from([129,128+data.length,0,0,0,0]),data]));
  };
  return s;
}
test('only local extension origins can enter the extension bridge',()=>{
  assert.equal(connect(manager(),'https://example.org').destroyed,true);
});

test('explicit tab activation forwards only a valid target to the real browser',async()=>{
 const m=manager(),calls=[];
 m._sendExt=async(action,args)=>{calls.push({action,args});return true;};
 await assert.rejects(m._callBrowserTool('browser_tabs',{action:'activate'}),/valid tabId/);
 assert.equal(calls.length,0);
 const result=await m._callBrowserTool('browser_tabs',{action:'activate',tabId:123});
 assert.deepEqual(calls,[{action:'tabs.activate',args:{tabId:123}}]);
 assert.match(result,/activated tabId=123/);
});
test('old socket cannot settle or cancel the new socket request',async()=>{
  const m=manager(),hello={t:'hello',agent:'arena-bridge',v:10};
  const a=connect(m);a.message(hello);
  const b=connect(m);b.message(hello);
  const result=m._sendExt('version',{},1000);
  a.message({id:'r1',ok:true,data:'old'});a.emit('close');
  assert.equal(m._extPending.size,1);
  b.message({id:'r1',ok:true,data:'10'});
  assert.equal(await result,'10');
  b.emit('close');assert.equal(m.extReady,false);
});
