const $=s=>document.querySelector(s);
const api=(action,data={})=>window.agentApi.invoke(action,data);
document.body.classList.toggle('light',new URLSearchParams(location.search).get('theme')==='light');
let state=null,currentFile=null,dirty=false,tree=[],expanded=new Set(),fileSignature='',taskSignature='',auditSignature='',polling=false,jobId=null,changes=[],changeTask=null,feedbackTimer;
function notice(text){const el=$('#feedback');el.textContent=text;el.hidden=false;clearTimeout(feedbackTimer);feedbackTimer=setTimeout(()=>el.hidden=true,7000);}
function button(text,callback,css=''){const b=document.createElement('button');b.textContent=text;if(css)b.className=css;b.onclick=async()=>{b.disabled=true;try{await callback();}catch(e){notice(e.message);}finally{b.disabled=false;}};return b;}
function project(){return state?.projects.find(p=>p.id===state.selected);}
function text(tag,value,css){const el=document.createElement(tag);el.textContent=value;if(css)el.className=css;return el;}
async function refresh(){if(polling)return;polling=true;try{state=await api('state');render();}catch(e){notice(e.message);}finally{polling=false;}}
function render(){
 const p=project(),select=$('#projects');const signature=JSON.stringify([state.selected,state.projects.map(p=>[p.id,p.name])]);
 if(signature!==fileSignature){select.replaceChildren();if(!state.projects.length){const o=new Option('尚未打开项目','');select.add(o);}for(const p of state.projects)select.add(new Option(p.name,p.id));select.value=state.selected||'';fileSignature=signature;}
 $('#projectPath').textContent=p?.root||'选择你希望 AI 协作的项目文件夹';
 $('#resumeMcp').hidden=!state.suspended;
 $('#connection').textContent=state.suspended?'● MCP 已暂停':state.connection.ready?'● MCP 已准备':'○ 连接待检查';
 const tasks=p?.tasks||[],ts=JSON.stringify(tasks);if(ts!==taskSignature){taskSignature=ts;renderTasks(tasks);}
 const audit=state.audit||[],as=JSON.stringify(audit);if(as!==auditSignature){auditSignature=as;$('#audit').replaceChildren();for(const a of audit.slice(0,12)){const row=document.createElement('div');row.className='audit-row';row.append(text('strong',a.tool||'工具调用'),text('span',String(a.result||'').slice(0,140)));$('#audit').append(row);}if(!audit.length)$('#audit').textContent='尚无工具调用。任务完成情况请结合结果核对。';}
 renderUpdate(state.updates);
}
async function loadFiles(){if(!project()){tree=[];$('#fileTree').replaceChildren(text('p','打开项目后查看文件','description'));return;}tree=await api('files');await paintTree();}
async function paintTree(){const el=$('#fileTree');el.replaceChildren();async function append(entries,depth){for(const entry of entries){const b=button((entry.directory?(expanded.has(entry.path)?'▾ ':'▸ '):'· ')+entry.name,async()=>{if(entry.directory){expanded.has(entry.path)?expanded.delete(entry.path):expanded.add(entry.path);await paintTree();}else await openFile(entry.path);},'file-row'+(currentFile?.path===entry.path?' active':''));b.style.paddingLeft=(7+depth*12)+'px';el.append(b);if(entry.directory&&expanded.has(entry.path)){try{await append(await api('files',{path:entry.path}),depth+1);}catch(e){el.append(text('p',e.message,'description'));}}}}
 await append(tree,0);
}
async function openFile(path){if(dirty&&!confirm('放弃当前文件尚未保存的编辑？'))return;currentFile=await api('file-read',{path});dirty=false;$('#editor').disabled=false;$('#editor').value=currentFile.text;$('#fileTitle').textContent=currentFile.path;$('#saveFile').disabled=true;await paintTree();}
$('#editor').oninput=()=>{dirty=true;$('#saveFile').disabled=false;$('#fileTitle').textContent=currentFile.path+' · 未保存';};
$('#saveFile').onclick=async()=>{try{currentFile=await api('file-save',{path:currentFile.path,text:$('#editor').value,hash:currentFile.hash});dirty=false;$('#saveFile').disabled=true;$('#fileTitle').textContent=currentFile.path;notice('文件已保存，并保留编辑前副本。');}catch(e){notice(e.message);}};
$('#pickProject').onclick=async()=>{try{if(dirty&&!confirm('放弃当前文件尚未保存的编辑？'))return;const picked=await api('project-pick');if(picked.cancelled||picked.selected===state.selected)return;currentFile=null;dirty=false;expanded.clear();$('#editor').value='';$('#editor').disabled=true;$('#saveFile').disabled=true;$('#fileTitle').textContent='选择一个文件开始';await refresh();await loadFiles();}catch(e){notice(e.message);}};
$('#projects').onchange=async e=>{try{if(dirty&&!confirm('放弃当前文件尚未保存的编辑？')){e.target.value=state.selected;return;}await api('project-select',{id:e.target.value});currentFile=null;dirty=false;expanded.clear();$('#editor').value='';$('#editor').disabled=true;$('#saveFile').disabled=true;$('#fileTitle').textContent='选择一个文件开始';await refresh();await loadFiles();}catch(e){e.target.value=state.selected;notice(e.message);}};
$('#refreshFiles').onclick=()=>loadFiles().catch(e=>notice(e.message));
const labels={draft:'待发送',sending:'正在发送',running:'已发送 · 待核对结果',paused:'已暂停新调用',completed:'已手动确认完成',failed:'发送失败',stopped:'已停止',interrupted:'上次运行已中断'};
function renderTasks(tasks){const el=$('#taskList');el.replaceChildren();if(!tasks.length)el.append(text('p','还没有任务。创建时将保存项目文本检查点。','description'));
 for(const t of tasks){const card=document.createElement('article');card.className='task-card';card.append(text('span',labels[t.state]||t.state,'badge'),text('p',t.prompt),text('time',new Date(t.createdAt).toLocaleString()));const actions=document.createElement('div');actions.className='actions';
  if(t.state==='draft')actions.append(button('发送到 Arena',async()=>{await api('task-send',{id:t.id});await refresh();},'primary'));
  if(t.state==='running')actions.append(button('暂停新调用',()=>transition(t,'paused')),button('确认完成',()=>transition(t,'completed')));
  if(t.state==='paused')actions.append(button('继续',()=>transition(t,'running')));
  if(['running','paused','interrupted'].includes(t.state))actions.append(button('停止任务',()=>transition(t,'stopped')));
  actions.append(button('查看变更',()=>showChanges(t.id)));card.append(actions);el.append(card);
 }
}
async function transition(task,to){await api('task-state',{id:task.id,state:to});await refresh();if(to==='paused')notice('已暂停新的共享 MCP 调用。已启动的外部进程可能仍在运行。');}
$('#taskForm').onsubmit=async e=>{e.preventDefault();try{await api('task-create',{prompt:$('#prompt').value});$('#prompt').value='';await refresh();}catch(error){notice(error.message);}};
async function showChanges(id){changes=await api('changes',{id});changeTask=id;const el=$('#changeList');el.replaceChildren();$('#beforeText').textContent='';$('#afterText').textContent='';for(const c of changes)el.append(button(({added:'新增',deleted:'删除',modified:'修改'}[c.kind])+' · '+c.path,()=>{ $('#beforeText').textContent=c.before||'（无文件）';$('#afterText').textContent=c.after||'（无文件）';},'change-button'));if(!changes.length)el.append(text('p','检查点范围内没有文本变化。','description'));$('#restoreCheckpoint').disabled=!changes.length;$('#changesDialog').showModal();}
$('#restoreCheckpoint').onclick=async()=>{try{if(dirty&&!confirm('恢复将丢弃编辑器中未保存的更改，继续？'))return;const r=await api('restore',{id:changeTask,expected:changes.map(c=>[c.path,c.afterHash])});if(r.cancelled)return;$('#changesDialog').close();notice('已恢复 '+r.restored+' 个文本文件。');if(currentFile){currentFile=await api('file-read',{path:currentFile.path}).catch(()=>null);$('#editor').value=currentFile?.text||'';$('#editor').disabled=!currentFile;$('#saveFile').disabled=true;$('#fileTitle').textContent=currentFile?.path||'选择一个文件开始';dirty=false;}await loadFiles();}catch(e){notice(e.message);}};
$('#commandForm').onsubmit=async e=>{e.preventDefault();if(jobId)return;try{const r=await api('command',{command:$('#command').value});if(r.cancelled)return;jobId=r.jobId;$('#command').disabled=true;$('#cancelCommand').disabled=false;paintJob(r);await pollJob();}catch(error){notice(error.message);}};
function paintJob(j){$('#terminalOutput').textContent=(j.stdout||'')+(j.stderr?'\n[stderr]\n'+j.stderr:'')+'\n['+j.state+']'+(j.exitCode!==null?' exit '+j.exitCode:'')+(j.truncated?' · 输出已截断':'')+(j.noOutput?' · 没有输出不代表子进程已启动':'');const el=$('#terminalOutput');el.scrollTop=el.scrollHeight;}
async function pollJob(){if(!jobId)return;try{const r=await api('job',{id:jobId});paintJob(r);if(r.state==='running'){setTimeout(pollJob,650);}else{jobId=null;$('#command').disabled=false;$('#cancelCommand').disabled=true;await loadFiles();}}catch(e){notice(e.message);jobId=null;$('#command').disabled=false;$('#cancelCommand').disabled=true;}}
$('#cancelCommand').onclick=async()=>{try{if(jobId)paintJob(await api('job',{id:jobId,cancel:true}));}catch(e){notice(e.message);}};
$('#resumeMcp').onclick=async()=>{if(confirm('恢复现有授权范围内的共享 MCP 调用？网页模型可能继续请求工具。')){await api('resume-mcp');await refresh();}};
$('#openMcp').onclick=()=>api('mcp-open').catch(e=>notice(e.message));
$('#openTools').onclick=()=>{$('#toolsDialog').showModal();refresh();};
for(const el of document.querySelectorAll('[data-close]'))el.onclick=()=>$('#'+el.dataset.close).close();
for(const el of document.querySelectorAll('[data-window]'))el.onclick=()=>api('window',{action:el.dataset.window}).catch(e=>notice(e.message));
for(const el of document.querySelectorAll('[data-legacy]'))el.onclick=async()=>{try{const r=await window.workbench.invoke(el.dataset.legacy);if(r?.error)throw Error(r.error);notice(r?.msg||'操作已完成');}catch(e){notice(e.message);}};
function renderUpdate(u){const names={idle:'等待检查',checking:'正在检查正式版本…',current:'当前已是最新正式版',available:'发现新版本',downloading:'正在下载并校验…',ready:'更新已下载并校验',error:'更新未完成'};$('#updateStatus').textContent='当前版本 '+u.currentVersion+'\n'+(names[u.state]||u.state)+(u.version?' '+u.version:'')+(u.error?'\n'+u.error:'')+(u.lastResult?'\n上次更新 '+u.lastResult.state+' · '+u.lastResult.message:'');$('#autoCheck').checked=u.preferences.autoCheck;$('#autoDownload').checked=u.preferences.autoDownload;$('#downloadUpdate').disabled=u.state!=='available';$('#installUpdate').disabled=u.state!=='ready';$('#checkUpdate').disabled=['checking','downloading'].includes(u.state);$('#updateProgress').hidden=u.state!=='downloading';$('#updateProgress').value=u.total?u.received/u.total*100:0;}
for(const [id,action]of [['checkUpdate','update-check'],['downloadUpdate','update-download'],['installUpdate','update-install']])$('#'+id).onclick=async()=>{try{await api(action);await refresh();}catch(e){notice(e.message);await refresh();}};
for(const id of ['autoCheck','autoDownload'])$('#'+id).onchange=async()=>{try{await api('update-preferences',{autoCheck:$('#autoCheck').checked,autoDownload:$('#autoDownload').checked});}catch(e){notice(e.message);}};
window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
(async()=>{try{await refresh();await loadFiles();}catch(e){notice(e.message);}})();setInterval(refresh,2000);
