import test from 'node:test';
import assert from 'node:assert/strict';
import {ControlSession} from '../desktop/control-session.cjs';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(cleanup=async()=>{}) {
 const timers=new Map(),events=[];let id=0;
 const session=new ControlSession({cleanup:async(kind,reason)=>{events.push(['cleanup',kind,reason]);await cleanup(kind,reason);},released:(kind,reason)=>events.push(['released',kind,reason]),cooldownMs:0,timers:{setTimeout(fn){timers.set(++id,fn);return id;},clearTimeout(i){timers.delete(i);}}});
 return {session,timers,events};
}
test('desktop and browser inputs serialize, and cleanup completes before the owner switches',async()=>{
 let allowCleanup;const blocked=new Promise(resolve=>allowCleanup=resolve);
 const {session:s,events}=fixture(()=>blocked);
 const end=await s.acquire('desktop');let started=false;
 const browser=s.acquire('browser').then(f=>{started=true;return f;});
 await tick();assert.equal(started,false);
 end();await tick();assert.equal(started,false);
 assert.deepEqual(events,[['cleanup','desktop','handoff']]);
 allowCleanup();const finish=await browser;
 assert.equal(s.owner,'browser');finish();
});
test('idle expiration releases input before clearing its visual indicators',async()=>{
 const {session:s,timers,events}=fixture();
 (await s.acquire('desktop'))();
 [...timers.values()][0]();await tick();
 assert.deepEqual(events,[['cleanup','desktop','idle'],['released','desktop','idle']]);
 assert.equal(s.owner,null);
});
test('human takeover invalidates queued calls and an old completion cannot re-arm ownership',async()=>{
 const {session:s,timers}=fixture();
 const end=await s.acquire('desktop');
 const queued=s.acquire('browser');
 const rejected=assert.rejects(queued,/USER_CONTROL/);
 await s.release('human',true);end();await rejected;
 assert.equal(timers.size,0);assert.equal(s.owner,null);
 const finish=await s.acquire('browser');finish();
});
test('failed cleanup denies the next owner until a successful recovery release',async()=>{
 let fail=true;const {session:s}=fixture(()=>{if(fail)throw new Error('release failed');});
 (await s.acquire('desktop'))();
 await assert.rejects(s.acquire('browser'),/release failed/);
 assert.equal(s.owner,'desktop');
 fail=false;await s.release('recovery');
 const finish=await s.acquire('browser');finish();
});
test('a disconnected queued caller cannot acquire input or switch the current owner',async()=>{
 const {session:s,events}=fixture();
 const end=await s.acquire('desktop');
 const queued=s.acquire('browser',()=>true);const rejected=assert.rejects(queued,/cancelled/);
 end();await rejected;assert.equal(events.length,0);assert.equal(s.owner,'desktop');
});
