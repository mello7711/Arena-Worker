import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { PowerShellJobs }=createRequire(import.meta.url)('../desktop/powershell-jobs.cjs');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function finished(r,result){for(let i=0;i<100&&result.state==='running';i++){await pause(100);result=r.read({jobId:result.jobId},'test');}return result;}
test('real PowerShell returns script output, stderr, failures and explicit silence',{skip:process.platform!=='win32'},async()=>{
 const r=new PowerShellJobs();const dir=fs.mkdtempSync(path.join(os.tmpdir(),'arena-shell-'));const file=path.join(dir,'script.ps1');
 fs.writeFileSync(file,'\ufeffWrite-Output "中文 script output"; [Console]::Error.WriteLine("stderr retained")');
 try{
  const result=await finished(r,await r.run({command:"& '"+file.replaceAll("'","''")+"'",yield_ms:10000},'test'));
  assert.equal(result.exitCode,0);assert.match(result.stdout,/中文 script output/);assert.match(result.stderr,/stderr retained/);
  const failure=await finished(r,await r.run({command:"Start-Process -FilePath 'Z:\\arena-nonexistent.exe' -ErrorAction Stop",yield_ms:10000},'test'));
  assert.equal(failure.state,'failed');assert.ok(failure.stderr.length);
  const silent=await finished(r,await r.run({command:'$null=1',yield_ms:10000},'test'));assert.equal(silent.noOutput,true);assert.match(silent.hint,/not proof/);
 }finally{r.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('long command yields, enforces owner, reports timeout and retains partial output',{skip:process.platform!=='win32'},async()=>{
 const r=new PowerShellJobs();try{
  let j=await r.run({command:"Write-Output 'before sleep'; Start-Sleep 30",timeout:2,yield_ms:0},'test');
  assert.equal(j.state,'running');assert.throws(()=>r.read({jobId:j.jobId},'other'),/authorization/);
  j=await finished(r,j);assert.equal(j.state,'timed_out');assert.match(j.stdout,/before sleep/);
 }finally{r.close();}
});
