import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {McpManager} from '../desktop/mcp-manager.cjs';
import {ControlSession} from '../desktop/control-session.cjs';

const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const close=server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
async function fixture(t) {
 const events=[];let desktopState='ready',active=0,maxActive=0;
 const backend=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);
  assert.equal(req.headers.authorization,'Bearer internal-test-only');
  if(body.params.name==='ControlStatus') {
   if(body.params.arguments.release){events.push('desktop:release');desktopState='ready';}
   res.end(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{structuredContent:{state:desktopState}}}));return;
  }
  desktopState='ai';events.push('desktop:start');active++;maxActive=Math.max(maxActive,active);
  await new Promise(resolve=>setTimeout(resolve,25));active--;events.push('desktop:end');
  res.end(JSON.stringify({jsonrpc:'2.0',id:body.id,result:{content:[{type:'text',text:'ok'}]}}));
 });await listen(backend);
 const manager=Object.assign(Object.create(McpManager.prototype),{settings:{windowsPort:backend.address().port},windowsReady:true,extReady:true,internalToken:'internal-test-only',_authRecord:()=>({}),_authorizeTool:async()=>({ok:true}),_audit(){},log(){},_sendExt:async action=>events.push(action)});
 manager._callBrowserTool=async()=>{
  assert.notEqual(desktopState,'ai');events.push('browser:start');active++;maxActive=Math.max(maxActive,active);
  await new Promise(resolve=>setTimeout(resolve,25));active--;events.push('browser:end');return 'ok';
 };
 manager.controlSession=new ControlSession({cleanup:kind=>manager._releaseControlOwner(kind),released:()=>{}});
 const gateway=http.createServer((req,res)=>manager._handleGateway(req,res));await listen(gateway);
 t.after(async()=>{await manager.controlSession.release('test-end');clearInterval(manager._controlPoll);await close(gateway);await close(backend);});
 const call=async(path,name)=>{
  const response=await fetch(`http://127.0.0.1:${gateway.address().port}/${path}/mcp`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}})});
  return {status:response.status,text:await response.text()};
 };
 return {call,events,manager,maxActive:()=>maxActive,setDesktopState:value=>{desktopState=value;}};
}
test('real HTTP gateway releases desktop ownership before executing a browser input',async t=>{
 const f=await fixture(t);
 assert.equal((await f.call('windows','Move')).status,200);
 assert.equal((await f.call('browser','browser_click')).status,200);
 assert.deepEqual(f.events.slice(0,5),['desktop:start','desktop:end','desktop:release','browser:start','browser:end']);
});
test('concurrent browser and desktop HTTP requests never execute input together',async t=>{
 const f=await fixture(t);
 const results=await Promise.all([f.call('windows','Move'),f.call('browser','browser_click'),f.call('windows','Click')]);
 assert.ok(results.every(r=>r.status===200));
 assert.equal(f.maxActive(),1);
 await f.manager.controlSession.release('test-done');
 assert.ok(f.events.includes('control.release'));
});

test('human ownership is reported as a tool interruption without executing new input',async t=>{
 const f=await fixture(t);
 f.manager.controlSession.blockedUntil=Date.now()+5000;
 const result=await f.call('browser','browser_click');
 assert.equal(result.status,200);
 const message=JSON.parse(result.text.split('data:')[1].trim());
 assert.equal(message.result.isError,true);
 assert.match(message.result.content[0].text,/USER_CONTROL/);
 assert.equal(f.events.length,0);
});

test('browser automation remains independent of human desktop ownership',async t=>{
 const f=await fixture(t);f.setDesktopState('user');
 const result=await f.call('browser','browser_click');
 assert.equal(result.status,200);assert.equal(f.events.includes('browser:start'),true);
});
