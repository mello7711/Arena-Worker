const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const REPO='https://github.com/mello7711/Arena-Worker';
function versionParts(v){const m=/^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v));if(!m)throw Error('不支持的版本号');return m.slice(1).map(Number);}
function newer(a,b){const x=versionParts(a),y=versionParts(b);for(let i=0;i<3;i++){if(x[i]!==y[i])return x[i]>y[i];}return false;}
async function digest(file){const h=crypto.createHash('sha256');for await(const chunk of fs.createReadStream(file))h.update(chunk);return h.digest('hex');}
function trustedAsset(url){return typeof url==='string'&&url.startsWith(REPO+'/releases/download/')&&!/[\s?#]/.test(url);}
class AppUpdater{
 constructor({root,dataDir,version,fetcher=fetch}){
  this.root=root;this.dir=path.join(dataDir,'updates');fs.mkdirSync(this.dir,{recursive:true});this.version=version;this.fetch=fetcher;
  this.prefsFile=path.join(this.dir,'preferences.json');try{this.prefs=JSON.parse(fs.readFileSync(this.prefsFile,'utf8'));}catch{this.prefs={autoCheck:true,autoDownload:false};}
  this.status={state:'idle',currentVersion:version,received:0,total:0};this.release=null;this.busy=null;
  try{const ready=JSON.parse(fs.readFileSync(path.join(this.dir,'ready.json'),'utf8'));if(newer(ready.version,version)&&fs.existsSync(ready.file)){this.ready=ready;this.status={...this.status,state:'ready',version:ready.version};}}catch{}
  try{this.lastResult=JSON.parse(fs.readFileSync(path.join(this.dir,'update-result.json'),'utf8').replace(/^\uFEFF/,''));}catch{}
 }
 state(){return {...this.status,preferences:{...this.prefs},lastResult:this.lastResult||null};}
 preferences(p){this.prefs={autoCheck:p.autoCheck!==false,autoDownload:!!p.autoDownload};fs.writeFileSync(this.prefsFile,JSON.stringify(this.prefs));return this.state();}
 async check(){
  if(this.busy)return this.busy;
  this.busy=this.checkRelease();try{return await this.busy;}finally{this.busy=null;}
 }
 async checkRelease(){
  if(this.status.state==='ready')return this.state();
  this.status={...this.status,state:'checking',error:''};
  try{
   const response=await this.fetch('https://api.github.com/repos/mello7711/Arena-Worker/releases/latest',{headers:{Accept:'application/vnd.github+json','User-Agent':'Arena-Worker-Updater'},signal:AbortSignal.timeout(20000)});
   if(!response.ok)throw Error('版本检查失败 HTTP '+response.status);const r=await response.json();
   if(r.draft||r.prerelease||!newer(r.tag_name,this.version)){this.status={...this.status,state:'current',checkedAt:Date.now()};return this.state();}
   const v=r.tag_name.replace(/^v/,''),name='Arena-Worker-'+v+'-win-x64.zip',asset=r.assets?.find(x=>x.name===name),checksum=r.assets?.find(x=>x.name===name+'.sha256');
   if(!asset||!trustedAsset(asset.browser_download_url)||!checksum||!trustedAsset(checksum.browser_download_url))throw Error('正式版本缺少可信 ZIP 或校验文件');
   if(!(asset.size>0&&asset.size<=1.5*1024**3))throw Error('更新包大小异常');
   this.release={version:v,asset,checksum};this.status={...this.status,state:'available',version:v,total:asset.size,checkedAt:Date.now()};return this.state();
  }catch(e){this.status={...this.status,state:'error',error:e.message};return this.state();}
 }
 async download(){
  if(this.busy)return this.busy;
  this.busy=this.downloadRelease();try{return await this.busy;}finally{this.busy=null;}
 }
 async downloadRelease(){
  if(!this.release)throw Error('请先检查更新');
  const {version,asset,checksum}=this.release,partial=path.join(this.dir,version+'.zip.partial'),file=path.join(this.dir,version+'.zip');
  this.status={...this.status,state:'downloading',received:0,error:''};
  let stream;
  try{
   const response=await this.fetch(checksum.browser_download_url,{signal:AbortSignal.timeout(20000)});if(!response.ok)throw Error('无法下载校验文件');
   const sum=await response.text();if(sum.length>2048)throw Error('校验文件异常');const expected=/^([a-f0-9]{64})\s+/i.exec(sum)?.[1]?.toLowerCase();if(!expected)throw Error('校验文件格式错误');
   if(asset.digest&&asset.digest!=='sha256:'+expected)throw Error('GitHub 摘要与校验文件不一致');
   const payload=await this.fetch(asset.browser_download_url,{signal:AbortSignal.timeout(15*60000)});if(!payload.ok||!payload.body)throw Error('无法下载更新包');
   stream=fs.createWriteStream(partial);stream.on('error',()=>{});
   for await(const chunk of payload.body){this.status.received+=chunk.length;if(this.status.received>asset.size)throw Error('下载内容超过声明大小');if(!stream.write(chunk))await once(stream,'drain');}
   stream.end();await once(stream,'finish');stream=null;
   if(this.status.received!==asset.size||await digest(partial)!==expected)throw Error('更新包完整性校验失败，请重新下载');
   fs.renameSync(partial,file);this.ready={version,file,sha256:expected};fs.writeFileSync(path.join(this.dir,'ready.json'),JSON.stringify(this.ready));this.status={...this.status,state:'ready'};return this.state();
  }catch(e){stream?.destroy();this.status={...this.status,state:'error',error:e.message};throw e;}
 }
 async prepare(){
  if(!this.ready||!newer(this.ready.version,this.version)||await digest(this.ready.file)!==this.ready.sha256)throw Error('待安装更新包校验失败');
  const id=crypto.randomUUID(),job=path.join(this.dir,id);fs.mkdirSync(job,{recursive:true});
  const script=path.join(job,'apply-update.ps1');fs.copyFileSync(path.join(__dirname,'apply-update.ps1'),script);
  return {id,job,script,ready:{...this.ready}};
 }
 async launch(){
  const p=await this.prepare();const child=spawn(path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File',p.script,'-Root',this.root,'-Zip',p.ready.file,'-Sha256',p.ready.sha256,'-ParentPid',String(process.pid),'-HealthId',p.id,'-Version',p.ready.version],{detached:true,windowsHide:true,stdio:'ignore'});
  await once(child,'spawn');child.unref();return {started:true};
 }
 start(){this.timer=setTimeout(async()=>{if(this.prefs.autoCheck){await this.check();if(this.prefs.autoDownload&&this.status.state==='available')await this.download().catch(()=>{});}},15000);this.timer.unref?.();this.interval=setInterval(async()=>{if(this.prefs.autoCheck&&this.status.state!=='downloading'){await this.check();if(this.prefs.autoDownload&&this.status.state==='available')await this.download().catch(()=>{});}},4*3600000);this.interval.unref?.();}
 close(){clearTimeout(this.timer);clearInterval(this.interval);}
}
module.exports={AppUpdater,newer,trustedAsset,digest};
