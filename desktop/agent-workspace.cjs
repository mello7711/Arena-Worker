const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PowerShellJobs } = require('./powershell-jobs.cjs');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const ignored = name => ['.git','node_modules','.arena-gui','.next','dist','.venv','__pycache__'].includes(name) || /^\.env(?:\.|$)/.test(name);
class AgentWorkspace {
  constructor(dataDir) {
    this.home = path.join(dataDir,'workspace'); fs.mkdirSync(this.home,{recursive:true});
    this.file = path.join(this.home,'projects.json'); this.jobs = new PowerShellJobs();
    try { this.projects = JSON.parse(fs.readFileSync(this.file,'utf8')); } catch { this.projects = []; }
    this.selected = this.projects[0]?.id || null;
    this.pauseFile=path.join(this.home,'pause.json');try{this.suspended=JSON.parse(fs.readFileSync(this.pauseFile,'utf8')).reason||'';}catch{this.suspended='';}
    // A restart never silently resumes an interrupted task.
    for (const p of this.projects) for (const t of p.tasks || []) if (['running','sending','paused'].includes(t.state)) {t.state='interrupted';this.suspend('上次任务已中断，请确认后恢复共享 MCP。');}
    this.persist();
  }
  persist() { const tmp=this.file+'.tmp';fs.writeFileSync(tmp,JSON.stringify(this.projects,null,2));fs.renameSync(tmp,this.file); }
  project(id=this.selected) { const p=this.projects.find(x=>x.id===id);if(!p)throw Error('请先选择项目文件夹');return p; }
  add(folder) {
    if(this.projects.some(p=>p.tasks.some(t=>['running','sending','paused'].includes(t.state))))throw Error('请先完成或停止当前任务，再打开其他项目');
    const root=fs.realpathSync(folder);if(!fs.statSync(root).isDirectory())throw Error('项目必须是文件夹');
    let p=this.projects.find(x=>x.root.toLowerCase()===root.toLowerCase());
    if(!p){p={id:crypto.randomUUID(),name:path.basename(root),root,tasks:[]};this.projects.unshift(p);}
    this.selected=p.id;this.persist();return this.state();
  }
  resolve(relative='',id=this.selected) {
    const p=this.project(id),root=fs.realpathSync(p.root),target=path.resolve(root,String(relative));
    const within=x=>{const rel=path.relative(root,x);return !rel||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));};
    if(!within(target))throw Error('路径不在当前项目内');
    let current=root;
    for(const segment of path.relative(root,target).split(path.sep).filter(Boolean)){
      current=path.join(current,segment);
      if(ignored(segment.toLowerCase()))throw Error('此路径不在可编辑项目文件范围内');
      const st=fs.lstatSync(current,{throwIfNoEntry:false});
      if(st?.isSymbolicLink())throw Error('不跟随项目中的符号链接或目录联接');
      if(fs.existsSync(current)&&!within(fs.realpathSync(current)))throw Error('路径指向项目外部');
    }
    return target;
  }
  list(relative='') {
    const root=this.resolve(relative);
    const entries=fs.readdirSync(root,{withFileTypes:true}).filter(x=>!ignored(x.name.toLowerCase())&&!x.isSymbolicLink());if(entries.length>600)throw Error('目录超过 600 个条目，请选择更小的项目目录');
    return entries.sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory())||a.name.localeCompare(b.name)).map(x=>({name:x.name,path:path.join(relative,x.name),directory:x.isDirectory()}));
  }
  read(relative) {
    const file=this.resolve(relative),st=fs.statSync(file);
    if(!st.isFile()||st.size>1024*1024)throw Error('仅预览 1 MB 以内的文本文件');
    const data=fs.readFileSync(file);if(data.includes(0))throw Error('二进制文件不在编辑器中打开');
    return {path:relative,text:data.toString('utf8'),hash:hash(data)};
  }
  save(relative,text,expectedHash) {
    if(typeof text!=='string'||Buffer.byteLength(text)>1024*1024)throw Error('文本过大');
    const file=this.resolve(relative),before=fs.readFileSync(file);
    if(hash(before)!==expectedHash)throw Error('文件已被其他程序修改，请重新打开后再保存');
    const history=path.join(this.home,this.project().id,'edits');fs.mkdirSync(history,{recursive:true});
    fs.writeFileSync(path.join(history,crypto.randomUUID()+'.json'),JSON.stringify({path:relative,before:before.toString('base64'),time:Date.now()}));
    const tmp=file+'.arena-'+crypto.randomUUID()+'.tmp';fs.writeFileSync(tmp,text,'utf8');fs.renameSync(tmp,file);return this.read(relative);
  }
  inventory() {
    const result=Object.create(null);let total=0;
    const walk=relative=>{for(const entry of this.list(relative)){
      if(entry.directory){walk(entry.path);continue;}
      const file=this.resolve(entry.path),size=fs.statSync(file).size;
      if(size>1024*1024)continue;const data=fs.readFileSync(file);if(data.includes(0))continue;
      total+=size;if(Object.keys(result).length>=1500||total>64*1024*1024)throw Error('检查点超过 1500 个文本文件或 64 MB，请选择更小的项目目录');
      result[entry.path]={hash:hash(data),data:data.toString('base64')};
    }};walk('');return result;
  }
  task(id) {const t=this.project().tasks.find(x=>x.id===id);if(!t)throw Error('任务不存在');return t;}
  createTask(prompt) {
    if(typeof prompt!=='string'||!prompt.trim()||prompt.length>20000)throw Error('请输入 20000 字以内的任务');
    if(this.projects.some(p=>p.tasks.some(t=>['running','sending','paused'].includes(t.state))))throw Error('请先完成或停止正在执行的任务');
    const p=this.project(),files=this.inventory(),t={id:crypto.randomUUID(),prompt:prompt.trim(),state:'draft',createdAt:new Date().toISOString()};
    const dir=path.join(this.home,p.id,'checkpoints');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,t.id+'.json'),JSON.stringify(files));
    p.tasks.unshift(t);this.persist();return t;
  }
  checkpoint(id) {this.task(id);return JSON.parse(fs.readFileSync(path.join(this.home,this.project().id,'checkpoints',id+'.json'),'utf8'));}
  changes(id) {
    const before=Object.assign(Object.create(null),this.checkpoint(id)),after=this.inventory();
    return [...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>before[k]?.hash!==after[k]?.hash).map(k=>({path:k,kind:!before[k]?'added':!after[k]?'deleted':'modified',before:before[k]?Buffer.from(before[k].data,'base64').toString('utf8'):'',after:after[k]?Buffer.from(after[k].data,'base64').toString('utf8'):'',afterHash:after[k]?.hash||null}));
  }
  restore(id,expected) {
    const changes=this.changes(id);
    if(JSON.stringify(changes.map(x=>[x.path,x.afterHash]))!==JSON.stringify(expected))throw Error('项目在预览后发生变化，请重新查看变更');
    const before=Object.assign(Object.create(null),this.checkpoint(id)),backups=path.join(this.home,this.project().id,'restore',crypto.randomUUID());fs.mkdirSync(backups,{recursive:true});
    // Validate every destination before changing any file.
    const snapshot=c=>{const file=this.resolve(c.path),st=fs.lstatSync(file,{throwIfNoEntry:false});
      if(!st){if(c.afterHash!==null)throw Error('项目在预览后发生变化，请重新查看变更');return null;}
      if(c.afterHash===null||!st.isFile()||st.size>1024*1024)throw Error('文件已变化或不在检查点文本范围内，未覆盖：'+c.path);
      const old=fs.readFileSync(file);if(hash(old)!==c.afterHash)throw Error('项目在预览后发生变化，请重新查看变更');return old;};
    for(const c of changes)snapshot(c);
    const done=[];
    try{for(const c of changes){const file=this.resolve(c.path);const old=snapshot(c);
      if(old)fs.writeFileSync(path.join(backups,hash(c.path)),old);
      done.push({file,old});
      if(before[c.path]){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,Buffer.from(before[c.path].data,'base64'));}
      else if(old)fs.unlinkSync(file);
    }}catch(error){for(const x of done.reverse()){if(x.old)fs.writeFileSync(x.file,x.old);else if(fs.existsSync(x.file))fs.unlinkSync(x.file);}throw error;}
    return {restored:changes.length};
  }
  transition(id,state) {
    const t=this.task(id);const allowed={draft:['sending'],sending:['running','failed'],running:['paused','completed','stopped'],paused:['running','stopped'],interrupted:['stopped'],failed:[],completed:[],stopped:[]};
    if(!allowed[t.state]?.includes(state))throw Error('当前任务不能执行此操作');t.state=state;if(['paused','stopped'].includes(state))this.suspend('任务已'+(state==='paused'?'暂停':'停止')+'，新的共享 MCP 调用已阻止。');else if(['sending','running','completed'].includes(state))this.suspend('');this.persist();return t;
  }
  suspend(reason){this.suspended=reason;fs.writeFileSync(this.pauseFile,JSON.stringify({reason}));}
  gate() {return this.suspended;}
  state() {return {selected:this.selected,suspended:this.suspended,projects:this.projects.map(p=>({id:p.id,name:p.name,root:p.root,tasks:p.tasks.map(t=>({...t}))}))};}
  async command(command) {
    const root=this.resolve('');return this.jobs.run({command:'Set-Location -LiteralPath '+"'"+root.replaceAll("'","''")+"'\n"+command,yield_ms:100,timeout:300},this.project().id);
  }
  job(id,cancel=false) {return this.jobs.read({jobId:id,action:cancel?'cancel':'read'},this.project().id);}
  close(){this.jobs.close();}
}
module.exports={AgentWorkspace};
