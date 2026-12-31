import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
const context=vm.createContext({});
vm.runInContext(fs.readFileSync(new URL('../desktop/mcp-experience.js',import.meta.url),'utf8'),context);
const {summarize,diagnosticReport}=context.McpExperience;
const ready={gateway:{ready:true},windows:{ready:true},browser:{extReady:true},tunnel:{running:true,mode:'cf'},auth:{tokenState:'active',tokenExp:Date.now()+60000}};
test('a listening gateway alone never claims remote readiness',()=>{
 const s=summarize({gateway:{ready:true}});assert.equal(s.remote,false);assert.equal(s.badge,'仅本机就绪');assert.equal(s.section,'auth');
});
test('expired authorization takes precedence over running services',()=>{
 const s=summarize({...ready,auth:{tokenState:'active',tokenExp:Date.now()-1}});assert.equal(s.remote,false);assert.equal(s.title,'授权已过期');assert.equal(s.section,'auth');
});
test('switching cannot claim a usable remote endpoint',()=>{
 const s=summarize({...ready,tunnel:{running:true,switching:{to:'server'}}});assert.equal(s.remote,false);assert.equal(s.section,'status');
});
test('browser extension is optional for desktop readiness, failed desktop is disclosed',()=>{
 const s=summarize({...ready,browser:{extReady:false}});assert.equal(s.remote,true);assert.equal(s.section,'coldstart');assert.equal(s.checks.at(-1).optional,true);
 assert.match(summarize({...ready,windows:{ready:false}}).title,/电脑工具待就绪/);
});
test('diagnostic report allowlists state and excludes private values recursively',()=>{
 const privateValue='private-canary-secret';
 const s={...ready,token:privateValue,publicUrl:privateValue,settings:{serverKey:privateValue},auth:{...ready.auth,dir:privateValue},tunnel:{...ready.tunnel,error:privateValue,publicUrl:privateValue},audit:[{result:privateValue}]};
 const report=diagnosticReport(s,'3.0.0');assert.ok(!report.includes(privateValue));const json=JSON.parse(report);assert.equal(json.checks.length,5);assert.equal(json.version,'3.0.0');assert.match(json.scope,/不代表云端调用已验证/);
});
const sidebar=fs.readFileSync(new URL('../desktop/sidebar.html',import.meta.url),'utf8');
function pollingFixture(section='status'){
 let tick,renders=0,calls=0;
 const status={gateway:{ready:true}};
 const ctx=vm.createContext({mcpPollTimer:null,mcpOpen:true,mcpPollBusy:false,mcpActionBusy:false,mcpStatus:status,mcpSection:section,JSON,setInterval(fn){tick=fn;return 1},stopMcpPoll(){},bridge:{async invoke(){calls++;return structuredClone(status)}},document:{activeElement:null,querySelector(){return null}},list:{contains(){return false}},renderMcpView(){renders++}});
 vm.runInContext(sidebar.slice(sidebar.indexOf('function startMcpPoll()'),sidebar.indexOf('async function mcpNavigate(')),ctx);
 ctx.startMcpPoll();return {ctx,tick:()=>tick(),status,renders:()=>renders,calls:()=>calls};
}
test('unchanged service status does not rebuild controls during polling',async()=>{
 const f=pollingFixture();await f.tick();await f.tick();assert.equal(f.calls(),2);assert.equal(f.renders(),0);
 f.status.gateway.ready=false;await f.tick();assert.equal(f.renders(),1);
});
test('polling preserves authorization editing while still reading service state',async()=>{
 const f=pollingFixture('auth');f.status.gateway.ready=false;await f.tick();assert.equal(f.calls(),1);assert.equal(f.renders(),0);assert.equal(f.ctx.mcpStatus.gateway.ready,false);
});
test('busy actions suppress overlapping status calls',async()=>{
 const f=pollingFixture();f.ctx.mcpActionBusy=true;await f.tick();assert.equal(f.calls(),0);
});
