'use strict';
const { spawn, execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
class PowerShellJobs {
  constructor() { this.jobs = new Map(); }
  prune() { for (const [id,j] of this.jobs) if (j.ended && Date.now()-j.ended>600000) this.jobs.delete(id); }
  snapshot(j, limit=20000) {
    const cap=s=>s.length>limit?s.slice(0,Math.floor(limit/3))+'\n[output truncated]\n'+s.slice(-Math.floor(limit*2/3)):s;
    return { jobId:j.id, state:j.state, pid:j.child.pid||null, exitCode:j.code, stdout:cap(j.stdout), stderr:cap(j.stderr), truncated:j.truncated||j.stdout.length>limit||j.stderr.length>limit, noOutput:!j.stdout&&!j.stderr, elapsedMs:(j.ended||Date.now())-j.started,
      hint:!j.stdout&&!j.stderr?'No output is not proof of child-process startup. Use Start-Process -PassThru -ErrorAction Stop and verify its PID.':undefined };
  }
  stop(j, state) {
    if(j.state!=='running') return;
    j.state=state;
    execFile(path.join(process.env.SystemRoot||'C:\\Windows','System32','taskkill.exe'),['/PID',String(j.child.pid),'/T','/F'],{windowsHide:true},error=>{if(error)j.child.kill();});
  }
  async run(args, owner, expires=0) {
    this.prune();
    if(typeof args.command!=='string'||!args.command.trim()) throw new Error('command is required');
    if([...this.jobs.values()].filter(j=>!j.ended).length>=4||this.jobs.size>=64)throw new Error('PowerShell job capacity reached; poll existing jobs first');
    const seconds=Math.min(Math.max(1,Number(args.timeout)||300),3600,expires?Math.max(1,(expires-Date.now())/1000):3600);
    const script="$ErrorActionPreference='Stop'; $OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $global:LASTEXITCODE=$null; try { & {\n"+args.command+"\n}; if($null -ne $LASTEXITCODE){exit $LASTEXITCODE} } catch { [Console]::Error.WriteLine($_.ToString()); exit 1 }";
    const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const child=spawn(exe,['-NoProfile','-NonInteractive','-OutputFormat','Text','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,stdio:['ignore','pipe','pipe'],cwd:process.env.USERPROFILE||process.cwd()});
    const j={id:randomUUID(),owner,child,started:Date.now(),ended:0,state:'running',code:null,stdout:'',stderr:'',truncated:false};
    this.jobs.set(j.id,j);
    let finish;const done=new Promise(resolve=>finish=resolve);
    const timer=setTimeout(()=>this.stop(j,'timed_out'),seconds*1000);timer.unref?.();
    for(const key of ['stdout','stderr']){
      const decoder=new StringDecoder('utf8');
      child[key].on('data',data=>{j[key]+=decoder.write(data);if(j[key].length>1048576){j[key]=j[key].slice(0,262144)+'\n[output truncated]\n'+j[key].slice(-524288);j.truncated=true;}});
      child[key].on('end',()=>{j[key]+=decoder.end();});
    }
    child.once('error',error=>{j.stderr+='\n'+error.message;});
    child.once('close',code=>{clearTimeout(timer);j.code=code;j.ended=Date.now();if(j.state==='running')j.state=code===0?'completed':'failed';finish();});
    const wait=Math.max(0,Math.min(10000,Number(args.yield_ms??2000)));
    let yielded;await Promise.race([done,new Promise(resolve=>{yielded=setTimeout(resolve,wait);})]);clearTimeout(yielded);
    return this.snapshot(j,Math.max(100,Math.min(100000,Number(args.max_output)||20000)));
  }
  read(args,owner) { if(args.action&&!['read','cancel'].includes(args.action))throw new Error('Unknown job action');this.prune();const j=this.jobs.get(args.jobId);if(!j||j.owner!==owner)throw new Error('Job not found for this authorization');if(args.action==='cancel')this.stop(j,'cancelled');return this.snapshot(j); }
  close() { for(const j of this.jobs.values())this.stop(j,'cancelled'); }
}
module.exports={PowerShellJobs};
