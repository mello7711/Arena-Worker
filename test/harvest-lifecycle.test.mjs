import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Harvester} from '../src/harvest.mjs';
import {startE2E,httpRequest,authHeaders,waitFor} from './e2e/helper.mjs';

function fixture(t,{fail=false,failFirst=false,delay=0}={}) {
 const archiveDir=fs.mkdtempSync(path.join(os.tmpdir(),'arena-harvest-lifecycle-'));
 t.after(()=>fs.rmSync(archiveDir,{recursive:true,force:true}));
 let sessions=0;
 const h=new Harvester({archiveDir,credentials:{primary:()=>({email:'fixture@example.invalid'})},
  timing:{readyDelay:()=>0,probeDelay:()=>0,cardDelay:()=>delay},
  identify:async()=>({status:'ok',model:null}),
  bridge:{config:{desktopCdpUrl:'local'},browser:{withAccount:(_,work)=>work(),getPage:async()=>({})},
   createAgentSession:async()=>{sessions++;if(fail||(failFirst&&sessions===1))throw new Error('fixture failure');return {id:'44444444-4444-4444-8444-444444444444'};},
   readLatestTurn:async()=>({text:'fixture'})}});
 return {h,sessions:()=>sessions};
}

test('stop interrupts the between-card delay without starting another session',async t=>{
 const {h,sessions}=fixture(t,{delay:700});
 await h.start({count:3,fingerprintRounds:1,intervalMs:700});
 await waitFor(()=>h.status().current?.phase.startsWith('间隔'));
 h.stop();
 await waitFor(()=>!h.status().running,250);
 assert.equal(sessions(),1);assert.equal(h.status().lastError,null);
 assert.equal(h.currentPage,null);
});

test('a new run does not inherit the previous failure streak',async t=>{
 const {h}=fixture(t,{fail:true});h.consecutiveFails=9;
 await h.start({count:1,fingerprintRounds:1,intervalMs:0});
 await waitFor(()=>!h.status().running);
 assert.equal(h.status().failed,1);assert.equal(h.status().stopRequested,false);
 assert.equal(h.status().lastError,'fixture failure');
});

test('fractional counts are normalized and concurrent starts do not share a page',async t=>{
 const {h,sessions}=fixture(t,{delay:50});
 const first=await h.start({count:2.9,fingerprintRounds:1,intervalMs:50});
 const second=await h.start({count:1});
 assert.equal(first.total,2);assert.equal(second.ok,false);
 await waitFor(()=>!h.status().running);
 assert.equal(sessions(),2);assert.equal(h.status().done,2);
});

test('a transient failure is not left as the stop reason after a later success',async t=>{
 const {h,sessions}=fixture(t,{failFirst:true});
 await h.start({count:2,fingerprintRounds:1,intervalMs:0});
 await waitFor(()=>!h.status().running);
 assert.equal(sessions(),2);
 assert.equal(h.status().failed,1);assert.equal(h.status().ok,1);
 assert.equal(h.status().lastError,null);
});

test('pelican start is refused while a harvest is running',async t=>{
 const e=await startE2E({bridge:{
  browser:{withAccount:async(_a,fn)=>fn(),getPage:async()=>({evaluate:async()=>false})},
  createAgentSession:()=>new Promise(()=>{}),
 }});
 try {
  const started=await httpRequest(e.port,{method:'POST',reqPath:'/api/harvest/start',headers:authHeaders(),body:{count:1,fingerprintRounds:1,intervalMs:0}});
  assert.equal(started.status,200);
  let status=null;
  for(let i=0;i<100&&!(status&&status.running);i++){
   status=(await httpRequest(e.port,{reqPath:'/api/harvest/status',headers:authHeaders()})).json;
   if(!status?.running)await new Promise(r=>setTimeout(r,10));
  }
  assert.equal(status?.running,true);
  const result=await httpRequest(e.port,{method:'POST',reqPath:'/api/pelican/start',headers:authHeaders(),body:{times:1}});
  assert.equal(result.status,409);
  assert.match(result.json.error.message,/指纹连抽正在运行/);
 } finally { await e.close(); }
});

test('HTTP harvest start preserves an explicitly zero interval',async t=>{
 let received;
 t.mock.method(Harvester.prototype,'start',async options=>{received=options;return {ok:true};});
 const e=await startE2E();
 try {
  const result=await httpRequest(e.port,{method:'POST',reqPath:'/api/harvest/start',headers:authHeaders(),body:{count:1,intervalMs:0}});
  assert.equal(result.status,200);assert.equal(received.intervalMs,0);
 } finally { await e.close(); }
});
