const {app,BrowserWindow,View,WebContentsView,ipcMain,session,safeStorage,clipboard,dialog,shell,nativeImage,nativeTheme,screen}=require('electron');
const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');const {spawn}=require('node:child_process');
const httpmod=require('node:http');
const net=require('node:net');const {execFile}=require('node:child_process');const {parseNodes,chooseNode,isInfoNode}=require('./proxy-pool.cjs');const {ProxyRuntime}=require('./proxy-runtime.cjs');const {McpManager}=require('./mcp-manager.cjs');
const {listRelayAgents,buildRelayPack}=require('./relay-agents.cjs');
const {createRotatingLog}=require('./rotating-log.cjs');
const {AgentWorkspace}=require('./agent-workspace.cjs');
const {AppUpdater}=require('./app-updater.cjs');
const ROOT=path.resolve(__dirname,'..'),DATA=path.join(ROOT,'.arena-gui');
let agentWorkspace,appUpdater;
let agentWin=null;
const BOOT_ID=crypto.randomUUID();
const HOME=path.dirname(ROOT),TUNNEL_DIR=path.join(HOME,'隧道与MCP'),EXAM_DIR=path.join(ROOT,'鹈鹕测试');
// 2026-11-04 修正：上一版曾指向 HOME（工作台根目录），但 txt 一直在 隧道与MCP 里，导致按钮报「未找到打通教程」
const COLDSTART_DIR=TUNNEL_DIR;  // 主版/备用版 txt 就在 隧道与MCP 下
const CDP_PORT=String(process.env.ARENA_DESKTOP_CDP_PORT||'20145');
// 真实绑定的调试端口：Chromium 遇到端口被占会静默用下一个；启动后异步探测并落盘给 backend/外部工具用
let CDP_ACTUAL_PORT=CDP_PORT;
function resolveCdpPort(){
  // 只认 /json/version 返回含 Browser 字段的 CDP 端点，避免把工作区 HTTP 服务（20147）误判成 CDP
  const probe=(port)=>new Promise(resolve=>{let raw='';const req=httpmod.get({host:'127.0.0.1',port,path:'/json/version',timeout:1200},res=>{res.on('data',c=>{raw+=c;if(raw.length>2000)req.destroy();});res.on('end',()=>{try{resolve(!!JSON.parse(raw).Browser);}catch{resolve(false);}});res.on('error',()=>resolve(false));});req.on('error',()=>resolve(false));req.on('timeout',()=>{req.destroy();resolve(false)});});
  (async()=>{
    for(let i=0;i<10;i++){const p=Number(CDP_PORT)+i;if(await probe(p)){CDP_ACTUAL_PORT=String(p);if(p!==Number(CDP_PORT))trace('cdp port fell back to '+p);break;}}
  })();
}

// ---- 工作区 HTTP 服务（修复：面板停在 http 页面时无法跳到 file:// 的 workspace.html）----
// Chromium 不允许 http 页面导航到 file 页面，所以把工作区页也改成 http 提供，
// 面板只做 http -> http 跳转。只监听 127.0.0.1。
const WORKSPACE_PORT=20147;
let workspaceServer=null;
function startWorkspaceServer(){
  const dir=__dirname;
  const files={
    '/':['workspace.html','text/html; charset=utf-8'],
    '/workspace':['workspace.html','text/html; charset=utf-8'],
    '/workspace.html':['workspace.html','text/html; charset=utf-8'],
    '/workspace.js':['workspace.js','application/javascript; charset=utf-8'],
    '/agent-workspace.css':['agent-workspace.css','text/css; charset=utf-8'],
    '/shell.css':['shell.css','text/css; charset=utf-8']
  };
  workspaceServer=httpmod.createServer((req,res)=>{
    try{
      const {pathname}=new URL(req.url,'http://127.0.0.1');
      const hit=files[pathname];
      if(!hit){res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'});return res.end('not found');}
      const body=fs.readFileSync(path.join(dir,hit[0]));
      res.writeHead(200,{'Content-Type':hit[1],'Cache-Control':'no-store','Content-Length':body.length});
      return res.end(body);
    }catch(error){
      trace('workspace server error: '+String(error.message||error));
      try{res.writeHead(500,{'Content-Type':'text/plain; charset=utf-8'});res.end('error');}catch{}
    }
  });
  workspaceServer.on('error',error=>trace('workspace server listen error: '+String(error.message||error)));
  workspaceServer.listen(WORKSPACE_PORT,'127.0.0.1',()=>trace('workspace server on '+WORKSPACE_PORT));
}

fs.mkdirSync(DATA,{recursive:true});
const appLog=createRotatingLog(path.join(DATA,'logs','app.log'),{maxBytes:5*1024*1024,maxFiles:5});
function trace(message){appLog(new Date().toISOString()+' '+message);}
trace('process started');
const mcpManager=new McpManager({dataDir:DATA,runtimeDir:path.join(__dirname,'mcp-runtime'),log:m=>trace('mcp: '+m)});

let capsuleWin=null,capsuleResolve=null,glowWin=null,glowTimer=null;
function showCapsule(danger,tool,summary,coord){try{
 if(!danger&&capsuleResolve)return;
 const wa=screen.getPrimaryDisplay().workArea;
 const w=Math.min(danger?1000:440,Math.max(260,wa.width-16));
 const bounds={width:w,height:72,x:Math.max(wa.x+8,Math.min(wa.x+wa.width-w-8,wa.x+Math.round((wa.width-w)/2))),y:wa.y+8};
 if(!capsuleWin||capsuleWin.isDestroyed()){
  capsuleWin=new BrowserWindow({width:w,height:72,minWidth:w,minHeight:72,maxWidth:w,maxHeight:72,resizable:false,movable:false,maximizable:false,minimizable:false,useContentSize:true,x:bounds.x,y:bounds.y,frame:false,transparent:true,backgroundColor:'#00000000',hasShadow:false,alwaysOnTop:true,skipTaskbar:true,focusable:!!danger,show:false,webPreferences:{nodeIntegration:true,contextIsolation:false,backgroundThrottling:false}});capsuleWin.webContents.setZoomFactor(1);
  capsuleWin.setAlwaysOnTop(true,'screen-saver');capsuleWin.loadFile(path.join(__dirname,'control-box.html'));}
 else{capsuleWin.setMinimumSize(w,72);capsuleWin.setMaximumSize(w,72);capsuleWin.setBounds(bounds);}
 const target=capsuleWin;
 const send=()=>{try{if(capsuleWin!==target||target.isDestroyed())return;capsuleWin.setBounds(bounds);capsuleWin.webContents.send('capsule',{danger:!!danger,tool:tool||'',summary:summary||'',coord:coord||''});capsuleWin.show();capsuleWin.moveTop();capsuleWin.setBounds(bounds);trace('capsule bounds '+JSON.stringify(capsuleWin.getBounds())+' workArea '+JSON.stringify(wa));capsuleWin.webContents.invalidate();}catch{}};
 if(capsuleWin.webContents.isLoading())capsuleWin.webContents.once('did-finish-load',send);else send();
 }catch(e){trace('capsule failed '+e.message);}}
function destroyCapsule(){if(capsuleWin&&!capsuleWin.isDestroyed())capsuleWin.destroy();capsuleWin=null;}
ipcMain.on('capsule-approve',(e,ok)=>{if(capsuleResolve){const r=capsuleResolve;capsuleResolve=null;destroyCapsule();r(!!ok);}});
function showGlow(){try{
 if(!glowWin||glowWin.isDestroyed()){
  const wa=screen.getPrimaryDisplay().bounds;
  glowWin=new BrowserWindow({width:Math.round(wa.width),height:Math.round(wa.height),x:Math.round(wa.x),y:Math.round(wa.y),frame:false,transparent:true,backgroundColor:'#00000000',hasShadow:false,alwaysOnTop:true,skipTaskbar:true,focusable:false,resizable:false,movable:false,show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
  glowWin.setAlwaysOnTop(true,'screen-saver');glowWin.setIgnoreMouseEvents(true);glowWin.loadFile(path.join(__dirname,'control-glow.html'));
 }else{const wa=screen.getPrimaryDisplay().bounds;glowWin.setBounds({width:Math.round(wa.width),height:Math.round(wa.height),x:Math.round(wa.x),y:Math.round(wa.y)});}
 const target=glowWin,epoch=mcpManager.controlSession.epoch;
 const show=()=>{try{if(glowWin!==target||!mcpManager.controlSession.owner||mcpManager.controlSession.epoch!==epoch)return;glowWin.showInactive();glowWin.moveTop();}catch{}};
 if(glowWin.webContents.isLoading())glowWin.webContents.once('did-finish-load',show);else show();
 clearTimeout(glowTimer);
 glowTimer=setTimeout(()=>{if(glowWin&&!glowWin.isDestroyed())glowWin.hide();},4200);
}catch(e){trace('glow failed '+e.message);}}
mcpManager.workspaceGate=()=>agentWorkspace.gate();
mcpManager.activityHandler=({phase,tool,args})=>{
 if(phase==='release'){
  clearTimeout(glowTimer);
  if(glowWin&&!glowWin.isDestroyed())glowWin.hide();
  if(!capsuleResolve)destroyCapsule();
  return;
 }
 if(phase==='start'){showGlow();clearTimeout(glowTimer);}
 // Browser input keeps the blue glow; desktop input also shows its capsule.
 if(phase==='start'&&!String(tool||'').startsWith('browser_')){
  let coord='';
  const loc=args&&(args.loc||args.from_loc);
  if(Array.isArray(loc)&&loc.length>=2)coord=loc[0]+','+loc[1];
  else if(args&&typeof args.x==='number'&&typeof args.y==='number')coord=args.x+','+args.y;
  showCapsule(false,tool,'',coord);
 }
};
mcpManager.approveHandler=async({tool,summary,scope})=>{return await new Promise(resolve=>{capsuleResolve=resolve;showCapsule(true,tool,String(summary||'').slice(0,120));setTimeout(()=>{if(capsuleResolve===resolve){capsuleResolve=null;destroyCapsule();resolve(false);}},60000);});};
// Hardware acceleration enabled (without WebContentsView borderRadius clipping).
if(process.env.ARENA_DISABLE_GPU==='1')app.disableHardwareAcceleration();
app.setPath('userData',path.join(DATA,'desktop-profile'));
app.commandLine.appendSwitch('remote-debugging-address','127.0.0.1');
app.commandLine.appendSwitch('remote-debugging-port',CDP_PORT);
app.commandLine.appendSwitch('lang','zh-CN');
app.commandLine.appendSwitch('enable-logging');
if(!app.requestSingleInstanceLock()){app.quit();return;}
agentWorkspace=new AgentWorkspace(DATA);
appUpdater=new AppUpdater({root:ROOT,dataDir:DATA,version:require('./package.json').version});
// 右键菜单：复制/粘贴（内嵌网页、侧栏、输入框通用，2026-12-28 用户要求）
try{
 const {Menu:CtxMenu}=require('electron');
 app.on('web-contents-created',(_e,contents)=>{
  contents.on('context-menu',(_ev,params)=>{
   const items=[];
   const editable=!!params.isEditable;
   const hasSel=!!(params.selectionText&&params.selectionText.trim());
   if(params.linkURL)items.push({label:'复制链接',click:()=>clipboard.writeText(params.linkURL)});
   if(params.srcURL&&params.mediaType==='image'){
    items.push({label:'复制图片',click:()=>{try{contents.copyImageAt(params.x,params.y);}catch{}}});
    items.push({label:'复制图片链接',click:()=>clipboard.writeText(params.srcURL)});
   }
   if(items.length)items.push({type:'separator'});
   if(editable){
    const f=params.editFlags||{};
    items.push({role:'undo',label:'撤销',enabled:!!f.canUndo});
    items.push({role:'redo',label:'重做',enabled:!!f.canRedo});
    items.push({type:'separator'});
    items.push({role:'cut',label:'剪切',enabled:!!f.canCut});
    items.push({role:'copy',label:'复制',enabled:!!f.canCopy});
    items.push({role:'paste',label:'粘贴',enabled:!!f.canPaste});
    items.push({type:'separator'});
    items.push({role:'selectAll',label:'全选',enabled:!!f.canSelectAll});
   }else{
    items.push({role:'copy',label:'复制',enabled:hasSel});
    items.push({role:'selectAll',label:'全选'});
   }
   const hostWin=BrowserWindow.fromWebContents(contents);
   CtxMenu.buildFromTemplate(items).popup(hostWin?{window:hostWin}:{});
  });
 });
}catch(e){try{trace('context menu setup failed: '+String(e.message||e));}catch{}}
// 全局隐藏所有窗口/弹窗滚动条，保留滚动（滚轮/触控板/键盘）
try{
 const hideAllScrollbars=(contents)=>{
  const css='*{scrollbar-width:none!important}::-webkit-scrollbar,*::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}';
  const inject=()=>{try{if(contents.getURL().includes('mcp=1'))return;contents.insertCSS(css,{cssOrigin:'user'}).catch(()=>{});}catch{}}; // local MCP popup keeps immersive same-color scrollbar
  contents.on('dom-ready',inject);
  contents.on('did-finish-load',inject);
 };
 app.on('web-contents-created',(_e,contents)=>hideAllScrollbars(contents));
}catch(e){try{trace('scrollbar hide setup failed: '+String(e.message||e));}catch{}}

mcpManager.startAll().then(st=>trace('mcp all ready (gateway+windows+browser+'+((st&&st.tunnel&&st.tunnel.mode)||'unknown')+')')).catch(e=>trace('mcp autostart partial/failed: '+String(e.message||e)));
const PIPE='\\\\.\\pipe\\arena-workbench-'+crypto.createHash('sha256').update(ROOT.toLowerCase()).digest('hex').slice(0,16);
let win,panel,arena,mail,sidebar,divider,controls,windowdots,toast,toastClip,fabView,backend,mcpWin=null,settings={},mailboxes=[],activeMail='',currentView='arena',modal=false,apiEnv={},quitting=false;
let proxyData={nodes:[],bindings:{},enabled:false,autoFailover:true},proxyRuntime,proxyError='';
const PROXY_VAULT=path.join(DATA,'proxies.dpapi');
const VAULT=path.join(DATA,'mailboxes.dpapi'),SETTINGS=path.join(DATA,'desktop-settings.json');
const SIDEBAR_W=256;
function sidebarWidth(){return settings.sidebarCollapsed?0:Math.max(200,Math.min(480,Math.round(Number(settings.sidebarWidth)||SIDEBAR_W)));}
let sideCache={me:null,active:null,archived:null,avatar:'',avatarFor:'',at:0,error:''};
let backendSyncedEmail='';
let sideBusy=false,sideDirty=false;const sideFresh=new Set();
let sideNetDirect=true,shellThemeTries=0,shellThemeTimer=null,sidebarRefreshTimer=null;
// 右下角机器人气泡（连抽/单次识别时出现）与消息卡片的尺寸/可见状态
let toastW=260,toastH=70,toastWantVisible=false,mascotTimer=null,mascotWasRunning=false,mascotFinishTimer=null,mascotAutoTimer=null,mascotLastRef=null;
function envFile(){const env={};for(const line of fs.readFileSync(path.join(DATA,'.env'),'utf8').split(/\r?\n/)){const m=line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);if(m)env[m[1]]=m[2];}return env;}
function saveSettings(){fs.writeFileSync(SETTINGS,JSON.stringify(settings,null,2),'utf8');}
function loadVault(){if(!fs.existsSync(VAULT))return [];if(!safeStorage.isEncryptionAvailable()){trace('safeStorage unavailable, vault starts empty');return [];}try{return JSON.parse(safeStorage.decryptString(fs.readFileSync(VAULT)));}catch(error){trace('vault decrypt failed ('+String(error.message||error)+'), starting empty; file kept at '+VAULT);return [];}}
function saveVault(){if(!safeStorage.isEncryptionAvailable())throw new Error('系统凭据加密不可用');const tmp=VAULT+'.tmp';fs.writeFileSync(tmp,safeStorage.encryptString(JSON.stringify(mailboxes)));fs.renameSync(tmp,VAULT);}
function state(){return {collapsed:!!settings.collapsed,panelWidth:px(settings.panelWidth),arenaAccounts:settings.arenaAccounts||[],proxyPool:{error:proxyError,enabled:proxyData.enabled,autoFailover:proxyData.autoFailover!==false,nodes:proxyData.nodes.map(n=>({id:n.id,name:n.node.name,type:n.node.type,check:n.check||null})),bindings:proxyData.bindings},view:currentView,arenaUrl:arena&&!arena.webContents.isDestroyed()?arena.webContents.getURL():'',mailUrl:mail&&!mail.webContents.isDestroyed()?mail.webContents.getURL():'',proxy:settings.proxy||'',email:settings.arenaEmail||'',apiBase:'http://127.0.0.1:20140/v1',accounts:mailboxes.map(a=>({email:a.email,hasPassword:!!a.password,hasToken:!!(a.clientId&&a.refreshToken)})),activeMail};}
function publish(){if(win&&!win.isDestroyed())win.webContents.send('workbench-state',state());}
function hideViews(){for(const view of [panel,arena,mail,sidebar,divider,controls,windowdots,toast,fabView])if(view&&!view.webContents.isDestroyed())view.setVisible(false);}
function disposeView(view){if(!view)return;try{view.setVisible(false);if(view===toast){
    toastClip.removeChildView(view);
    win?.contentView.removeChildView(toastClip);
    toastClip=null;
  }else win?.contentView.removeChildView(view);}catch{}if(!view.webContents.isDestroyed())view.webContents.close({waitForBeforeUnload:false});}
function positionToast(width,height){
  if(toast){const tw=Math.max(40,toastW),th=Math.max(40,toastH);toastClip.setBounds({x:Math.max(0,width-tw-20),y:Math.max(0,height-th-78),width:tw,height:th});
    // Keep the renderer at a constant size and clip input to the visible panel.
    toast.setBounds({x:tw-440,y:th-800,width:440,height:800});
  }
}
function layout(){if(!win||!arena)return;if(win.isMinimized()||!win.isVisible()){hideViews();return;}const [width,height]=win.getContentSize();if(width<800||height<300)return;const top=40,left=sidebarWidth(),m=8;
  if(sidebar)sidebar.setBounds({x:0,y:0,width:left,height:Math.max(1,height)});
  for(const view of [arena,mail])if(view)view.setBounds({x:left+m,y:top+m,width:Math.max(1,width-left-2*m),height:Math.max(1,height-top-2*m)});
  if(divider)divider.setBounds({x:Math.max(0,left-1),y:top,width:10,height:Math.max(1,height-top)});
  if(panel)panel.setVisible(false);mail?.setVisible(false);if(divider)divider.setVisible(!modal&&left>0);if(controls)controls.setBounds({x:0,y:0,width:200,height:40});if(windowdots)windowdots.setBounds({x:Math.max(0,width-88),y:0,width:88,height:40});positionToast(width,height);
  fabView?.setBounds({x:width-86,y:height-90,width:66,height:66});
  fabView?.setVisible(!modal);
  controls?.setVisible(!modal);windowdots?.setVisible(!modal);toast?.setVisible(!modal&&toastWantVisible);sidebar?.setVisible(!modal&&left>0);arena?.setVisible(!modal);}
const __clipPermSessions=new WeakSet();
function installClipboardPermission(ses){
 if(!ses||__clipPermSessions.has(ses))return;__clipPermSessions.add(ses);
 const allow=(permission,url)=>{try{const u=new URL(String(url||''));return u.protocol==='https:'&&(permission==='clipboard-sanitized-write'||permission==='clipboard-write');}catch{return false;}};
 ses.setPermissionRequestHandler((wc,permission,callback,details)=>callback(allow(permission,(details&&details.requestingUrl)||(wc&&wc.getURL()))));
 ses.setPermissionCheckHandler((wc,permission,requestingOrigin,details)=>allow(permission,(details&&details.requestingUrl)||requestingOrigin||(wc&&wc.getURL())));
}
function secureView(view){view.webContents.setWindowOpenHandler(({url})=>{
  if(!/^https:\/\//i.test(url))return {action:'deny'};
  return {action:'allow',overrideBrowserWindowOptions:{parent:win,width:1000,height:760,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,session:view.webContents.session}}};
});view.webContents.on('will-navigate',(event,url)=>{if(!/^https:\/\//i.test(url))event.preventDefault();});
 view.webContents.on('did-navigate',publish);view.webContents.on('did-navigate-in-page',publish);
 view.webContents.on('render-process-gone',(_,details)=>trace('site renderer gone: '+details.reason));
 view.webContents.on('will-prevent-unload',event=>event.preventDefault());
 installClipboardPermission(view.webContents.session);
}
function px(value){return Number.isFinite(value)&&value>=300?Math.round(value):0;}
let proxyFailStreak={},proxyHealthBusy=false,proxyHealthTimer=null;
function pruneProxyInfoNodes(){const before=proxyData.nodes.length;proxyData.nodes=proxyData.nodes.filter(n=>!isInfoNode(n.node));let changed=before!==proxyData.nodes.length;for(const k of Object.keys(proxyData.bindings||{})){if(!proxyData.nodes.some(n=>n.id===proxyData.bindings[k])){const next=chooseNode(proxyData.nodes,proxyData.bindings);if(next)proxyData.bindings[k]=next.id;else delete proxyData.bindings[k];changed=true;}}if(changed){try{saveProxyVault();}catch{}trace('proxy info nodes pruned '+(before-proxyData.nodes.length));}return changed;}
function proxyStatus(){pruneProxyInfoNodes();const email=settings.arenaEmail||'';const cur=proxyData.nodes.find(n=>n.id===proxyData.bindings[email]);return {enabled:!!proxyData.enabled,autoFailover:proxyData.autoFailover!==false,count:proxyData.nodes.length,current:cur?cur.node.name:'',currentCheck:cur?.check||null,error:proxyError||'',defaultProxy:String(settings.proxy||'')};}
async function checkNodeHealth(n){
 const key='health-'+n.id,started=Date.now();
 try{
  const port=await proxyRuntime.start(key,n.node);
  const ses=session.fromPartition('proxy-health-'+n.id);
  await ses.setProxy({mode:'fixed_servers',proxyRules:'http://127.0.0.1:'+port});
  let ok=false;
  for(const u of ['https://www.google.com/','https://api.ipify.org']){
   try{const r=await ses.fetch(u,{signal:AbortSignal.timeout(8000)});if(r.ok||r.status<500){ok=true;break;}}catch{}
  }
  n.check={ok,ms:Date.now()-started,at:Date.now(),...(n.check?.ip?{ip:n.check.ip}:{})};
  return ok;
 }catch(e){
  if(String(e.message||e).includes('Mihomo')){proxyError='Mihomo核心未安装，节点池暂不能用';return null;}
  n.check={ok:false,at:Date.now()};return false;
 }finally{try{await proxyRuntime.stop(key);}catch{}}
}
async function proxyFailover(email,failedId){
 const next=chooseNode(proxyData.nodes.filter(n=>n.id!==failedId),proxyData.bindings);
 if(!next)return false;
 proxyData.bindings[email]=next.id;saveProxyVault();
 trace('proxy failover -> '+next.node.name);
 if(arena&&!arena.webContents.isDestroyed())await applyProxy(arena.webContents.session,email);
 if(mail&&activeMail===email&&!mail.webContents.isDestroyed())await applyProxy(mail.webContents.session,email);
 publish();return true;
}
async function proxyHealthTick(){
 if(proxyHealthBusy||!proxyData.enabled||proxyData.autoFailover===false||proxyData.nodes.length<2)return;
 const email=settings.arenaEmail||'';
 const cur=proxyData.nodes.find(n=>n.id===proxyData.bindings[email]);
 if(!cur)return;
 proxyHealthBusy=true;
 try{
  const ok=await checkNodeHealth(cur);
  if(ok===null)return;
  if(ok){proxyFailStreak[email]=0;saveProxyVault();publish();return;}
  proxyFailStreak[email]=(proxyFailStreak[email]||0)+1;
  trace('proxy health fail '+cur.node.name+' streak '+proxyFailStreak[email]);
  saveProxyVault();publish();
  if(proxyFailStreak[email]>=2){proxyFailStreak[email]=0;await proxyFailover(email,cur.id);}
 }catch(e){trace('proxy health error: '+String(e.message||e));}
 finally{proxyHealthBusy=false;}
}
function startProxyHealth(){
 if(proxyHealthTimer)return;
 proxyHealthTimer=setInterval(()=>{proxyHealthTick().catch(()=>{});},60000);
 setTimeout(()=>{proxyHealthTick().catch(()=>{});},20000);
}

function resizePanel(delta){settings.sidebarWidth=Math.max(200,Math.min(480,(Math.round(Number(settings.sidebarWidth))||SIDEBAR_W)+delta));saveSettings();layout();return state();}
async function fetchSubscription(url){
 const headers={'User-Agent':'clash.meta','Accept':'*/*'};
 const routes=[
  ['本地代理',async()=>{const ses=session.fromPartition('proxy-sub-fetch');const value=String(settings.proxy||'http://127.0.0.1:7890').trim();await ses.setProxy(value?{mode:'fixed_servers',proxyRules:value}:{mode:'direct'});return ses.fetch(url,{headers,signal:AbortSignal.timeout(15000)});}],
  ['直连',()=>fetch(url,{headers,signal:AbortSignal.timeout(10000),redirect:'follow'})]
 ];
 if(arena&&!arena.webContents.isDestroyed())routes.push(['当前会话',()=>arena.webContents.session.fetch(url,{headers,signal:AbortSignal.timeout(15000)})]);
 const attempts=[];
 for(const [name,fn] of routes){
  try{
   const r=await fn();
   if(!r.ok){attempts.push(name+' HTTP '+r.status);continue;}
   const text=await r.text();
   if(text.length>4*1024*1024)throw Error('订阅超过4MB');
   const head=text.trimStart().slice(0,200).toLowerCase();
   if(head.startsWith('<!doctype')||head.startsWith('<html')){attempts.push(name+' 返回网页而非订阅');continue;}
   if(!text.trim()){attempts.push(name+' 返回空');continue;}
   trace('subscription fetched via '+name+' bytes '+text.length);
   return text;
  }catch(e){
   if(String(e.message||e).includes('超过4MB'))throw e;
   attempts.push(name+' '+((e.name==='TimeoutError'||e.name==='AbortError')?'超时':String((e.cause&&e.cause.code)||e.message||e).slice(0,80)));
  }
 }
 throw Error('订阅读取失败（'+attempts.join('；')+'）。检查链接是否过期，或先开本地代理再导入');
}
async function applyProxy(ses,email=settings.arenaEmail){pruneProxyInfoNodes();if(proxyData.enabled&&!proxyData.nodes.length){proxyData.enabled=false;saveProxyVault();trace('proxy pool enabled with no nodes; auto-disabled to avoid blackhole');}if(proxyData.enabled){await ses.setProxy({mode:'fixed_servers',proxyRules:'http://127.0.0.1:1'});let node=proxyData.nodes.find(n=>n.id===proxyData.bindings[email]);if(!node){node=chooseNode(proxyData.nodes,proxyData.bindings);if(!node)throw Error('没有可用节点，请导入或检测节点');proxyData.bindings[email]=node.id;saveProxyVault();}await ses.setProxy({mode:'fixed_servers',proxyRules:'http://127.0.0.1:1'});let port;try{port=await proxyRuntime.start(email,node.node);}catch(e){if(proxyData.autoFailover===false||String(e.message||e).includes('Mihomo'))throw e;node.check={ok:false,at:Date.now()};const next=chooseNode(proxyData.nodes.filter(n=>n.id!==node.id),proxyData.bindings);if(!next)throw e;proxyData.bindings[email]=next.id;saveProxyVault();trace('proxy start failover -> '+next.node.name);return applyProxy(ses,email);}await ses.setProxy({mode:'fixed_servers',proxyRules:'http://127.0.0.1:'+port,proxyBypassRules:'<local>;localhost;127.0.0.1;::1;10.0.0.0/8;172.16.0.0/12;192.168.0.0/16;100.64.0.0/10'});await ses.closeAllConnections();return;} const value=String(settings.proxy||'').trim();await ses.setProxy(value?{mode:'fixed_servers',proxyRules:value,proxyBypassRules:'<local>;localhost;127.0.0.1;::1;10.0.0.0/8;172.16.0.0/12;192.168.0.0/16;100.64.0.0/10'}:{mode:'direct'});await ses.closeAllConnections();}
async function bridgeRequest(route,body,timeoutMs=0){const controller=timeoutMs?new AbortController():null;const timer=controller?setTimeout(()=>controller.abort(),timeoutMs):null;try{const response=await fetch('http://127.0.0.1:20140'+route,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+apiEnv.ARENA_AGENT_BRIDGE_KEY,'Content-Type':'application/json'},...(controller?{signal:controller.signal}:{}),...(body?{body:JSON.stringify(body)}:{})});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'本地服务不可用');return result;}catch(error){if(error&&error.name==='AbortError')throw new Error('等待回复超时（模型可能卡在生成中），已放弃本次请求');throw error;}finally{if(timer)clearTimeout(timer);}}
async function openMail(email){const a=mailboxes.find(x=>x.email===email);if(!a)throw new Error('请先选择邮箱');activeMail=email;
 if(mail){disposeView(mail);mail=null;}
 const partition='persist:mail-'+crypto.createHash('sha256').update(email).digest('hex').slice(0,20);
 const ses=session.fromPartition(partition);await applyProxy(ses,email);
 mail=new WebContentsView({webPreferences:{session:ses,nodeIntegration:false,contextIsolation:true,sandbox:true}});secureView(mail);win.contentView.addChildView(mail);
 const {mailboxWebUrl}=await import('./mail.mjs');currentView='mail';layout();await mail.webContents.loadURL(mailboxWebUrl(email)).catch(()=>{});publish();
}
async function main(){
 trace('main ready');
  try{const ctrl=new AbortController();setTimeout(()=>ctrl.abort(),2000);const r=await fetch('http://127.0.0.1:'+CDP_PORT+'/json/list',{signal:ctrl.signal});trace('cdp probe '+(r.ok?'ok':'http '+r.status)+' on '+CDP_PORT);}catch(e){trace('cdp probe failed on '+CDP_PORT+': '+String((e&&e.cause&&e.cause.code)||(e&&e.message)||e)+' (continue normal start)');}
 apiEnv=envFile();try{settings=JSON.parse(fs.readFileSync(SETTINGS,'utf8'));}catch{settings={proxy:'http://127.0.0.1:7890'};}if(!settings.proxy)settings.proxy='http://127.0.0.1:7890';if(settings.closeToTray===undefined)settings.closeToTray=true;if(settings.trayNoticeShown===undefined)settings.trayNoticeShown=false;
 // MCP resources 数据源：鹈鹕（本进程状态）+ 指纹连抽（后端 20140 /api/harvest/status）
 mcpManager.statusProviders={
   pelican:async()=>pelicanStatusSnapshot(),
   harvest:async()=>{try{const r=await fetch('http://127.0.0.1:20140/api/harvest/status',{headers:{Authorization:'Bearer '+apiEnv.ARENA_AGENT_BRIDGE_KEY}});if(!r.ok)return {ok:false,status:r.status,error:'harvest status HTTP '+r.status};return await r.json();}catch(e){return {ok:false,error:String((e&&e.message)||e)};}},
 };
 mailboxes=loadVault();proxyRuntime=new ProxyRuntime(DATA);startProxyHealth();if(fs.existsSync(PROXY_VAULT)){try{proxyData=JSON.parse(safeStorage.decryptString(fs.readFileSync(PROXY_VAULT)));}catch(error){trace('proxy vault decrypt failed ('+String(error.message||error)+'), starting empty');}}
 const {CredentialStore}=await import('../src/credentials.mjs');
 const credentials=new CredentialStore({filePath:path.join(DATA,'credentials.json'),secret:apiEnv.STORAGE_ENCRYPTION_KEY});credentials.load();
 const account=credentials.primary();if(account&&!settings.arenaEmail)settings.arenaEmail=account.email;settings.arenaAccounts||=[];settings.partitions||={};if(account&&!settings.arenaAccounts.includes(account.email)){settings.arenaAccounts.push(account.email);settings.partitions[account.email]='';}saveSettings();
 nativeTheme.themeSource='system';
 const {Menu}=require('electron');
 Menu.setApplicationMenu(Menu.buildFromTemplate([{label:'编辑',submenu:[
   {role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'}]}]));
 const _wa=screen.getPrimaryDisplay().workArea;const _sb=settings.winBounds||{};const _w=Math.min(_wa.width,Math.max(1100,Number(_sb.width)||1560)),_h=Math.min(_wa.height,Math.max(720,Number(_sb.height)||1000));
 win=new BrowserWindow({show:false,frame:false,width:_w,height:_h,x:_wa.x+Math.max(0,Math.min(_wa.width-_w,Number(_sb.x)-_wa.x||0)),y:_wa.y+Math.max(0,Math.min(_wa.height-_h,Number(_sb.y)-_wa.y||0)),minWidth:1100,minHeight:720,title:'Arena Worker',icon:path.join(__dirname,'app-mark.png'),backgroundColor:'#252523',autoHideMenuBar:true,
  webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
 let _boundsTimer=null;const _saveBounds=()=>{clearTimeout(_boundsTimer);_boundsTimer=setTimeout(()=>{try{if(win&&!win.isDestroyed()&&!win.isMinimized()){settings.winMaximized=win.isMaximized();if(!win.isMaximized())settings.winBounds=win.getBounds();saveSettings();}}catch{}},400);};win.on('resize',_saveBounds);win.on('move',_saveBounds);
 win.once('ready-to-show',()=>{if(settings.winMaximized)win?.maximize();if(!process.argv.includes('--hidden')){win?.show();win?.focus();}layout();if(process.argv.includes('--open-mcp'))openMcpWindow();if(process.argv.includes('--open-workspace'))openAgentWorkspace();});
 createTray();
 win.on('unresponsive',()=>trace('native window unresponsive'));win.on('responsive',()=>trace('native window responsive'));
 win.webContents.on('render-process-gone',(_,details)=>trace('shell renderer gone: '+details.reason));
 win.webContents.on('console-message',(_event,...args)=>{const detail=args[0];if(detail&&typeof detail==='object'&&detail.level==='error')trace('shell console error: '+String(detail.message).slice(0,300));});
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 panel=new WebContentsView({webPreferences:{preload:path.join(__dirname,'workspace-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
 sidebar=new WebContentsView({webPreferences:{preload:path.join(__dirname,'sidebar-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
 divider=new WebContentsView({webPreferences:{preload:path.join(__dirname,'divider-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
 if(settings.pendingPartition){delete settings.pendingPartition;saveSettings();}
 const browserSession=session.fromPartition(settings.partitions[settings.arenaEmail]||'');try{await applyProxy(browserSession);}catch(error){proxyError=String(error.message||error);trace('account proxy unavailable; management remains open');}
 if(account&&account.email===settings.arenaEmail){const existing=await browserSession.cookies.get({url:'https://arena.ai'});if(!existing.some(c=>c.name.startsWith('arena-auth-prod-v1'))){
   const {cookieHeaderToObjects}=await import('../src/cookie.mjs');for(const c of cookieHeaderToObjects(account.cookieHeader)){await browserSession.cookies.set({url:'https://arena.ai',name:c.name,value:c.value,path:'/',secure:true}).catch(()=>{});}
 }}
 arena=new WebContentsView({webPreferences:{session:browserSession,preload:path.join(__dirname,'arena-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});attachArena(arena);
 win.contentView.addChildView(panel);win.contentView.addChildView(sidebar);win.contentView.addChildView(arena);
 sidebar.setBackgroundColor(currentPalette().side);sidebar.webContents.loadFile(path.join(__dirname,'sidebar.html'));
 sidebar.webContents.on('did-finish-load',()=>applyShellTheme(currentPalette()));
 divider.setBackgroundColor('#00000000');divider.setBounds({x:0,y:0,width:10,height:1});divider.webContents.loadFile(path.join(__dirname,'divider.html'));
 win.contentView.addChildView(divider);
 controls=new WebContentsView({webPreferences:{preload:path.join(__dirname,'controls-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,transparent:true}});
 controls.setBackgroundColor('#00000000');win.contentView.addChildView(controls);
 controls.webContents.loadFile(path.join(__dirname,'controls.html'));
 controls.webContents.on('did-finish-load',()=>applyShellTheme(currentPalette()));
 windowdots=new WebContentsView({webPreferences:{preload:path.join(__dirname,'windowdots-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,transparent:true}});
 windowdots.setBackgroundColor('#00000000');win.contentView.addChildView(windowdots);
 windowdots.webContents.loadFile(path.join(__dirname,'windowdots.html'));
 fabView=new WebContentsView({webPreferences:{preload:path.join(__dirname,'toast-preload.cjs'),sandbox:true,contextIsolation:true,transparent:true}});
 fabView.setBackgroundColor('#00000000');
 win.contentView.addChildView(fabView);
 fabView.webContents.on('did-finish-load',()=>{
   fabView.webContents.send('shell-theme',currentPalette());
   fabView.webContents.send('fab-state',fabState);
 });
 fabView.webContents.loadFile(path.join(__dirname,'toast.html'),{query:{surface:'button'}});
 toast=new WebContentsView({webPreferences:{backgroundThrottling:false,preload:path.join(__dirname,'toast-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,transparent:true}});
 toast.setVisible(false);
 toast.setBackgroundColor('#00000000');toastClip=new View();
 toastClip.addChildView(toast);
 win.contentView.addChildView(toastClip);
 toast.webContents.loadFile(path.join(__dirname,'toast.html'),{query:{surface:'panel'}});
 toast.webContents.on('did-finish-load',()=>applyShellTheme(currentPalette()));
 win.on('resize',layout);win.on('restore',layout);win.on('show',layout);win.on('minimize',hideViews);win.on('hide',hideViews);win.on('session-end',()=>{quitting=true;});win.on('close',(e)=>{if(!quitting&&settings.closeToTray!==false){e.preventDefault();try{win.hide();}catch{} if(!settings.trayNoticeShown){settings.trayNoticeShown=true;saveSettings();try{new (require('electron').Notification)({title:'Arena Worker 仍在后台运行',body:'MCP 与公网隧道保持在线；点击托盘图标可恢复窗口，托盘菜单可以退出。'}).show();}catch{}} trace('close to tray');return;} for(const view of [panel,arena,mail,sidebar,divider,controls,windowdots,toast,fabView])disposeView(view);panel=arena=mail=sidebar=divider=controls=windowdots=toast=fabView=null;});win.on('closed',()=>{mcpWin?.close();win=null;if(!quitting)app.quit();});
 startWorkspaceServer();
 await win.loadFile(path.join(__dirname,'shell.html'));layout();
 trace('shell loaded');
 await panel.webContents.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<body style="font:14px sans-serif;color:#708579;padding:24px;background:#f3f8f4">本地管理面板启动中…</body>'));
 arena.webContents.loadURL('https://arena.ai/agent').catch(()=>{});
 const output=fs.openSync(path.join(DATA,'desktop-backend.log'),'a');
 resolveCdpPort();
 await new Promise(r=>setTimeout(r,400)); // 等 CDP 端口探测出结果再传给 backend
 backend=spawn(process.env.ARENA_NODE_PATH||(fs.existsSync(path.join(ROOT,'runtime','node.exe'))?path.join(ROOT,'runtime','node.exe'):'C:\\Program Files\\nodejs\\node.exe'),['src/index.mjs'],{cwd:ROOT,windowsHide:true,
   env:{...process.env,...apiEnv,ARENA_LAUNCHER_INSTANCE:BOOT_ID,DATA_DIR:DATA,ARENA_DESKTOP_CDP_URL:`http://127.0.0.1:${CDP_ACTUAL_PORT}`,ARENA_DESKTOP_ACTIVE_EMAIL:settings.arenaEmail||'',ARENA_DESKTOP_SWITCH_PENDING:settings.needsSync?'1':'0'},stdio:['ignore',output,output]});fs.closeSync(output);
 backend.on('error',error=>trace('backend spawn error: '+error.message));
 backend.on('exit',(code,signal)=>{trace(`backend exit code=${code} signal=${signal}`);if(!quitting&&win)win.webContents.send('workbench-error','API 服务退出：'+code+'。请查看桌面日志。');});
 for(let i=0;i<100;i++){try{const r=await fetch('http://127.0.0.1:20140/health');if(r.ok)break;}catch{}await new Promise(r=>setTimeout(r,200));}
 await panel.webContents.loadURL('http://127.0.0.1:20140/').catch(error=>trace('panel awaiting API: '+error.message));
 trace('panel loaded');
 await panel.webContents.insertCSS('.topbar,.banner,#accountLoginForm{display:none!important}.wrap{padding:8px 10px!important}.layout{grid-template-columns:1fr!important}.brand p{white-space:normal}.tabs{position:static!important;display:flex!important;gap:4px;padding:6px 10px;background:#fff;border-bottom:1px solid var(--line)}.stats{gap:6px!important;margin:0 0 8px!important}.stat{padding:7px 10px!important;min-width:0!important;flex:1 1 0!important}.stat .v{font-size:17px!important}.stat .sub{display:none!important}.panel{padding:11px!important}.side{gap:8px!important}.layout{gap:8px!important}.card{padding:10px!important;margin-bottom:6px!important}.card .sc-actions{gap:6px!important}.card .sc-url{margin-top:6px!important;padding:7px 9px!important}.selbar{gap:6px!important;margin-bottom:6px!important}.poolbar{gap:6px!important;margin-bottom:6px!important}.form-row{gap:8px!important;margin-bottom:8px!important}.field{margin-bottom:8px!important}.row{gap:6px!important;margin-bottom:6px!important}.hint{padding:8px 10px!important}.code-block{margin-bottom:8px!important}.separator{margin:16px 0!important}');
 panel.webContents.executeJavaScript('window.scrollTo(0,0)').catch(()=>{});
 applyShellTheme(currentPalette());
 startThemePolling();
 publish();
}
// ================= 侧栏：官网历史 / 账号 / 主题同步 =================
function sidebarSender(){return sidebar&&!sidebar.webContents.isDestroyed()?sidebar.webContents:null;}
function pushSidebar(){const sc=sidebarSender();if(sc)sc.send('sidebar-state',sidebarState());}
function sendToast(state){try{if(toast&&!toast.webContents.isDestroyed())toast.webContents.send('toast-state',state);}catch{}}
// ---- 右下角机器人气泡：状态推进 ----
function pushMascot(state){mascotLastRef=state;try{if(toast&&!toast.webContents.isDestroyed())toast.webContents.send('mascot-state',state);}catch{}}
function clearMascotAuto(){if(mascotAutoTimer){clearTimeout(mascotAutoTimer);mascotAutoTimer=null;}}
function mascotFlash(state,holdMs=7000){
  clearMascotAuto();
  pushMascot(state);
  if(holdMs>0){const mine=state;mascotAutoTimer=setTimeout(()=>{mascotAutoTimer=null;if(!mascotTimer&&mascotLastRef===mine)pushMascot(null);},holdMs);}
}
function stopMascotWatch(){if(mascotTimer){clearInterval(mascotTimer);mascotTimer=null;}}
async function pollMascot(){
  try{
    const s=await bridgeRequest('/api/harvest/status');
    if(!s||typeof s!=='object')return;
    if(s.running){
      clearMascotAuto();
      if(mascotFinishTimer){clearTimeout(mascotFinishTimer);mascotFinishTimer=null;}
      mascotWasRunning=true;
      pushMascot(s);
    }else if(mascotWasRunning||Number(s.done||0)>0){
      mascotWasRunning=false;
      clearMascotAuto();
      let titled=false;
      for(const r of (s.rounds||[]))if(r&&r.sessionId&&r.renamed){sideCache.active=(sideCache.active||[]).map(x=>x.id===r.sessionId?{...x,title:r.renamed}:x);if(sideCache.archived)sideCache.archived=sideCache.archived.map(x=>x.id===r.sessionId?{...x,title:r.renamed}:x);titled=true;}
      if(titled)pushSidebar();
      pushMascot(s);
      stopMascotWatch();
      scheduleSidebarRefresh(300);
      if(mascotFinishTimer)clearTimeout(mascotFinishTimer);
      mascotFinishTimer=setTimeout(()=>{mascotFinishTimer=null;if(!mascotTimer&&mascotLastRef===s)pushMascot(null);},7000);
    }else{
      mascotWasRunning=false;
      stopMascotWatch();
      if(mascotLastRef)pushMascot(null);
    }
  }catch(error){
    stopMascotWatch();
    pushMascot(null);
    trace('mascot harvest poll failed: '+String(error.message||error));
  }
}
function startMascotWatch(){
  if(mascotTimer)return;
  clearMascotAuto();
  mascotTimer=setInterval(pollMascot,1500);
  pollMascot();
}
function sidebarState(){return {collapsed:!!settings.sidebarCollapsed,loggedIn:!!(sideCache.me&&sideCache.me.email),me:sideCache.me,avatar:sideCache.avatar||'',active:sideCache.active||[],archived:sideCache.archived||null,error:sideCache.error||'',busy:sideBusy,current:currentSessionId(),accounts:(settings.arenaAccounts||[]).map(email=>({email,active:email===settings.arenaEmail}))};}
function scheduleSidebarRefresh(delay=0){if(sidebarRefreshTimer)clearTimeout(sidebarRefreshTimer);sidebarRefreshTimer=setTimeout(()=>{sidebarRefreshTimer=null;refreshSidebar().catch(error=>trace('sidebar refresh failed: '+String(error.message||error)));},delay);}
async function runInArena(code,timeout=5000){if(!arena||arena.webContents.isDestroyed())throw Error('官网页面尚未就绪');return Promise.race([arena.webContents.executeJavaScript(code,true),new Promise((_,reject)=>setTimeout(()=>reject(Error('页面脚本超时')),timeout))]);}
async function arenaGo(url){if(!arena||arena.webContents.isDestroyed())return;try{await arena.webContents.loadURL(url);}catch(error){if(!/ERR_ABORTED/.test(String(error.message||error)))trace('arenaGo failed: '+String(error.message||error));}}
function currentSessionId(){try{const u=arena&&!arena.webContents.isDestroyed()?arena.webContents.getURL():'';const m=/\/agent\/([a-f0-9-]{36})/i.exec(u);return m?m[1]:'';}catch{return '';}}
async function loadAvatar(url){try{const res=await arena.webContents.session.fetch(url,{signal:AbortSignal.timeout(8000)});if(!res.ok)return '';const buf=Buffer.from(await res.arrayBuffer());const img=nativeImage.createFromBuffer(buf).resize({width:56,height:56});return img.toDataURL();}catch{return '';}}
async function pageFetch(route,opts={}){const code=`(async()=>{try{const r=await fetch(${JSON.stringify(route)},${JSON.stringify({method:opts.method||'GET',credentials:'include',headers:{'Content-Type':'application/json'},...(opts.body?{body:JSON.stringify(opts.body)}:{})})});const t=await r.text();return {status:r.status,ok:r.ok,body:t};}catch(e){return {status:0,ok:false,body:String(e&&e.message||e)};}})()`;return runInArena(code,opts.timeout||10000);}
async function arenaApi(route,{method='GET',body,timeout=10000}={}){
  const url='https://arena.ai'+route;
  if(sideNetDirect){
    try{
      const res=await arena.webContents.session.fetch(url,{method,credentials:'include',signal:AbortSignal.timeout(timeout),headers:{'Referer':'https://arena.ai/agent','Accept-Language':'zh-CN,zh;q=0.9','Sec-CH-UA':'"Chromium";v="156"',...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
      if(res.status===401||res.status===403)throw Error('未登录或登录已失效');
      if(!res.ok)throw Error('接口返回 '+res.status);
      return await res.json();
    }catch(error){
      if(/未登录或登录已失效/.test(String(error.message||error)))throw error;
      sideNetDirect=false;trace('arenaApi direct fetch failed, falling back to page fetch: '+String(error.message||error));
    }
  }
  const r=await pageFetch(route,{method,body,timeout});
  if(r.status===401||r.status===403)throw Error('未登录或登录已失效');
  if(!r.ok)throw Error('接口返回 '+(r.status||'未知错误'));
  try{return JSON.parse(r.body);}catch{throw Error('接口返回内容解析失败');}
}
async function fetchHistory(archived){
  const items=[];let cursor='';
  for(let guard=0;guard<6;guard+=1){
    const qs=new URLSearchParams({limit:'50',includeArchived:archived?'true':'false'});
    if(archived)qs.set('archivedOnly','true');
    if(cursor)qs.set('cursor',cursor);
    const data=await arenaApi('/api/history/unified?'+qs.toString(),{timeout:9000});
    for(const e of (data.entries||[]))items.push(e);
    if(!data.pagination||!data.pagination.hasMore||!data.pagination.cursor)break;
    cursor=data.pagination.cursor;
  }
  return items;
}
async function refreshSidebar(forceArchived=false){
  if(sideBusy){sideDirty=true;return;}
  sideBusy=true;pushSidebar();
  try{
    let me=null;
    try{me=(await arenaApi('/api/me',{timeout:8000})).user||null;}
    catch(error){
      const msg=String(error.message||error);
      if(/^未登录/.test(msg)){
        sideCache.me=null;sideCache.active=[];sideCache.archived=[];sideCache.avatar='';sideCache.avatarFor='';sideCache.at=0;sideCache.error='';sideFresh.clear();
        sideBusy=false;pushSidebar();
        if(sideDirty){sideDirty=false;scheduleSidebarRefresh(300);}
        return;
      }
      throw error;
    }
    if(!me||!me.email){
      sideCache.me=null;sideCache.active=[];sideCache.archived=[];sideCache.avatar='';sideCache.avatarFor='';sideCache.at=0;sideCache.error='';sideFresh.clear();
      sideBusy=false;pushSidebar();
      if(sideDirty){sideDirty=false;scheduleSidebarRefresh(300);}
      return;
    }
    if(me.email){
      const email=String(me.email).trim().toLowerCase();
      let changed=false;
      if(settings.pendingPartition&&arena.webContents.session===session.fromPartition(settings.pendingPartition)&&settings.arenaEmail!==email){
        settings.arenaEmail=email;settings.partitions[email]=settings.pendingPartition;delete settings.pendingPartition;changed=true;
      }else if(!settings.arenaEmail){
        settings.arenaEmail=email;changed=true;
      }
      if(!settings.arenaAccounts.includes(email)){settings.arenaAccounts.push(email);changed=true;}
      if(settings.partitions[email]===undefined){settings.partitions[email]=arena.webContents.session===session.defaultSession?'':'persist:arena-'+crypto.createHash('sha256').update(email).digest('hex').slice(0,20);changed=true;}
      if(changed)saveSettings();
      if(backendSyncedEmail!==email){
        backendSyncedEmail=email;
        // 后端（指纹识别/鹈鹕等用 Playwright 的那套）有自己独立的 credentials.json，
        // 跟壳自己的 session cookie 登录不是一回事；不同步的话后端永远"没有可用账号"。
        bridgeRequest('/api/desktop/sync',{email}).catch(error=>{backendSyncedEmail='';trace('backend credential sync failed: '+String(error.message||error));});
      }
    }
    sideCache.me=me;
    const known=new Set((sideCache.active||[]).map(row=>row.id));
    sideCache.active=await fetchHistory(false);
    if(forceArchived||!sideCache.archived||Date.now()-sideCache.at>300000){sideCache.archived=await fetchHistory(true);sideCache.at=Date.now();}
    sideCache.error='';
    const hit=currentSessionId();
    if(hit&&!known.has(hit)&&!sideFresh.has(hit)){sideFresh.add(hit);scheduleSidebarRefresh(9000);}
    const avatarUrl=sideCache.me?(sideCache.me.avatarUrl?String(sideCache.me.avatarUrl):'https://arena.ai/images/avatars/fabric.png'):'';
    if(avatarUrl&&sideCache.avatarFor!==avatarUrl){sideCache.avatar=await loadAvatar(avatarUrl);sideCache.avatarFor=avatarUrl;}
    else if(!avatarUrl){sideCache.avatar='';sideCache.avatarFor='';}
  }catch(error){sideCache.error=String(error.message||error);}
  finally{sideBusy=false;}
  pushSidebar();
  if(sideDirty){sideDirty=false;scheduleSidebarRefresh(300);}
}
async function openOfficialSettings(){
  await runInArena(`(()=>{try{history.replaceState(history.state,'','?settings=general');window.dispatchEvent(new PopStateEvent('popstate',{state:history.state}));return 'ok';}catch(e){return 'error';}})()`,3000).catch(()=>{});
  currentView='arena';modal=false;layout();publish();
}
async function officialClick(kind){trace('officialClick 无直达链接：'+kind);}
// ---- 主题：写死两套配色（浅/深），跟系统深浅色信号切换；绝不往 arena 页面注入脚本读主题 ----
const LIGHT_PALETTE={mode:'light',page:'#fcfaf8',side:'#f4f1ec',text:'#2e2b29',text2:'#67625b',muted:'#8b867e',line:'#eeedec'};
const DARK_PALETTE={mode:'dark',page:'#252523',side:'#2c2b28',text:'#f4f0eb',text2:'#c7c2bc',muted:'#67625b',line:'#413d39'};
function currentPalette(){
  if(settings.shellThemeMode==='light')return LIGHT_PALETTE;
  if(settings.shellThemeMode==='dark')return DARK_PALETTE;
  return nativeTheme.shouldUseDarkColors?DARK_PALETTE:LIGHT_PALETTE;
}
function applyShellTheme(p){
  if(!p||!win||win.isDestroyed())return;
  try{nativeTheme.themeSource=p.mode==='dark'?'dark':'light';}catch{}
  try{win.setBackgroundColor(p.side);}catch{}
  try{win.webContents.executeJavaScript('document.documentElement.style.background=document.body.style.background='+JSON.stringify(p.side)).catch(()=>{});}catch{} // 壳页底色（顶部露出那一条）跟主题走
  try{sidebar?.setBackgroundColor(p.side);}catch{}
  try{if(mcpWin&&!mcpWin.isDestroyed())mcpWin.setBackgroundColor(p.side);}catch{}
  try{if(divider&&!divider.webContents.isDestroyed())divider.setBackgroundColor(p.side);}catch{}
  try{if(windowdots&&!windowdots.webContents.isDestroyed())windowdots.setBackgroundColor('#00000000');}catch{}
  try{if(arena&&!arena.webContents.isDestroyed()){arena.setBackgroundColor(p.side);arena.webContents.send('arena-corner-color',p.side);}}catch{} // 圆角靠CSS裁切后露出的四角底色，不用原生setBorderRadius（会假死）
  const cwc=controls&&!controls.webContents.isDestroyed()?controls.webContents:null;
  const dwc=windowdots&&!windowdots.webContents.isDestroyed()?windowdots.webContents:null;
  const twc=toast&&!toast.webContents.isDestroyed()?toast.webContents:null;
  for(const sender of [sidebarSender(),cwc,dwc,twc,fabView?.webContents,(mcpWin&&!mcpWin.isDestroyed())?mcpWin.webContents:null])if(sender)sender.send('shell-theme',p);
}
// 自动跟随官网深浅色：每 2.5 秒读一次页面 class（一个布尔值，不注入脚本、不改UA、不读页面内容）。
// 与历史上搞坏登录的那套（dom-ready注入 + MutationObserver + 3秒读innerText）完全不同；若登录再出问题，删掉 startThemePolling() 的调用即可回到手动模式。
let themePollBusy=false,lastAppliedMode=null;
function startThemePolling(){
  setInterval(async()=>{
    if(themePollBusy)return;
    themePollBusy=true;
    try{
      if(!arena||arena.webContents.isDestroyed())return;
      if(!/^https:\/\/arena\.ai\//.test(arena.webContents.getURL()))return;
      const mode=await arena.webContents.executeJavaScript("(document.documentElement.classList.contains('dark')||localStorage.getItem('theme')==='dark')?'dark':'light'",false);
      if(mode==='dark'||mode==='light'){
        if(settings.shellThemeMode!==mode||lastAppliedMode!==mode){lastAppliedMode=mode;settings.shellThemeMode=mode;saveSettings();applyShellTheme(currentPalette());}
      }
    }catch{}
    finally{themePollBusy=false;}
  },2500);
}
function openArenaLinksExternally(v){v.webContents.setWindowOpenHandler(({url})=>{if(!/^https:\/\//i.test(url))return {action:'deny'};let host='';try{host=new URL(url).hostname.toLowerCase();}catch{}const inApp=host==='arena.ai'||host.endsWith('.arena.ai')||host==='accounts.google.com';if(inApp)return {action:'allow',overrideBrowserWindowOptions:{parent:win,width:1000,height:760,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,session:v.webContents.session}}};shell.openExternal(url).catch(()=>{});return {action:'deny'};});}
function attachArena(v){
  secureView(v);
  openArenaLinksExternally(v);
  v.webContents.on('dom-ready',()=>v.webContents.send('arena-corner-color',currentPalette().side));
  v.webContents.on('did-finish-load',()=>{scheduleSidebarRefresh(900);});
}
nativeTheme.on('updated',()=>applyShellTheme(currentPalette()));
let bridgeDetectCache={at:0,value:null};
function detectBrowserInstall(){
  const now=Date.now();
  if(bridgeDetectCache.value&&now-bridgeDetectCache.at<10000)return bridgeDetectCache.value;
  const value={chrome:detectArenaBridge('chrome'),edge:detectArenaBridge('edge')};
  bridgeDetectCache={at:now,value};
  return value;
}
function detectArenaBridge(browser){
  const base=process.env.LOCALAPPDATA;
  if(!base)return 'unknown';
  const userData=path.join(base,...(browser==='edge'?['Microsoft','Edge']:['Google','Chrome']),'User Data');
  const expected=path.join(__dirname,'mcp-runtime','extension').toLowerCase();
  let profiles;
  try{
    profiles=fs.readdirSync(userData,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&/^(Default|Profile \d+)$/.test(entry.name));
  }catch{return 'unknown';}
  let inspected=false, unreadable=false;
  for(const profile of profiles){
    for(const filename of ['Preferences','Secure Preferences']){
      try{
        const prefs=JSON.parse(fs.readFileSync(path.join(userData,profile.name,filename),'utf8'));
        inspected=true;
        if(Object.values(prefs.extensions?.settings||{}).some(entry=>
          typeof entry.path==='string'&&path.normalize(entry.path).toLowerCase()===expected
        ))return 'installed';
      }catch(error){
        if(error.code!=='ENOENT')unreadable=true;
      }
    }
  }
  return inspected&&!unreadable?'not-detected':'unknown';
}
function openMcpWindow(){
  sidebarSender()?.send('sidebar-dismiss-menu');
  if(mcpWin&&!mcpWin.isDestroyed()){if(mcpWin.isMinimized())mcpWin.restore();mcpWin.show();mcpWin.focus();return {ok:true,already:true};}
  const b=win&&!win.isDestroyed()?win.getBounds():{x:0,y:0,width:1560,height:1000};
  const wa=screen.getDisplayMatching(b).workArea;
  const width=Math.min(940,wa.width),height=Math.min(640,wa.height);
  const x=Math.round(Math.max(wa.x,Math.min(wa.x+wa.width-width,b.x+(b.width-width)/2)));
  const y=Math.round(Math.max(wa.y,Math.min(wa.y+wa.height-height,b.y+(b.height-height)/2)));
  mcpWin=new BrowserWindow({width,height,minWidth:Math.min(640,width),minHeight:Math.min(460,height),
    x,y,
    parent:(win&&!win.isDestroyed())?win:undefined,modal:false,alwaysOnTop:false,skipTaskbar:true,
    show:false,frame:false,resizable:true,maximizable:true,minimizable:false,title:'本地 MCP',icon:path.join(__dirname,'app-mark.png'),backgroundColor:currentPalette().side,autoHideMenuBar:true,
    webPreferences:{preload:path.join(__dirname,'sidebar-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
  mcpWin.setMenuBarVisibility(false);
  mcpWin.once('ready-to-show',()=>{mcpWin?.show();mcpWin?.focus();});
  mcpWin.webContents.on('did-finish-load',()=>{mcpWin.webContents.setZoomFactor(1);applyShellTheme(currentPalette());});
  mcpWin.webContents.on('before-input-event',(e,input)=>{if(input.type==='keyDown'&&input.key==='Escape')mcpWin?.close();});
  let mcpHiddenByMain=false;
  const onMainMin=()=>{ if(mcpWin&&!mcpWin.isDestroyed()&&mcpWin.isVisible()){mcpHiddenByMain=true;mcpWin.hide();} };
  const onMainRestore=()=>{
    if(mcpHiddenByMain&&mcpWin&&!mcpWin.isDestroyed()){mcpHiddenByMain=false;mcpWin.show();} };
  if(win&&!win.isDestroyed()){win.on('minimize',onMainMin);win.on('restore',onMainRestore);}
  mcpWin.on('closed',()=>{ if(win&&!win.isDestroyed()){win.removeListener('minimize',onMainMin);win.removeListener('restore',onMainRestore);} mcpWin=null; });
  mcpWin.loadFile(path.join(__dirname,'sidebar.html'),{query:{mcp:'1',theme:currentPalette().mode}});
  return {ok:true};
}
function openAgentWorkspace(){
 if(agentWin&&!agentWin.isDestroyed()){if(agentWin.isMinimized())agentWin.restore();agentWin.show();agentWin.focus();return {ok:true};}
 const wa=screen.getPrimaryDisplay().workArea;
 agentWin=new BrowserWindow({width:Math.min(1260,wa.width-40),height:Math.min(850,wa.height-40),minWidth:760,minHeight:520,frame:false,autoHideMenuBar:true,title:'Agent 工作区 · Arena Worker',icon:path.join(__dirname,'arena-icon.ico'),backgroundColor:currentPalette().page,webPreferences:{preload:path.join(__dirname,'agent-workspace-preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
 agentWin.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 agentWin.webContents.on('will-navigate',event=>event.preventDefault());
 agentWin.on('closed',()=>{agentWin=null;});
 agentWin.loadFile(path.join(__dirname,'workspace.html'),{query:{theme:currentPalette().mode}});return {ok:true};
}
ipcMain.handle('agent-workspace',async(event,action,data={})=>{
 const frame=event.senderFrame;if(!frame||frame!==event.sender.mainFrame)throw Error('仅允许工作区主窗口调用');
 const localFile=event.sender===agentWin?.webContents&&frame.url.split(/[?#]/)[0]===require('node:url').pathToFileURL(path.join(__dirname,'workspace.html')).href;
 const localPanel=event.sender===panel?.webContents&&/^http:\/\/127\.0\.0\.1:20147\/(?:workspace(?:\.html)?)?(?:[?#].*)?$/.test(event.sender.getURL());
 if(!localFile&&!localPanel)throw Error('无效的工作区来源');
 switch(action){
  case 'state':return {...agentWorkspace.state(),audit:mcpManager.audit.slice(-50).reverse(),connection:{ready:mcpManager.status().ready},updates:appUpdater.state()};
  case 'project-pick':{const r=await dialog.showOpenDialog(agentWin||win,{properties:['openDirectory'],title:'选择 Agent 项目文件夹'});return r.canceled?{cancelled:true}:agentWorkspace.add(r.filePaths[0]);}
  case 'project-select':{if(agentWorkspace.projects.some(p=>p.tasks.some(t=>['running','paused','sending'].includes(t.state))))throw Error('请先完成或停止当前任务，再切换项目');agentWorkspace.project(data.id);agentWorkspace.selected=data.id;return agentWorkspace.state();}
  case 'resume-mcp':agentWorkspace.suspend('');return {ok:true};
  case 'files':return agentWorkspace.list(data.path||'');
  case 'file-read':return agentWorkspace.read(data.path);
  case 'file-save':return agentWorkspace.save(data.path,data.text,data.hash);
  case 'task-create':return agentWorkspace.createTask(data.prompt);
  case 'task-send':{
   const task=agentWorkspace.task(data.id),project=agentWorkspace.project();
   if(task.state!=='draft')throw Error('任务已经发送过，请新建任务以免重复执行');
   const consent=await dialog.showMessageBox(agentWin||win,{type:'question',buttons:['发送任务','取消'],defaultId:1,cancelId:1,message:'将任务与项目路径发送到当前 Arena 会话？',detail:'仅发送任务描述和项目路径，不附加令牌，也不会新开电脑权限。如需工具，请单独审核当前会话的 MCP 授权。'});if(consent.response!==0)return {cancelled:true};
   agentWorkspace.transition(task.id,'sending');
   try{await arenaSend('【当前项目】'+project.root+'\n【任务】'+task.prompt+'\n请先检查项目，只操作当前项目内的文件。每步核对工具结果，完成后总结修改与测试。');agentWorkspace.transition(task.id,'running');return {ok:true};}
   catch(e){agentWorkspace.transition(task.id,'failed');throw e;}
  }
  case 'task-state':{
   const r=agentWorkspace.transition(data.id,data.state);
   if(['paused','stopped'].includes(data.state))await mcpManager.controlSession.release('workspace-'+data.state,true);
   return r;
  }
  case 'changes':return agentWorkspace.changes(data.id);
  case 'restore':{if(agentWorkspace.projects.some(p=>p.tasks.some(t=>['running','sending','paused'].includes(t.state))))throw Error('请先停止任务再恢复检查点');const r=await dialog.showMessageBox(agentWin||win,{type:'warning',buttons:['恢复文件','取消'],defaultId:1,cancelId:1,message:'恢复到任务开始前的文本文件？',detail:'将恢复已修改或删除的文件，并移除任务后新建的文本文件。检查点不包含二进制、单文件大于 1 MB 的内容或忽略目录。'});if(r.response!==0)return {cancelled:true};return agentWorkspace.restore(data.id,data.expected);}
  case 'command':{if(typeof data.command!=='string'||!data.command.trim()||data.command.length>20000)throw Error('请输入命令');const r=await dialog.showMessageBox(agentWin||win,{type:'warning',buttons:['运行命令','取消'],defaultId:1,cancelId:1,message:'在项目目录中运行 PowerShell 命令？',detail:data.command+'\n\n命令以当前用户权限运行，工作目录不能限制命令访问其他位置。'});if(r.response!==0)return {cancelled:true};return agentWorkspace.command(data.command);}
  case 'job':return agentWorkspace.job(data.id,!!data.cancel);
  case 'update-check':return appUpdater.check();
  case 'update-download':return appUpdater.download();
  case 'update-preferences':return appUpdater.preferences(data);
  case 'update-install':{const r=await dialog.showMessageBox(agentWin||win,{type:'question',buttons:['退出并更新','取消'],defaultId:1,cancelId:1,message:'保存工作并重启安装更新？',detail:'将结束当前任务和命令，退出工作台后更新程序文件。账号、代理配置和项目数据保留。启动检查失败时自动恢复旧文件。'});if(r.response!==0)return {cancelled:true};await appUpdater.launch();app.quit();return {started:true};}
  case 'window':if(agentWin){if(data.action==='close')agentWin.close();else if(data.action==='minimize')agentWin.minimize();else if(data.action==='maximize')agentWin.isMaximized()?agentWin.unmaximize():agentWin.maximize();}return {ok:true};
  case 'mcp-open':return openMcpWindow();
  default:throw Error('不支持的工作区操作');
 }
});

ipcMain.handle('sidebar',async(event,action,data={})=>{
  const fromSidebar=!!(sidebar&&event.sender===sidebar.webContents);
  const fromMcpWin=!!(mcpWin&&!mcpWin.isDestroyed()&&event.sender===mcpWin.webContents);
  if(!fromSidebar&&!(fromMcpWin&&String(action).startsWith('mcp-')))throw Error('无效的控制来源');
  const live=!!(arena&&!arena.webContents.isDestroyed());
  switch(action){
    case 'agent-workspace':return openAgentWorkspace();
    case 'state':return sidebarState();
    case 'refresh':scheduleSidebarRefresh(0);return {ok:true};
    case 'toggle-collapse':settings.sidebarCollapsed=!settings.sidebarCollapsed;saveSettings();layout();publish();return {ok:true};
    case 'new':{if(!live)throw Error('官网页面尚未就绪');currentView='arena';modal=false;layout();await arenaGo('https://arena.ai/agent');scheduleSidebarRefresh(1200);publish();return {ok:true};}
    case 'open':{
      const id=String(data.id||'');if(!id)throw Error('缺少会话 id');
      if(!live)throw Error('官网页面尚未就绪');
      currentView='arena';modal=false;layout();
      const prefix=data.type==='chat'?'https://arena.ai/c/':'https://arena.ai/agent/';
      await arenaGo(prefix+id);
      publish();return {ok:true};
    }
    case 'nav':return {ok:true};
    case 'rename':{
      const id=String(data.id||''),title=String(data.title||'').trim();
      if(!id||!title)throw Error('缺少参数');
      const type=String(data.type||'chat');
      await arenaApi('/api/history/'+type+'/'+id,{method:'PATCH',body:{title},timeout:8000});
      sideCache.active=(sideCache.active||[]).map(x=>x.id===id?{...x,title}:x);
      if(sideCache.archived)sideCache.archived=sideCache.archived.map(x=>x.id===id?{...x,title}:x);
      pushSidebar();return {ok:true};
    }
    case 'archive':case 'unarchive':{
      const id=String(data.id||'');if(!id)throw Error('缺少会话 id');
      await arenaApi('/api/chat/'+id+'/'+(action==='archive'?'archive':'unarchive'),{method:'POST',timeout:8000});
      scheduleSidebarRefresh(100);return {ok:true};
    }
    case 'identify-model':{
      const id=String(data.id||'');if(!id)throw Error('缺少会话 id');
      const failMascot=msg=>mascotFlash({running:false,untilTarget:false,total:1,done:1,ok:0,failed:1,lastError:msg,rounds:[{index:1,ok:false,error:msg}]},8000);
      mascotFlash({running:true,untilTarget:false,total:1,done:0,ok:0,failed:0,current:{index:1,phase:'第1/1轮：正在识别当前对话（发送数字指纹题，比对参考库）'},rounds:[{index:1,ok:false,error:null}]},0);
      let result;
      try{result=await bridgeRequest('/api/pool/fingerprint-reprobe',{sessionId:id,dryRun:false},90000);}
      catch(error){const msg=String(error.message||error);failMascot(msg);throw error;}
      const outcome=result&&result.outcome;
      if(!outcome){const msg=(result&&result.failure)||'识别失败';failMascot(msg);throw Error(msg);}
      if(outcome.status==='attributed'){
        const title='[指纹推测] '+outcome.model;
        await arenaApi('/api/history/'+(data.type||'chat')+'/'+id,{method:'PATCH',body:{title},timeout:8000});
        sideCache.active=(sideCache.active||[]).map(x=>x.id===id?{...x,title}:x);
        if(sideCache.archived)sideCache.archived=sideCache.archived.map(x=>x.id===id?{...x,title}:x);
        pushSidebar();
        mascotFlash({running:false,untilTarget:false,total:1,done:1,ok:1,failed:0,matchedTargets:[outcome.model],targetHit:true,rounds:[{index:1,ok:true,model:outcome.model,confidence:outcome.confidence}]},8000);
        return {ok:true,model:outcome.model,confidence:outcome.confidence};
      }
      if(outcome.status==='unresolved'){const msg='置信度不够，没法确定（最接近：'+(outcome.nearMiss||'未知')+'）';failMascot(msg);throw Error(msg);}
      const msg=outcome.reason||'识别失败';failMascot(msg);throw Error(msg);
    }
    case 'harvest-status':case 'harvest-start':case 'harvest-stop':return harvestAction(action,data);
    case 'pelican-rescore':{
      const id=String(data.id||'');if(!id)throw Error('缺少会话 id');
      sendToast({kind:'busy',text:'正在重新评分…'});
      try{const r=await pelicanRescoreSession(id);sendToast({kind:r.renameError?'fail':'ok',text:r.renameError?('评分完成，但改名失败：'+r.renameError).slice(0,120):('已重新评分：'+r.title)});scheduleSidebarRefresh(200);return r;}
      catch(error){sendToast({kind:'fail',text:String(error.message||error).slice(0,120)});throw error;}
    }
    case 'pelican-view-photos':{
      const id=String(data.id||'');if(!id)throw Error('缺少会话 id');
      try{const r=await openPelicanPhotos(id);return r;}
      catch(error){sendToast({kind:'fail',text:String(error.message||error).slice(0,120)});throw error;}
    }
    case 'send-coldstart':{
      const id=String(data.id||''),type=String(data.type||'agentic');
      if(!id)throw Error('缺少会话 id');
      sendToast({kind:'busy',text:'正在准备本地 MCP 隧道并发送冷启动包…'});
      try{
        const r=await sendColdstartToSession(id,type);
        sendToast({kind:'ok',text:'冷启动包已发送（'+r.chars+' 字）',holdMs:5000});
        return r;
      }catch(error){sendToast({kind:'fail',text:String(error.message||error).slice(0,160),holdMs:6000});throw error;}
    }
    case 'relay-list':return await listRelayAgents();
    case 'relay-copy':{
      const r=await buildRelayPack(String(data.agent||''),String(data.id||''));
      clipboard.writeText(r.pack);
      return {ok:true,chars:r.chars,title:r.title,messages:r.messages};
    }
    case 'relay-send':{
      sendToast({kind:'busy',text:'正在生成接力包并发送到当前对话…'});
      try{
        const r=await buildRelayPack(String(data.agent||''),String(data.id||''));
        await arenaSend(r.pack);
        sendToast({kind:'ok',text:'接力包已发送到当前对话（'+r.chars+' 字）',holdMs:5000});
        return {ok:true,chars:r.chars,title:r.title,messages:r.messages};
      }catch(error){sendToast({kind:'fail',text:String(error.message||error).slice(0,160),holdMs:6000});throw error;}
    }
    case 'mcp-open-window':return openMcpWindow();
    case 'mcp-maximize-window':
      if(fromMcpWin){
        if(mcpWin.isMaximized())mcpWin.unmaximize();
        else mcpWin.maximize();
      }
      return {ok:true};
    case 'mcp-close-window':{if(mcpWin&&!mcpWin.isDestroyed())mcpWin.close();return {ok:true};}
    case 'mcp-status':{
      const status=mcpManager.status();
      status.browserInstall={...detectBrowserInstall()};
      const extBrowser=status.browser&&status.browser.extBrowser;
      if(status.browser&&status.browser.extReady&&(extBrowser==='chrome'||extBrowser==='edge'))status.browserInstall[extBrowser]='installed';
      return status;
    }
    case 'mcp-start':{try{await mcpManager.startAll();}catch(e){sendToast({kind:'fail',text:String(e.message||e).slice(0,140)});throw e;}return mcpManager.status();}
    case 'mcp-stop':await mcpManager.stopAll();return mcpManager.status();
    case 'mcp-restart':await mcpManager.stopAll();await mcpManager.startAll();return mcpManager.status();
    case 'mcp-tunnel-mode':{try{await mcpManager.setTunnelMode(data&&data.mode);}catch(e){sendToast({kind:'fail',text:String(e.message||e).slice(0,140)});throw e;}return mcpManager.status();}
    case 'mcp-server-save':{const r=mcpManager.saveServerConfig(data||{});return {ok:true,...r,status:mcpManager.status()};}
    case 'mcp-open-url':{const urls={'ts-download':'https://tailscale.com/download/windows','ts-admin':'https://login.tailscale.com/admin/machines'};const u=urls[data&&data.kind];if(!u)throw Error('unknown url kind');await shell.openExternal(u);return {ok:true,msg:'已在浏览器打开'};}
    case 'mcp-settings-get':return {ok:true,settings:{...mcpManager.settings}};
    case 'mcp-coldstart-copy':{
      await mcpManager.ensureReady();
      const pack=mcpManager.buildColdstart();
      clipboard.writeText(pack);
      return {ok:true,chars:pack.length};
    }
    case 'mcp-settings-save':{
      // 单 token：保存即重新计时并作用于旧包，不重启网关/隧道（地址不变，续期不用重发）
      const s=mcpManager.saveSettings(data||{});
      return {ok:true,settings:s};
    }
    case 'mcp-coldstart-template-get':return {ok:true,...mcpManager.getColdstartTemplate()};
    case 'mcp-coldstart-template-save':return {ok:true,...mcpManager.saveColdstartTemplate(data&&data.template)};
    case 'mcp-coldstart-template-reset':return {ok:true,...mcpManager.resetColdstartTemplate()};
    case 'mcp-revoke':{const n=mcpManager.revokeTokens();return {ok:true,revoked:n};}
    case 'mcp-ext-action':{
      // 安装按钮只打开本地扩展文件夹；扩展页由用户按教程在浏览器地址栏手动打开。
      const extDir=path.join(__dirname,'mcp-runtime','extension');
      if(!fs.existsSync(path.join(extDir,'manifest.json')))throw Error('找不到 Arena MCP Bridge 扩展文件夹');
      const error=await shell.openPath(extDir);
      if(error)throw Error(error);
      return {ok:true,msg:'已打开扩展文件夹：按教程在浏览器打开扩展页后，加载这个 extension 文件夹。'};
    }
    case 'mcp-pick-dir':{const r=await dialog.showOpenDialog((mcpWin&&!mcpWin.isDestroyed())?mcpWin:win,{title:'选择允许访问的文件夹',properties:['openDirectory']});return {ok:true,dir:(r.canceled||!r.filePaths.length)?'':r.filePaths[0]};}
    case 'fingerprint-status':return await bridgeRequest('/api/fingerprint/status');
    case 'signout':{
      if(!live)throw Error('官网页面尚未就绪');
      await runInArena(`(()=>{try{const keep=localStorage.getItem('theme');localStorage.clear();sessionStorage.clear();if(keep)localStorage.setItem('theme',keep);return 'ok';}catch(e){return 'error';}})()`,3000).catch(()=>{});
      await new Promise((resolve)=>{
        const onNav=()=>{arena.webContents.removeListener('did-navigate',onNav);resolve();};
        arena.webContents.once('did-navigate',onNav);
        arena.webContents.executeJavaScript("location.href='/nextjs-api/sign-out'").catch(()=>onNav());
        setTimeout(onNav,8000);
      });
      let stillIn=false;
      try{const me=await arenaApi('/api/me',{timeout:6000});stillIn=!!(me&&me.user&&me.user.email);}catch{stillIn=false;}
      if(stillIn)throw Error('退出没有生效，请重试');
      sideCache.me=null;sideCache.active=[];sideCache.archived=[];sideCache.avatar='';sideCache.avatarFor='';sideCache.at=0;sideCache.error='';sideFresh.clear();
      await arenaGo('https://arena.ai/agent');
      pushSidebar();
      return {ok:true};
    }
    case 'switch-account':{
      const email=String(data.email||'').trim().toLowerCase();if(!email)throw Error('缺少邮箱');
      const partition=settings.partitions[email]??('persist:arena-'+crypto.createHash('sha256').update(email).digest('hex').slice(0,20));
      const ses=session.fromPartition(partition);try{await applyProxy(ses,email);}catch{}disposeView(arena);
      arena=new WebContentsView({webPreferences:{session:ses,preload:path.join(__dirname,'arena-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
      attachArena(arena);
      win.contentView.addChildView(arena);
      settings.arenaEmail=email;settings.partitions[email]=partition;if(!settings.arenaAccounts.includes(email))settings.arenaAccounts.push(email);saveSettings();
      currentView='arena';modal=false;layout();await arena.webContents.loadURL('https://arena.ai/agent');
      sideCache.me=null;sideCache.active=[];sideCache.archived=[];sideCache.avatar='';sideCache.avatarFor='';sideCache.at=0;sideFresh.clear();
      publish();scheduleSidebarRefresh(900);return {ok:true};
    }
    case 'add-account':{
      const fresh='persist:arena-new-'+crypto.randomBytes(6).toString('hex');
      const ses=session.fromPartition(fresh);try{await applyProxy(ses,'');}catch{}disposeView(arena);
      arena=new WebContentsView({webPreferences:{session:ses,preload:path.join(__dirname,'arena-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
      attachArena(arena);
      win.contentView.addChildView(arena);
      settings.arenaEmail='';settings.pendingPartition=fresh;saveSettings();
      currentView='arena';modal=false;layout();await arena.webContents.loadURL('https://arena.ai/agent');
      sideCache.me=null;sideCache.active=[];sideCache.archived=[];sideCache.avatar='';sideCache.avatarFor='';sideCache.at=0;sideFresh.clear();
      publish();scheduleSidebarRefresh(1500);return {ok:true};
    }
    case 'sync-theme':{
      if(!live)throw Error('官网页面尚未就绪');
      let mode='light';
      try{
        const r=await runInArena("(()=>{try{return (document.documentElement.classList.contains('dark')||localStorage.getItem('theme')==='dark')?'dark':'light';}catch(e){return 'light';}})()",3000);
        mode=r==='dark'?'dark':'light';
      }catch{}
      settings.shellThemeMode=mode;saveSettings();
      applyShellTheme(currentPalette());
      return {ok:true,mode};
    }
    case 'proxy-status':return proxyStatus();
    case 'proxy-toggle-auto':proxyData.autoFailover=proxyData.autoFailover===false?true:false;saveProxyVault();publish();return proxyStatus();
    case 'proxy-toggle-enabled':{proxyError='';const wasEnabled=proxyData.enabled;proxyData.enabled=!proxyData.enabled;saveProxyVault();try{if(arena&&!arena.webContents.isDestroyed())await applyProxy(arena.webContents.session);if(mail&&!mail.webContents.isDestroyed())await applyProxy(mail.webContents.session,activeMail);}catch(e){proxyData.enabled=wasEnabled;saveProxyVault();try{if(arena&&!arena.webContents.isDestroyed())await applyProxy(arena.webContents.session);}catch{}publish();throw e;}if(!proxyData.enabled)await proxyRuntime.close();publish();return proxyStatus();}
    case 'proxy-import-text':
    case 'proxy-import-clipboard':{const raw=action==='proxy-import-text'?(data&&data.text):await clipboard.readText();const text=String(raw==null?'':raw).trim();if(!text)throw Error(action==='proxy-import-text'?'先粘贴订阅链接或节点文本':'剪贴板是空的，先复制订阅链接或节点');let incoming;if(/^https:\/\/\S+$/.test(text)){incoming=parseNodes(await fetchSubscription(text));}else incoming=parseNodes(text);if(!incoming.length)throw Error('没解析到节点，检查订阅链接或节点文本');let added=0;for(const n of incoming){const ex=proxyData.nodes.find(a=>a.id===n.id);if(ex){delete ex.check;}else{proxyData.nodes.push(n);added++;}}saveProxyVault();publish();return {...proxyStatus(),imported:incoming.length,added};}
    case 'proxy-check-now':{const email=settings.arenaEmail||'';const cur=proxyData.nodes.find(n=>n.id===proxyData.bindings[email]);if(!cur)throw Error('还没有当前节点，先导入并启用');const ok=await checkNodeHealth(cur);saveProxyVault();if(ok===false&&proxyData.autoFailover!==false&&proxyData.nodes.length>1)await proxyFailover(email,cur.id);publish();return {...proxyStatus(),ok};}
    case 'proxy-clear':{proxyData.enabled=false;proxyData.nodes=[];proxyData.bindings={};saveProxyVault();if(arena&&!arena.webContents.isDestroyed())await applyProxy(arena.webContents.session);await proxyRuntime.close();publish();return proxyStatus();}
    case 'settings':await openOfficialSettings();return {ok:true};
    case 'official':await officialClick((data&&data.kind)||'');return {ok:true};
    case 'pelican-ref':return openPelicanRef();
    default:throw Error('未知操作: '+action);
  }
});
let fabState={open:false,running:false};
ipcMain.on('fab-toggle',event=>{
  if(event.sender===fabView?.webContents && toast)toast.webContents.send('fab-toggle');
});
ipcMain.handle('toast-action',async(event,action,data={})=>{
  if(!toast||toast.webContents.isDestroyed()||event.sender!==toast.webContents)throw new Error('无效的控制来源');
  if(action==='layout'){
    if(fabState.open!==!!data.open || fabState.running!==!!data.running){
      fabState={open:!!data.open,running:!!data.running};
      fabView?.webContents.send('fab-state',fabState);
    }
    const visible=!!data.visible;
    const w=Math.max(40,Math.min(440,Math.round(Number(data.w)||260)));
    const h=Math.max(40,Math.min(800,Math.round(Number(data.h)||70)));
    if(visible!==toastWantVisible||w!==toastW||h!==toastH){toastWantVisible=visible;toastW=w;toastH=h;
      if(win && win.isVisible() && !win.isMinimized()){
        if(visible)positionToast(...win.getContentSize());
        toast.setVisible(!modal && toastWantVisible);
      }
    }
    return {ok:true};
  }
  if(action==='fingerprint-status')return await bridgeRequest('/api/fingerprint/status');
  if(action==='update-bank')return await bridgeRequest('/api/fingerprint/update-bank',{});
  if(action==='pelican-status')return pelicanStatusSnapshot();
  if(action==='pelican-start')return pelicanStart(data||{});
  if(action==='pelican-stop')return pelicanStop();
  if(action==='score-config-get'){
    const fileCfg=pelicanScoreConfigFileRead();
    const eff=pelicanScoreConfig();
    return {ok:true,baseUrl:eff.baseUrl,model:eff.model,protocol:eff.protocol,apiKey:String(fileCfg.apiKey||''),hasApiKey:!!eff.apiKey};
  }
  if(action==='score-config-save'){
    const baseUrl=String(data.baseUrl||'http://127.0.0.1:8787/v1').trim()||'http://127.0.0.1:8787/v1';
    const model=String(data.model||'gemini-3.8-flash-high').trim()||'gemini-3.8-flash-high';
    const protocol=data.protocol==='anthropic'?'anthropic':'openai';
    const apiKey=String(data.apiKey||'');
    try{pelicanScoreConfigFileWrite({baseUrl,model,protocol,apiKey});}
    catch(error){throw Error('保存失败：'+String(error.message||error));}
    return {ok:true,saved:true};
  }
  if(['harvest-status','harvest-start','stop-harvest','harvest-stop'].includes(action))return harvestAction(action,data);
  return {ok:true};
});
ipcMain.handle('window-control',async(_event,act)=>{
  if(act==='close')win?.close();
  else if(act==='minimize')win?.minimize();
  else if(act==='maximize'){if(win?.isMaximized())win.unmaximize();else win?.maximize();}
  else if(act==='sidebar'){settings.sidebarCollapsed=!settings.sidebarCollapsed;saveSettings();layout();publish();scheduleSidebarRefresh(50);}
  else if((act==='back'||act==='forward'||act==='reload')&&arena&&!arena.webContents.isDestroyed()){
    const wc=arena.webContents;
    if(act==='reload')wc.reload();
    else if(act==='back'&&wc.navigationHistory.canGoBack())wc.navigationHistory.goBack();
    else if(act==='forward'&&wc.navigationHistory.canGoForward())wc.navigationHistory.goForward();
  }
  return {ok:true};
});
let sidebarDragWidth=null;
ipcMain.handle('workbench',async(event,action,data={})=>{
 if(!win||(event.sender!==win.webContents&&event.sender!==panel?.webContents&&event.sender!==divider?.webContents&&event.sender!==agentWin?.webContents))throw new Error('无效的控制来源');
 try{
 switch(action){
 case 'state':return state();
 case 'health':{try{const r=await fetch('http://127.0.0.1:20140/health');const h=await r.json();return {ready:!!h.ready};}catch{return {ready:false};}}
 case 'view':currentView=data.view==='mail'?'mail':'arena';if(currentView==='mail'&&!mail&&activeMail)await openMail(activeMail);layout();publish();return state();
 case 'collapse':settings.collapsed=!settings.collapsed;saveSettings();layout();publish();return state();
 case 'panel':modal=false;settings.collapsed=false;saveSettings();layout();publish();if(!['archive','harvest','workspace'].includes(data.page))throw new Error('无效页面');if(data.page==='workspace'){await panel.webContents.loadURL('http://127.0.0.1:'+WORKSPACE_PORT+'/').catch(error=>trace('panel workspace load failed: '+error.message));await panel.webContents.executeJavaScript('window.scrollTo(0,0)').catch(()=>{});return {ok:true};}await panel.webContents.loadURL('http://127.0.0.1:20140/').catch(()=>{});await panel.webContents.executeJavaScript(`switchPage(${JSON.stringify(data.page)})`);panel.webContents.executeJavaScript('window.scrollTo(0,0)').catch(()=>{});return {ok:true};
 case 'panel-resize':{
   const delta=Number(data.delta);
   if(event.sender!==divider?.webContents)return resizePanel(Number.isFinite(delta)?delta:0);
   if(sidebarDragWidth===null||!Number.isFinite(delta))return {ok:true};
   const width=Math.max(200,Math.min(480,Math.round(sidebarDragWidth+delta)));
   if(width!==sidebarWidth()){settings.sidebarWidth=width;layout();}
   return {ok:true};
 }
 case 'panel-drag-begin':{
   if(event.sender===divider?.webContents && sidebarWidth()>0)sidebarDragWidth=sidebarWidth();
   return {ok:true};
 }
 case 'panel-drag-end':{
   if(event.sender===divider?.webContents && sidebarDragWidth!==null){
     if(sidebarWidth()!==sidebarDragWidth)saveSettings();
     sidebarDragWidth=null;
   }
   return {ok:true};
 }
 case 'panel-reset':{
   if(event.sender===divider?.webContents)return resizePanel(SIDEBAR_W-sidebarWidth());
   return {ok:true};
 }
 case 'panel-workspace':{await panel.webContents.loadURL('http://127.0.0.1:'+WORKSPACE_PORT+'/').catch(error=>trace('panel-workspace load failed: '+error.message));return {ok:true};}
 case 'modal':modal=!!data.open;layout();return {ok:true};
 case 'navigate':{const target=currentView==='mail'?mail:arena;if(!target)return {ok:true};if(data.command==='reload')target.webContents.reload();else if(data.command==='back'&&target.webContents.navigationHistory.canGoBack())target.webContents.navigationHistory.goBack();return {ok:true};}
 case 'open-session':{const url=String(data.url||'');if(!/^https:\/\/arena\.ai\/agent\/[a-f0-9-]{36}(\?.*)?$/i.test(url))throw Error('无效的会话地址');const email=String(data.email||'').trim().toLowerCase();if(email&&settings.arenaEmail&&email!==String(settings.arenaEmail).toLowerCase())throw Error('该会话属于 '+email+'，请先在「账号 / 同步」切换到该账号再打开');if(!arena)throw Error('官网页面尚未就绪');currentView='arena';modal=false;layout();trace('open-session: '+url);
  let loadError=null;
  for(let attempt=1;attempt<=2;attempt+=1){
    loadError=null;
    try{await arena.webContents.loadURL(url);break;}
    catch(e){loadError=e;trace('open-session load attempt '+attempt+' failed: '+e.message);if(attempt<2)await new Promise(w=>setTimeout(w,900));}
  }
  if(loadError)throw Error('打开失败：'+loadError.message+'（右侧页面可能还在加载，请重试一次）');
  publish();return state();}
 case 'proxy-save':{await bridgeRequest('/api/desktop/idle', {});const proxy=String(data.proxy||'').trim();if(proxy){const url=new URL(proxy);if(!['http:','https:','socks5:','socks4:'].includes(url.protocol)||url.username||url.password)throw new Error('请输入HTTP/SOCKS代理地址；此版本请使用本地无认证代理');}settings.proxy=proxy;saveSettings();await applyProxy(arena.webContents.session);if(mail)await applyProxy(mail.webContents.session,activeMail);publish();return {ok:true};}
 case 'proxy-test':{const response=await arena.webContents.session.fetch('https://arena.ai/',{signal:AbortSignal.timeout(15000)});return {ok:response.ok,status:response.status};}
 case 'sync':{const email=String(data.email||'').trim().toLowerCase();if(settings.arenaEmail&&email!==settings.arenaEmail.toLowerCase())throw Error('请先切换到该邮箱的独立登录环境，再同步');const result=await bridgeRequest('/api/desktop/sync',{email});settings.arenaEmail=email;settings.needsSync=false;if(!settings.arenaAccounts.includes(email))settings.arenaAccounts.push(email);if(settings.partitions[email]===undefined)settings.partitions[email]=arena.webContents.session===session.defaultSession?'':'persist:arena-'+crypto.createHash('sha256').update(email).digest('hex').slice(0,20);saveSettings();if(panel) try{const r=panel.webContents.reload();if(r&&r.catch)r.catch(()=>{});}catch{};publish();return result;}
 case 'account-switch':{const email=String(data.email||'').trim().toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw Error('请输入Arena账号邮箱');await bridgeRequest('/api/desktop/transition',{email});settings.needsSync=true;saveSettings();const partition=settings.partitions[email]??('persist:arena-'+crypto.createHash('sha256').update(email).digest('hex').slice(0,20));const ses=session.fromPartition(partition);await applyProxy(ses,email);disposeView(arena);arena=new WebContentsView({webPreferences:{session:ses,preload:path.join(__dirname,'arena-preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});attachArena(arena);win.contentView.addChildView(arena);settings.arenaEmail=email;for(const key of [...proxyRuntime.jobs.keys()])if(key!==email&&key!==activeMail)await proxyRuntime.stop(key);settings.partitions[email]=partition;if(!settings.arenaAccounts.includes(email))settings.arenaAccounts.push(email);saveSettings();currentView='arena';modal=false;layout();await arena.webContents.loadURL('https://arena.ai/agent');if(panel) try{const r=panel.webContents.reload();if(r&&r.catch)r.catch(()=>{});}catch{};publish();return state();}
 case 'proxy-import-file':{const r=await dialog.showOpenDialog(win,{properties:['openFile'],filters:[{name:'节点配置',extensions:['yaml','yml','json','txt']}]});if(r.canceled)return {imported:0};const file=r.filePaths[0];if(fs.statSync(file).size>4194304)throw Error('配置超过4MB');const rows=parseNodes(fs.readFileSync(file,'utf8'));for(const n of rows)if(!proxyData.nodes.some(a=>a.id===n.id))proxyData.nodes.push(n);saveProxyVault();publish();return {imported:rows.length};}
 case 'proxy-import':{const incoming=parseNodes(data.text);for(const n of incoming)if(!proxyData.nodes.some(a=>a.id===n.id))proxyData.nodes.push(n);saveProxyVault();publish();return {imported:incoming.length};}
 case 'proxy-subscribe':{const u=new URL(String(data.url||''));if(u.protocol!=='https:')throw Error('订阅仅支持HTTPS');const incoming=parseNodes(await fetchSubscription(u.href));for(const n of incoming)if(!proxyData.nodes.some(a=>a.id===n.id))proxyData.nodes.push(n);saveProxyVault();publish();return {imported:incoming.length};}
 case 'proxy-bind':{const email=String(data.email||settings.arenaEmail).trim().toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw Error('绑定账号邮箱无效');if(data.id&&!proxyData.nodes.some(n=>n.id===data.id))throw Error('节点不存在');if(data.id)proxyData.bindings[email]=data.id;else delete proxyData.bindings[email];saveProxyVault();publish();return {ok:true};}
 case 'proxy-enable':proxyError='';await bridgeRequest('/api/desktop/idle', {});proxyData.enabled=!!data.enabled;saveProxyVault();await applyProxy(arena.webContents.session);if(mail)await applyProxy(mail.webContents.session,activeMail);if(!proxyData.enabled)await proxyRuntime.close();publish();return state();
 case 'proxy-check':{const n=proxyData.nodes.find(n=>n.id===data.id);if(!n)throw Error('节点不存在');const key='check-'+n.id;const started=Date.now();try{const port=await proxyRuntime.start(key,n.node);const ses=session.fromPartition('proxy-check-'+n.id);await ses.setProxy({mode:'fixed_servers',proxyRules:'http://127.0.0.1:'+port});
    // 多候选源检测：ipify→icanhazip→google 兜底。单点失败不代表节点坏（实测 ipify 在部分节点上超时但 google 通过）。
    const tryUrl=async(u)=>{try{const r=await ses.fetch(u,{signal:AbortSignal.timeout(10000)});if(!r.ok)return null;try{return await r.text()}catch{return 'ok'}}catch{return null}};
    let ip='';
    for(const u of ['https://api.ipify.org','https://icanhazip.com','https://api-ipv4.ip.sb/ip','https://www.google.com/']){
      const t=await tryUrl(u);
      if(t){ip=(t.trim().slice(0,40).match(/[\d\.]+/)||['ok'])[0];break}
    }
    if(!ip)throw Error('出口检测失败');
    n.check={ok:true,ms:Date.now()-started,ip,at:Date.now()};}catch{n.check={ok:false,at:Date.now()};}finally{await proxyRuntime.stop(key);}saveProxyVault();publish();return {ok:!!n.check.ok};}
 case 'proxy-clear-nodes':{trace('proxy-clear-nodes CALLED');try{await bridgeRequest('/api/desktop/idle', {});proxyData.enabled=false;proxyData.nodes=[];proxyData.bindings={};saveProxyVault();await applyProxy(arena.webContents.session,settings.arenaEmail);if(mail)await applyProxy(mail.webContents.session,activeMail);await proxyRuntime.close();publish();trace('proxy-clear-nodes DONE');return {ok:true,cleared:true};}catch(e){trace('proxy-clear-nodes ERROR: '+e.message);throw e;}}
 case 'home-open':{const error=await shell.openPath(HOME);if(error)throw Error(error);return {ok:true};}
 case 'session-export':{
  if(!arena||arena.webContents.isDestroyed())throw Error('右侧 Arena 网页未加载');
  const pageUrl=arena.webContents.getURL()||'';
  if(!/arena\.ai\/agent\//i.test(pageUrl))throw Error('请先在右侧打开要导出的对话页面');
  // 走 Arena 自己的一手接口。页面里的 self.__next_f（flight）现在不含 messages，
  // 旧版从这里解析必然得到「没找到对话记录」，所以改成直接读 /api/chat/<id>。
  const r=await arena.webContents.executeJavaScript(`(async()=>{
    const seg=location.pathname.split('/').filter(Boolean);const sid=seg[0]==='agent'?seg[1]:'';
    if(!sid)return {ok:false,detail:'当前地址里没有会话 id，请点进一个具体对话'};
    let res;
    try{res=await fetch('/api/chat/'+sid,{credentials:'include'});}
    catch(e){return {ok:false,detail:'请求 /api/chat 失败：'+String(e&&e.message||e)};}
    if(!res.ok)return {ok:false,detail:'接口返回 HTTP '+res.status};
    let d;
    try{d=await res.json();}catch(e){return {ok:false,detail:'接口返回的不是 JSON'};}
    const raw=Array.isArray(d.messages)?d.messages:[];
    if(!raw.length)return {ok:false,detail:'接口里没有 messages（该会话可能已归档或为空）'};
    const textOf=m=>(m.parts||[]).filter(p=>p&&p.type==='text'&&typeof p.text==='string'&&p.text).map(p=>p.text).join('\\n\\n');
    const messages=raw.map(m=>({role:String(m.role||'?').toLowerCase(),text:textOf(m)})).filter(x=>x.text);
    if(!messages.length)return {ok:false,detail:'消息里没有可导出的文本（只有工具调用或推理内容）'};
    let thinking=0,tools=0;
    for(const m of raw){for(const p of (m.parts||[])){if(p.type==='reasoning')thinking+=1;else if(String(p.type).startsWith('tool-'))tools+=1;}}
    const firstUser=messages.find(x=>x.role==='user');
    const title=String((firstUser&&firstUser.text)||'arena 对话').split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(13)).join(' ').split(String.fromCharCode(9)).join(' ').trim().slice(0,60);
    return {ok:true,title,messages,url:location.href,count:messages.length,total:raw.length,thinking,tools,
            complete:!(d.pagination&&d.pagination.hasMore)};
  })()`,true);
  if(!r||!r.ok)throw Error('导出失败：'+((r&&r.detail)||'未知原因'));
  const dir=path.join(HOME,'会话导出');fs.mkdirSync(dir,{recursive:true});
  const slug=String(r.title||'对话').replace(/[\\/:*?"<>|]+/g,'_').slice(0,60);
  const stamp=new Date().toISOString().replace(/[:T]/g,'-').slice(0,19);
  const file=path.join(dir,slug+'-'+stamp+'.json');
  fs.writeFileSync(file,JSON.stringify({app:'arena-workbench',version:2,exportedAt:new Date().toISOString(),
    url:r.url,session:r.url.split('/').pop(),title:r.title,count:r.count,total:r.total,
    omitted:{reasoningParts:r.thinking,toolParts:r.tools},complete:r.complete,
    messages:r.messages},null,1),'utf8');
  return {ok:true,file,count:r.count,total:r.total,title:r.title,chars:fs.statSync(file).size,
          omittedThinking:r.thinking,omittedTools:r.tools,complete:r.complete};}
 case 'session-import':{
  if(!arena||arena.webContents.isDestroyed())throw Error('右侧 Arena 网页未加载');
  const pick=await dialog.showOpenDialog(win,{title:'选择导出的会话记录',properties:['openFile'],filters:[{name:'会话导出',extensions:['json']},{name:'全部文件',extensions:['*']}],defaultPath:path.join(HOME,'会话导出')});
  if(!pick.filePaths||!pick.filePaths.length)return {ok:false,cancelled:true};
  let data;try{data=JSON.parse(fs.readFileSync(pick.filePaths[0],'utf8'));}catch(_e){throw Error('文件不是有效的导出 JSON');}
  let msgs=(Array.isArray(data.messages)?data.messages:[]).map(m=>({role:String((m&&m.role)||'?'),
    text:String((m&&m.text)||(()=>{try{return JSON.stringify(m&&m.attachments)||'';}catch(_e){return '';}})()||'')}))
    .filter(m=>m.text);
  if(!msgs.length)throw Error('导出文件里没有对话内容');
  currentView='arena';layout();
  await arena.webContents.loadURL('https://arena.ai/agent').catch(()=>{});
  await new Promise(w=>setTimeout(w,3500));
  const header='# 会话记录导入（接续旧对话）\n原对话标题: '+String(data.title||'').slice(0,80)+'\n导出时间: '+String(data.exportedAt||'').slice(0,19)+'\n说明: 下面是上一段对话的完整记录，请把它当作你的既有上下文来接续工作。\n';
  // 单条太长会撑爆输入框；总量太多会连发几十轮。两个上限都要有，并且明确告诉用户。
  const CHUNK=15000, MAX_TOTAL=200000;
  let dropped=0, used=0; const kept=[];
  for(const m of msgs){
    if(used+m.text.length>MAX_TOTAL){dropped+=1;continue;}
    kept.push(m); used+=m.text.length;
  }
  if(dropped)msgs.splice(0,msgs.length,...kept);
  const parts=[];
  let cur=header+'（记录较长，分多条发送）\n';
  for(const m of msgs){
    const piece='\n['+(m.role==='user'?'用户':'助手')+']\n'+String(m.text||'');
    if(cur.length+piece.length>CHUNK&&cur.length>header.length+10){parts.push(cur);cur='（接上条）\n';}
    cur+=piece;
  }
  cur+='\n\n——以上是历史记录（共 '+msgs.length+' 条'
    +(dropped?('，因超长省略了末尾 '+dropped+' 条'):'')+'）。请确认你已了解上下文，之后我会继续给你任务。';
  parts.push(cur);
  const sent=[];let i=0;
  for(const p of parts){
    i+=1;
    const r=await arenaSend(p);
    sent.push({part:i,chars:p.length,how:r.how});
    if(i<parts.length)await new Promise(w=>setTimeout(w,5000));
  }
  return {ok:true,file:pick.filePaths[0],title:String(data.title||'').slice(0,80),parts:sent.length,chars:parts.reduce((n,p)=>n+p.length,0),sent};}
 case 'pelican-send':{
  const r=await arenaSend('请用 SVG 输出一只骑自行车的鹈鹕的 2D 动画。要求：创建一个 HTML，内容是 SVG 绘制的鹈鹕骑自行车 2D 动画，动画自动循环播放，不要任何解释文字或代码块标记。');
  return {ok:true,detail:r};}
 case 'pelican-ref':return openPelicanRef();
 case 'pelican-auto-start':{
  return pelicanStart(data||{});}
 case 'pelican-auto-stop':{return pelicanStop();}
 case 'pelican-auto-status':{return pelicanStatusSnapshot();}
 case 'pelican-archive-list':{const sc=pelicanArchiveScanAll();return {ok:true,exists:sc.exists,dayDir:sc.dayDir,total:sc.total,dates:sc.dates,counts:Object.fromEntries(Object.entries(sc.groups).map(([k,v])=>[k,v.filter(x=>!x.archived).length])),groups:sc.groups,skipped:sc.skipped};}
case 'pelican-archive-one':{
  const d=String((data&&data.date)||'').trim();
  const name=String((data&&data.name)||'').trim();
  const scan=pelicanArchiveScanAll();
  if(!scan.exists)throw Error('还没有鹈鹕文件夹：'+scan.dayDir);
  const item=pelicanFindItem(scan,name,d||null);
  if(!item)throw Error('找不到这个对话文件夹：'+name);
  if(item.archived)return {ok:true,already:true,name,tier:item.tier,date:item.date,to:item.date+'\\'+item.tier+'\\'+item.normalized};
  if(item.unscored){
    // 未评分的没有档位可进：照抄指纹归档的做法——指纹是把未识别会话挪进 Arena「已归档」，
    // 鹈鹕这边是把文件夹挪进同天文件夹下的 未评分 子文件夹，归档后不再出现在未评分列表里。
    const dayDir=path.join(scan.dayDir,item.date);
    const destDir=path.join(dayDir,'未评分');
    const dest=path.join(destDir,name);
    if(fs.existsSync(dest))return {ok:true,already:true,name,tier:'未评分',date:item.date,to:item.date+'\\未评分\\'+name};
    fs.mkdirSync(destDir,{recursive:true});
    fs.renameSync(path.join(dayDir,name),dest);
    return {ok:true,moved:true,name,tier:'未评分',date:item.date,score:null,mode:'still',to:item.date+'\\未评分\\'+name};
  }
  const dayDir=path.join(scan.dayDir,item.date);
  const destDir=path.join(dayDir,item.tier);
  const dest=path.join(destDir,item.normalized);
  if(fs.existsSync(dest))return {ok:true,already:true,name,tier:item.tier,date:item.date,to:item.date+'\\'+item.tier+'\\'+item.normalized};
  fs.mkdirSync(destDir,{recursive:true});
  fs.renameSync(path.join(dayDir,name),dest);
  return {ok:true,moved:true,name,tier:item.tier,date:item.date,score:item.score,mode:item.mode,to:item.date+'\\'+item.tier+'\\'+item.normalized};
}
case 'pelican-score-one':{
  // 未评分项补评分：只用首帧图走静帧评分（动画分封 0，满分 80），复用跑轮次时同一套 pelicanScore。
  // 有分后文件夹按静帧规则改名 R1-N_分数静，刷新列表后自动进对应档位，就能按档位归档了。
  const d=String((data&&data.date)||'').trim();
  const name=String((data&&data.name)||'').trim();
  const scan=pelicanArchiveScanAll();
  if(!scan.exists)throw Error('还没有鹈鹕文件夹：'+scan.dayDir);
  const item=pelicanFindItem(scan,name,d||null);
  if(!item)throw Error('找不到这个对话文件夹：'+name);
  if(!item.unscored)throw Error('这个对话已经有分数了，不用再评');
  const dayDir=path.join(scan.dayDir,item.date);
  const firstFile=path.join(dayDir,name,'首帧.png');
  if(!fs.existsSync(firstFile))throw Error('没有首帧图，评不了分');
  const scoreTag=await pelicanScore(firstFile,null,null,name);
  if(!scoreTag||scoreTag==='待评分')return {ok:false,error:'评委没出分（待评分）'+(pelicanScoreLastError?('：'+pelicanScoreLastError):'，稍后再试')};
  const score=Math.round(Number(scoreTag));
  if(!Number.isFinite(score))return {ok:false,error:'评委没出分（待评分）'+(pelicanScoreLastError?('：'+pelicanScoreLastError):'，稍后再试')};
  const m=/^R1-(\d+)/.exec(name);
  if(!m)throw Error('文件夹名不是 R1-序号，评不了分：'+name);
  const newName='R1-'+m[1]+'_'+score+'静';
  const dest=path.join(dayDir,newName);
  if(fs.existsSync(dest))return {ok:true,already:true,name:newName,oldName:name,tier:pelicanTier(score,'still'),date:item.date,score,to:item.date+'\\'+newName};
  fs.renameSync(path.join(dayDir,name),dest);
  return {ok:true,scored:true,name:newName,oldName:name,tier:pelicanTier(score,'still'),date:item.date,score,mode:'still',to:item.date+'\\'+newName};
}
case 'pelican-open-session':{
  // 鹈鹕“打开”：照抄指纹的 open-session，在右侧 Arena 视图直接跳到这个会话页。
  // 会话链接存在文件夹里的 会话链接.txt（收图时写）；老数据没有就退回开本地文件夹，不报错。
  const d=String((data&&data.date)||'').trim();
  const name=String((data&&data.name)||'').trim();
  const scan=pelicanArchiveScanAll();
  const item=pelicanFindItem(scan,name,d||null);
  if(!item)throw Error('找不到这个对话文件夹：'+name);
  const dayDir=path.join(scan.dayDir,item.date);
  const full=item.archived?path.join(dayDir,item.tier,item.normalized):path.join(dayDir,item.name);
  const url=item.sessionUrl||pelicanReadSessionUrl(full);
  if(!url){
    const error=await shell.openPath(full);if(error)throw Error(error);
    return {ok:true,fallback:'folder'};
  }
  if(!arena)throw Error('官网页面尚未就绪');
  currentView='arena';modal=false;layout();trace('pelican-open-session: '+url);
  let loadError=null;
  for(let attempt=1;attempt<=2;attempt+=1){
    loadError=null;
    try{await arena.webContents.loadURL(url);break;}
    catch(e){loadError=e;trace('pelican-open-session load attempt '+attempt+' failed: '+e.message);if(attempt<2)await new Promise(w=>setTimeout(w,900));}
  }
  if(loadError)throw Error('打开失败：'+loadError.message+'（右侧页面可能还在加载，请重试一次）');
  publish();return {ok:true,url};
}
case 'pelican-archive-unscored':{
  const scan=pelicanArchiveScanAll();
  if(!scan.exists)throw Error('还没有鹈鹕文件夹：'+scan.dayDir);
  const moved=[],already=[];
  for(const s of scan.skipped){
    const dayDir=path.join(scan.dayDir,s.date);
    const destDir=path.join(dayDir,'未评分');
    const src=path.join(dayDir,s.name); const dest=path.join(destDir,s.name);
    if(fs.existsSync(dest)){already.push({name:s.name,date:s.date,to:s.date+'\\未评分\\'+s.name});continue;}
    fs.mkdirSync(destDir,{recursive:true}); fs.renameSync(src,dest); moved.push({name:s.name,date:s.date,to:s.date+'\\未评分\\'+s.name});
  }
  return {ok:true,moved,already};
}
 case 'mail-import':{const {parseMailboxImport}=await import('./mail.mjs');const result=parseMailboxImport(data.text);for(const a of result.accounts){const existing=mailboxes.find(x=>x.email===a.email);if(existing)Object.assign(existing,a);else mailboxes.push(a);}saveVault();publish();return {imported:result.accounts.length,errors:result.errors};}
 case 'mail-open':await openMail(data.email);return {ok:true};
 case 'mail-copy':{const a=mailboxes.find(x=>x.email===data.email);if(!a)throw new Error('邮箱不存在');clipboard.writeText(data.field==='password'?a.password:a.email);return {ok:true};}
 case 'mail-remove':mailboxes=mailboxes.filter(a=>a.email!==data.email);saveVault();publish();return {ok:true};
 case 'mail-inbox':{const a=mailboxes.find(x=>x.email===data.email);if(!a)throw new Error('邮箱不存在');const {readOutlookInbox}=await import('./mail.mjs');
   const mailSession=session.fromPartition('persist:mail-'+crypto.createHash('sha256').update(a.email).digest('hex').slice(0,20));await applyProxy(mailSession,a.email);const result=await readOutlookInbox(a,(url,options)=>mailSession.fetch(url,{...options,signal:AbortSignal.timeout(30000)}));a.refreshToken=result.refreshToken;saveVault();return {messages:result.messages};}
 default:throw new Error('不支持的操作');
 }
 }catch(error){return {error:String(error.message||error)};}
});
async function arenaSend(text){
  if(!arena||arena.webContents.isDestroyed())throw Error('右侧 Arena 网页未加载');
  const url=arena.webContents.getURL()||'';
  if(!/arena\.ai/i.test(url))throw Error('右侧当前不是 Arena 页面，请先在右侧点进目标会话');
  const r=await arena.webContents.executeJavaScript(`(async()=>{
    const t=${JSON.stringify(text)};
    const probes=['textarea[placeholder]','textarea','[contenteditable="true"]','div[role="textbox"]'];
    let input=null;
    for(const sel of probes){
      const els=[...document.querySelectorAll(sel)].filter(e=>e.offsetParent!==null);
      if(els.length){input=els[els.length-1];break;}
    }
    if(!input)return {ok:false,stage:'input',detail:'页面上没找到聊天输入框，请先点进一个会话'};
    input.focus();
    if(input.tagName==='TEXTAREA'||input.tagName==='INPUT'){
      const proto=input.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
      const set=Object.getOwnPropertyDescriptor(proto,'value').set;
      set.call(input,'');
      set.call(input,t);
      input.dispatchEvent(new Event('input',{bubbles:true}));
    }else{
      document.execCommand('selectAll',false,null);
      document.execCommand('insertText',false,t);
    }
    await new Promise(r=>setTimeout(r,400));
    const btns=[...document.querySelectorAll('button,[role="button"]')].filter(b=>{
      if(b.disabled)return false;
      const s=((b.getAttribute('aria-label')||'')+' '+(b.title||'')+' '+(b.getAttribute('data-testid')||'')+' '+(b.textContent||'')).toLowerCase();
      return /send|发送|submit|提交/.test(s);
    });
    if(btns.length){btns[btns.length-1].click();return {ok:true,how:'button',found:btns.length};}
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,bubbles:true}));
    input.dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',code:'Enter',keyCode:13,bubbles:true}));
    return {ok:true,how:'enter'};
  })()`,true);
  if(!r||!r.ok)throw Error('注入失败：'+((r&&r.detail)||'未知原因'));
  return r;
}
// ---- 新 MCP 栈：冷启动包发送 / 鹈鹕照片查看 ----
async function sendColdstartToSession(id,type){
  if(!arena||arena.webContents.isDestroyed())throw Error('右侧 Arena 网页未加载');
  const st=await mcpManager.ensureReady();
  if(!st.ready||!mcpManager.publicUrl)throw Error('本地 MCP / 隧道尚未就绪'+(st.lastError?('：'+st.lastError):''));
  const pack=mcpManager.buildColdstart();
  if(id){
    const prefix=type==='chat'?'https://arena.ai/c/':'https://arena.ai/agent/';
    await arenaGo(prefix+id);
    await new Promise(r=>setTimeout(r,1200));
  }
  let ready=false;
  for(let k=0;k<40;k++){
    if(k%2===0)await pelicanDismissReview().catch(()=>{});
    try{ready=await arena.webContents.executeJavaScript(`(()=>{const ed=[...document.querySelectorAll('[contenteditable="true"]')].find(e=>e.offsetParent!==null);const anyBtn=document.querySelector('button[aria-label="Send message"],button[aria-label="发送消息"],button[aria-label="Add files and connections"],button[aria-label="Mode"]');return !!(ed&&anyBtn&&Object.keys(anyBtn).some(k=>k.startsWith('__reactProps$')));})()`,true);}catch{}
    if(ready)break;
    await new Promise(r=>setTimeout(r,500));
  }
  if(!ready)throw Error('Arena 输入框尚未就绪，请先进入一个会话/新对话');
  const before=arena.webContents.getURL();
  const sendOnce=()=>arena.webContents.executeJavaScript(`(async()=>{
    const ed=[...document.querySelectorAll('[contenteditable="true"]')].find(e=>e.offsetParent!==null);
    if(!ed)return {ok:false,detail:'没有输入框'};
    ed.focus();
    const t=${JSON.stringify(pack)};
    const cur=(ed.innerText||ed.textContent||'').trim();
    if(cur.length<t.length*0.5){document.execCommand('selectAll',false,null);document.execCommand('insertText',false,t);ed.dispatchEvent(new Event('input',{bubbles:true}));}
    let btn=null;
    for(let i=0;i<24;i++){
      btn=[...document.querySelectorAll('button,[role="button"]')].find(b=>!b.disabled&&/^(Send message|发送消息)$/i.test(((b.getAttribute('aria-label')||'')+' '+(b.innerText||'')).trim()));
      if(btn)break;
      await new Promise(r=>setTimeout(r,250));
    }
    if(!btn)return {ok:false,detail:'找不到发送按钮'};
    btn.click();return {ok:true};
  })()`,true).catch(e=>({ok:false,detail:String(e.message||e)}));
  let r=await sendOnce();
  if(!r||!r.ok)throw Error('发送失败：'+((r&&r.detail)||'未知'));
  for(let k=0;k<12;k++){
    await new Promise(r=>setTimeout(r,1500));
    const s=await arena.webContents.executeJavaScript(`(()=>{const ed=[...document.querySelectorAll('[contenteditable="true"]')].find(e=>e.offsetParent!==null);const empty=!ed||!(ed.innerText||'').trim();const stop=[...document.querySelectorAll('button')].some(b=>/关闭生成|Stop generating|停止生成/i.test(((b.getAttribute('aria-label')||'')+' '+(b.innerText||'')).trim()));const sec=/Security Verification|quick security check/i.test(document.body.innerText||'');return {empty,stop,sec,url:location.href};})()`,true).catch(()=>({empty:false,stop:false,sec:false,url:before}));
    if(s.sec)throw Error('Arena 弹出安全验证，请先在右侧窗口完成验证后再点发送冷启动包');
    if(s.stop||s.empty||s.url!==before)return {ok:true,chars:pack.length,publicUrl:mcpManager.publicUrl,url:s.url};
    if(k===2||k===5){try{await arena.webContents.executeJavaScript(`(()=>{const b=[...document.querySelectorAll('button,[role="button"]')].find(x=>!x.disabled&&/^(Send message|发送消息)$/i.test(((x.getAttribute('aria-label')||'')+' '+(x.innerText||'')).trim()));if(b){b.click();return true;}return false;})()`,true);}catch{}}
  }
  throw Error('已点击发送但未确认生效（可能页面卡住/需要人工验证）');
}
let pelicanRefWin=null;
async function openPelicanRef(){
  const cands=[path.join(EXAM_DIR,'参考','index.html'),path.join(ROOT,'assets','pelican-ref','index.html')];
  const f=cands.find((x)=>fs.existsSync(x));
  if(!f)throw Error('未找到鹈鹕参考页');
  if(pelicanRefWin&&!pelicanRefWin.isDestroyed()){pelicanRefWin.show();pelicanRefWin.focus();return {ok:true,reused:true};}
  const b=win&&!win.isDestroyed()?win.getBounds():{x:0,y:0,width:1560,height:1000};
  const wa=screen.getDisplayMatching(b).workArea;
  const width=Math.min(940,wa.width),height=Math.min(640,wa.height);
  const x=Math.round(Math.max(wa.x,Math.min(wa.x+wa.width-width,b.x+(b.width-width)/2)));
  const y=Math.round(Math.max(wa.y,Math.min(wa.y+wa.height-height,b.y+(b.height-height)/2)));
  const w=new BrowserWindow({width,height,minWidth:Math.min(640,width),minHeight:Math.min(460,height),x,y,parent:(win&&!win.isDestroyed())?win:undefined,modal:false,alwaysOnTop:false,skipTaskbar:true,resizable:true,maximizable:true,minimizable:true,frame:false,autoHideMenuBar:true,title:'鹈鹕参考 · 各模型对照图',icon:path.join(__dirname,'app-mark.png'),backgroundColor:nativeTheme.shouldUseDarkColors?'#171717':'#f4f1ec',webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  pelicanRefWin=w;w.on('closed',()=>{if(pelicanRefWin===w)pelicanRefWin=null;});
  w.webContents.on('before-input-event',(_e,input)=>{if(input.type==='keyDown'&&input.key==='Escape'&&!w.isDestroyed())w.close();});
  w.webContents.on('console-message',(_e,_l,msg)=>{if(w.isDestroyed())return;if(msg==='__pelican_ref_close__')w.close();else if(msg==='__pelican_ref_minimize__')w.minimize();else if(msg==='__pelican_ref_maximize__'){if(w.isMaximized())w.unmaximize();else w.maximize();}});
  w.webContents.setWindowOpenHandler(({url})=>{openRefImage(url).catch(()=>{});return {action:'deny'};});
  await w.loadFile(f);
  await w.webContents.insertCSS("*{scrollbar-width:none!important}*::-webkit-scrollbar{width:0!important;height:0!important;display:none!important}html,body{scrollbar-width:none!important}body{padding-top:52px!important}header{top:52px!important;-webkit-app-region:no-drag}input,a,button{-webkit-app-region:no-drag}#pel-ref-bar{position:fixed;top:0;left:0;right:0;height:52px;z-index:999;display:flex;align-items:center;gap:14px;padding:0 12px 0 24px;box-sizing:border-box;background:#f4f1ec;color:#2e2b29;-webkit-app-region:drag;user-select:none;font-family:system-ui,'Microsoft YaHei',sans-serif}#pel-ref-bar h1{margin:0;flex:0 0 auto;font-size:16px;font-weight:650;letter-spacing:normal;line-height:1}#pel-ref-sub{font-size:12px;color:#67625b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}header h1,header p{display:none!important}header{padding-top:12px!important;padding-bottom:12px!important}header input{margin-top:0!important}@media(prefers-color-scheme:dark){#pel-ref-sub{color:#c7c2bc}}#pel-ref-dots{margin-left:auto;display:flex;align-items:center;justify-content:flex-end;gap:10px;height:100%;padding-right:1px;padding-left:8px;box-sizing:border-box;-webkit-app-region:no-drag}.pel-dot{width:14px;height:14px;border-radius:50%;border:0;padding:0;cursor:default;display:grid;place-items:center;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.18);-webkit-tap-highlight-color:transparent}.pel-dot:focus{outline:none}.pel-dot.red{background:#ff5f57}.pel-dot.yellow{background:#febc2e}.pel-dot.green{background:#28c840}.pel-dot svg{width:7px;height:7px;display:block;fill:none;stroke:rgba(30,35,30,.78);stroke-width:1.15;stroke-linecap:round;stroke-linejoin:round;opacity:0;transition:opacity .12s}#pel-ref-dots:hover .pel-dot svg,.pel-dot:focus-visible svg{opacity:1}.pel-dot:active{filter:brightness(.86)}@media(prefers-color-scheme:dark){#pel-ref-bar{background:#2c2b28;color:#f4f0eb}}").catch(()=>{});
  await w.webContents.executeJavaScript("(()=>{document.getElementById('pel-ref-x')?.remove();if(document.getElementById('pel-ref-bar'))return;const bar=document.createElement('div');bar.id='pel-ref-bar';bar.innerHTML='<h1>\\u9e48\\u9e55\\u53c2\\u8003</h1><span id=\"pel-ref-sub\">66 \u4e2a\u6a21\u578b \u00b7 103 \u5f20\u56fe \u00b7 \u70b9\u56fe\u770b\u5927\u56fe</span><div id=\"pel-ref-dots\"><button class=\"pel-dot red\" data-act=\"close\" aria-label=\"\\u5173\\u95ed\" title=\"\\u5173\\u95ed\"><svg viewBox=\"0 0 8 8\"><path d=\"M1.65 1.65 6.35 6.35M6.35 1.65 1.65 6.35\"/></svg></button><button class=\"pel-dot green\" data-act=\"maximize\" aria-label=\"\\u6700\\u5927\\u5316\" title=\"\\u6700\\u5927\\u5316\"><svg viewBox=\"0 0 8 8\"><path d=\"M1.4 3.2V1.4h1.8M4.8 6.6h1.8V4.8M1.5 1.5l1.9 1.9M4.6 4.6l1.9 1.9\"/></svg></button></div>';document.body.appendChild(bar);bar.querySelectorAll('.pel-dot').forEach(b=>b.addEventListener('click',()=>console.log('__pelican_ref_'+b.dataset.act+'__')));})()").catch(()=>{});
  w.show();w.focus();return {ok:true,file:f};
}
let refImageWin=null;
async function openRefImage(url){
  let file='';try{file=decodeURIComponent(new URL(url).pathname).replace(/^\//,'');}catch{}
  if(!file||!fs.existsSync(file))return;
  const raw=nativeImage.createFromPath(file);
  const size=raw.getSize();if(!size.width)return;
  const wa=screen.getPrimaryDisplay().workArea;
  const scale=Math.min(1,(wa.width*0.92)/size.width,(wa.height*0.92)/size.height,880/size.width,760/size.height);
  const width=Math.max(160,Math.round(size.width*scale));
  const height=Math.max(120,Math.round(width*size.height/size.width));
  const html='<!doctype html><html><head><meta charset="utf-8"><style>*{scrollbar-width:none!important}::-webkit-scrollbar{display:none!important;width:0;height:0}html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}img{display:block;width:100vw;height:100vh;object-fit:fill;-webkit-app-region:drag;user-select:none}#x{position:fixed;top:8px;right:8px;width:30px;height:30px;border-radius:50%;background:rgba(20,20,20,.55);color:#fff;font:16px/30px system-ui;text-align:center;text-decoration:none;-webkit-app-region:no-drag;cursor:pointer}#x:hover{background:rgba(200,40,40,.85)}</style></head><body><img draggable="false" src="'+raw.toDataURL()+'"><a id="x" href="#close" title="关闭">\u2715</a><script>var c=function(){console.log("__ref_image_close__")};document.getElementById("x").addEventListener("click",function(e){e.preventDefault();c()});document.addEventListener("keydown",function(e){if(e.key==="Escape")c()});</script></body></html>';
  if(refImageWin&&!refImageWin.isDestroyed())refImageWin.close();
  refImageWin=new BrowserWindow({width,height,x:wa.x+Math.round((wa.width-width)/2),y:wa.y+Math.round((wa.height-height)/2),frame:false,transparent:true,resizable:false,maximizable:false,minimizable:false,autoHideMenuBar:true,title:'查看图片',icon:path.join(__dirname,'app-mark.png'),backgroundColor:'#00000000',webPreferences:{sandbox:true,contextIsolation:true}});
  refImageWin.webContents.on('before-input-event',(_e,input)=>{if(input.type==='keyDown'&&input.key==='Escape'&&refImageWin&&!refImageWin.isDestroyed())refImageWin.close();});
  refImageWin.webContents.on('console-message',(_e,_l,msg)=>{if(msg==='__ref_image_close__'&&refImageWin&&!refImageWin.isDestroyed())refImageWin.close();});
  setTimeout(()=>{if(refImageWin&&!refImageWin.isDestroyed())refImageWin.on('blur',()=>{if(refImageWin&&!refImageWin.isDestroyed())refImageWin.close();});},600);
  await refImageWin.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));refImageWin.show();refImageWin.focus();
}
let pelicanPhotoWin=null;
// 裁掉图片上下同色大色块（SVG 场景上下暗带是图片内容本身，不是窗口留白）：
// 上下带同色且各占高度 >3% 才裁，避免误裁正常画面。
function pelicanCropBands(im){
  const {width:w,height:h}=im.getSize();
  if(w<10||h<10)return im;
  const bmp=im.toBitmap(); // BGRA
  const px=(x,y)=>{const i=(y*w+x)*4;return [bmp[i+2],bmp[i+1],bmp[i]];};
  const near=(a,b)=>Math.abs(a[0]-b[0])<12&&Math.abs(a[1]-b[1])<12&&Math.abs(a[2]-b[2])<12;
  const rowBand=(y,c)=>{let hit=0,n=0;for(let x=0;x<w;x+=3){n++;if(near(px(x,y),c))hit++;}return hit/n>0.98;};
  const topC=px(Math.floor(w/2),0),botC=px(Math.floor(w/2),h-1);
  if(!near(topC,botC))return im;
  let top=0;while(top<h&&rowBand(top,topC))top++;
  let bot=h-1;while(bot>=0&&rowBand(bot,botC))bot--;
  if(top<h*0.03||(h-1-bot)<h*0.03||bot<=top)return im;
  return im.crop({x:0,y:top,width:w,height:bot-top+1});
}
async function openPelicanPhotos(sessionId){
  const found=pelicanFindFolderBySession(sessionId);
  if(!found)throw Error('找不到这个会话的鹈鹕归档文件夹');
  pelicanPruneOldSessionFolders(sessionId,found.full);
  const first=path.join(found.full,'首帧.png');
  if(!fs.existsSync(first))throw Error('归档里没有 首帧.png');
  const raw=nativeImage.createFromPath(first);
  if(!raw.getSize().width)throw Error('首帧.png 读不出尺寸');
  const im=pelicanCropBands(raw);
  const size=im.getSize();
  const wa=screen.getPrimaryDisplay().workArea;
  // 固定查看尺寸：大图自动缩小，上限 880x760 且不超工作区 92%，不放大、无滚动
  const scale=Math.min(1,(wa.width*0.92)/size.width,(wa.height*0.92)/size.height,880/size.width,760/size.height);
  const width=Math.max(160,Math.round(size.width*scale));
  const height=Math.max(120,Math.round(width*size.height/size.width));
  const html='<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}img{display:block;width:100vw;height:100vh;object-fit:fill;-webkit-app-region:drag;user-select:none}#x{position:fixed;top:8px;right:8px;width:30px;height:30px;border-radius:50%;background:rgba(20,20,20,.55);color:#fff;font:16px/30px system-ui;text-align:center;text-decoration:none;-webkit-app-region:no-drag;cursor:pointer}#x:hover{background:rgba(200,40,40,.85)}</style></head><body><img draggable="false" src="'+im.toDataURL()+'"><a id="x" href="#close" title="关闭">✕</a><script>var c=function(){console.log("__pelican_close__")};document.getElementById("x").addEventListener("click",function(e){e.preventDefault();c()});document.addEventListener("keydown",function(e){if(e.key==="Escape")c()});</script></body></html>';
  if(pelicanPhotoWin&&!pelicanPhotoWin.isDestroyed())pelicanPhotoWin.close();
  pelicanPhotoWin=new BrowserWindow({width,height,x:wa.x+Math.round((wa.width-width)/2),y:wa.y+Math.round((wa.height-height)/2),frame:false,transparent:true,resizable:false,maximizable:false,minimizable:false,autoHideMenuBar:true,title:'鹈鹕照片',icon:path.join(__dirname,'app-mark.png'),backgroundColor:'#00000000',webPreferences:{sandbox:true,contextIsolation:true}});
  pelicanPhotoWin.webContents.on('before-input-event',(_e,input)=>{if(input.type==='keyDown'&&input.key==='Escape'&&pelicanPhotoWin&&!pelicanPhotoWin.isDestroyed())pelicanPhotoWin.close();});
  pelicanPhotoWin.webContents.on('did-navigate-in-page',(_e,url)=>{if(url.includes('#close')&&pelicanPhotoWin&&!pelicanPhotoWin.isDestroyed())pelicanPhotoWin.close();});
  pelicanPhotoWin.webContents.on('console-message',(_e,_l,msg)=>{if(msg==='__pelican_close__'&&pelicanPhotoWin&&!pelicanPhotoWin.isDestroyed())pelicanPhotoWin.close();});
  pelicanPhotoWin.webContents.on('will-navigate',(e,url)=>{if(url.includes('#close')){e.preventDefault();if(pelicanPhotoWin&&!pelicanPhotoWin.isDestroyed())pelicanPhotoWin.close();}});
  setTimeout(()=>{if(pelicanPhotoWin&&!pelicanPhotoWin.isDestroyed())pelicanPhotoWin.on('blur',()=>{if(pelicanPhotoWin&&!pelicanPhotoWin.isDestroyed())pelicanPhotoWin.close();});},600);
  await pelicanPhotoWin.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));pelicanPhotoWin.show();pelicanPhotoWin.focus();
  return {ok:true,name:found.name,width,height,imageWidth:size.width,imageHeight:size.height,rawWidth:raw.getSize().width,rawHeight:raw.getSize().height};
}
// ---- 鹈鹕自动测试（实验版，替代指纹三轮抽卡）----
// 流程：建轮（新建 X 个对话、各发一次鹈鹕提示词、间隔 60 秒）→ 收图（按顺序回访每个对话、等图片至多 30 秒、有图保存到 鹈鹕测试\YYYY-MM-DD\）→ 打分重命名（暂无本地视觉评委，分数位标“待评分”）→ 下一轮或停止。
// 打分结论：工作台本地没有任何能看图的多模态模型/视觉评委（已全仓检索 vision/multimodal/judge/image-score，均无）。分数只能等接外部多模态评委（例如 auto-pelican 那种把图发给多模态 LLM 打分的做法）后再补。
const PELICAN_PROMPT='请用 SVG 输出一只骑自行车的鹈鹕的 2D 动画。要求：创建一个 HTML，内容是 SVG 绘制的鹈鹕骑自行车 2D 动画，动画自动循环播放，不要任何解释文字或代码块标记。';
const pelicanAuto={running:false,stop:false,round:0,totalRounds:0,x:1,done:0,total:0,infinite:false,score:false,scoreMode:'none',intervalSec:30,results:[],lastError:null,current:null,startedAt:null};
function pelicanSleep(ms){return new Promise(w=>setTimeout(w,ms));}
async function pelicanSleepOrStop(ms){const end=Date.now()+ms;while(Date.now()<end){if(pelicanAuto.stop)return false;await pelicanSleep(Math.min(1000,end-Date.now()));}return !pelicanAuto.stop;}
function pelicanSessionIdFromUrl(url){const m=String(url||'').match(/\/agent\/([a-f0-9-]{36})/i);return m?m[1]:'';}
function pelicanArenaUrl(){return arena&&!arena.webContents.isDestroyed()?arena.webContents.getURL()||'':'';}
async function pelicanNewSession(){
  if(!arena||arena.webContents.isDestroyed())throw Error('右侧 Arena 网页未加载');
  currentView='arena';layout();
  await arena.webContents.loadURL('https://arena.ai/agent').catch(()=>{});
  let ready=false;
  for(let k=0;k<24;k++){
    await pelicanSleep(500);
    if(pelicanAuto.stop)return '';
    try{ready=await arena.webContents.executeJavaScript(`(()=>{const ed=[...document.querySelectorAll('[contenteditable="true"]')].find(e=>e.offsetParent!==null);const btn=document.querySelector('button[aria-label="Send message"],button[aria-label="发送消息"]');return !!(ed&&btn&&!btn.disabled&&Object.keys(btn).some(k=>k.startsWith('__reactProps$')));})()`,true);}catch{}
    if(ready)break;
  }
  await pelicanSleep(1200);
  try{await arena.webContents.executeJavaScript(`(()=>{const btns=[...document.querySelectorAll('button,a')].filter(b=>{const t=(b.textContent||'').trim();return /^(New chat|新对话|新会话|新建对话)$/i.test(t)&&b.offsetParent!==null;});if(btns.length){btns[0].click();return true;}return false;})()`,true);}catch{}
  await pelicanSleep(800);
  return pelicanSessionIdFromUrl(pelicanArenaUrl());
}
async function pelicanFindVisual(){
  try{
    return await arena.webContents.executeJavaScript(`(async()=>{
      const find=()=>{
        const cands=[];
        for(const im of document.querySelectorAll('img')){
          if(im.offsetParent===null)continue;
          const r=im.getBoundingClientRect();
          if(r.width<150||r.height<100)continue;
          if(/avatar|logo|icon|emoji/i.test((im.src||'')+(im.alt||'')+(im.className||'')))continue;
          cands.push({kind:'img',el:im,x:r.x,y:r.y,w:r.width,h:r.height,src:im.currentSrc||im.src});
        }
        for(const fr of document.querySelectorAll('iframe')){
          if(fr.offsetParent===null)continue;
          const r=fr.getBoundingClientRect();
          if(r.width<200||r.height<150)continue;
          cands.push({kind:'iframe',el:fr,x:r.x,y:r.y,w:r.width,h:r.height});
        }
        for(const cv of document.querySelectorAll('canvas')){
          if(cv.offsetParent===null)continue;
          const r=cv.getBoundingClientRect();
          if(r.width<200||r.height<150)continue;
          cands.push({kind:'canvas',el:cv,x:r.x,y:r.y,w:r.width,h:r.height});
        }
        if(!cands.length)return null;
        cands.sort((a,b)=>((a.y+a.h)-(b.y+b.h)));
        return cands[cands.length-1];
      };
      let v=find();
      if(!v)return null;
      v.el.scrollIntoView({block:'center'});
      await new Promise(r=>setTimeout(r,800));
      const v2=find();
      if(!v2)return null;
      return {kind:v2.kind,x:v2.x,y:v2.y,w:v2.w,h:v2.h,src:v2.src||''};
    })()`,true);
  }catch(e){return null;}
}
async function pelicanWaitVisual(timeoutMs){
  const end=Date.now()+timeoutMs;
  while(Date.now()<end){
    if(pelicanAuto.stop)return null;
    const v=await pelicanFindVisual();
    if(v){if(!await pelicanSleepOrStop(10000))return null;return await pelicanFindVisual()||v;}
    if(!await pelicanSleepOrStop(5000))return null;
  }
  return null;
}
async function pelicanCaptureVisual(v,file){
  if(v&&v.kind==='img'&&v.src&&/^https?:\/\//i.test(v.src)){
    try{
      const res=await arena.webContents.session.fetch(v.src);
      if(res.ok){
        const buf=Buffer.from(await res.arrayBuffer());
        if(buf.length>1024){fs.writeFileSync(file,buf);return {saved:file,via:'download',bytes:buf.length};}
      }
    }catch{}
  }
  // 优先用 CDP 截图（capturePage 抓不到跨域 iframe 内容，会是空白；实测 CDP 能抓到鹈鹕）
  if(v){
    try{
      const dbg=arena.webContents.debugger;
      dbg.attach();
      try{
        const res=await dbg.sendCommand('Page.captureScreenshot',{format:'png',clip:{x:Math.round(v.x),y:Math.round(v.y),width:Math.round(v.w),height:Math.round(v.h),scale:1}});
        if(res&&res.data){
          const buf=Buffer.from(res.data,'base64');
          if(buf.length>1024){fs.writeFileSync(file,buf);return {saved:file,via:'cdp-clip',bytes:buf.length};}
        }
      }finally{
        try{dbg.detach();}catch{}
      }
    }catch{}
  }
  // 回退：capturePage 区域截图
  const rect=v?{x:Math.max(0,Math.round(v.x)),y:Math.max(0,Math.round(v.y)),width:Math.round(v.w),height:Math.round(v.h)}:null;
  const shot=rect?await arena.webContents.capturePage(rect):await arena.webContents.capturePage();
  const png=shot.toPNG();
  fs.writeFileSync(file,png);
  return {saved:file,via:rect?'capture-rect':'capture-full',bytes:png.length};
}

async function pelicanRename(sessionId,title){
  if(!arena||arena.webContents.isDestroyed())throw Error('右侧 Arena 网页未加载');
  const value=String(title).slice(0,100);
  const r=await arena.webContents.executeJavaScript(`(async()=>{
    try{
      const res=await fetch('/api/history/agentic/${sessionId}',{method:'PATCH',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:${JSON.stringify(value)}})});
      return {ok:res.ok,status:res.status,text:(await res.text().catch(()=>'')).slice(0,200)};
    }catch(e){return {ok:false,status:0,text:String(e&&e.message||e)};}
  })()`,true);
  if(!r||!r.ok)throw Error('改名失败：HTTP '+((r&&r.status)||0)+' '+((r&&r.text)||''));
  return value;
}
// 评分：auto-pelican 评委法——把收到的图发给本地 8787 的 gemini-3.8-flash-high（Anthropic /v1/messages，多模态），
// 按 24 个可见要素核对、7 项 0–5 分、6 个维度加权算 0–100 总分。
// 密钥不写死在代码里：读同目录 pelican-score.json（{baseUrl,model,apiKey}），环境变量 OCTOPUS_API_KEY / OCTOPUS_BASE_URL / OCTOPUS_MODEL 可覆盖。
// 没有密钥或调用失败一律返回“待评分”，绝不编分数。三档：不评分不调评委；静帧评分只发首帧，动画按 0 封顶，满分 80；静动评分收图后在浏览器里采 6 帧拼成帧拼图，首帧 + 帧拼图一起发给评委，动画从 6 帧的变化里判断，满分 100；拼图失败时退回单静帧，动画按 0 封顶、按静帧分档。分档：静帧 <45 差、45–48 中、49–52 良、>=53 优；动图 <60 差、60–65 中、66–72 良、>72 优。档位只内部用（按分数归档时用），不写进文件夹名和对话名；名字只有分数+序号，如 R1-1_51静、R1-1_73。
const PELICAN_SCORE_FILE=path.join(__dirname,'pelican-score.json');
const PELICAN_JUDGE_CHECKLIST={
  pelican_identifiable:'a pelican is identifiable',pelican_long_bill:'pelican has a long bill',pelican_throat_pouch:'pelican has a visible throat pouch',pelican_eye:'pelican has a visible eye',pelican_wing:'pelican has a visible wing',pelican_legs_or_feet:'pelican has visible legs or feet',
  bicycle_identifiable:'a bicycle is identifiable',bicycle_two_wheels:'bicycle has exactly two wheels',bicycle_frame_connects_wheels:'bicycle frame connects the wheels',bicycle_handlebars:'bicycle has handlebars',bicycle_saddle:'bicycle has a saddle',bicycle_pedals_or_crank:'bicycle has pedals or a crank',bicycle_chain_or_chainring:'bicycle has a chain or chainring',
  pelican_mounted:'pelican is mounted on the bicycle',feet_on_pedals:'feet are on the pedals',wing_on_handlebars:'wing is on the handlebars',plausible_scale:'pelican-to-bicycle scale is plausible',subjects_fully_in_frame:'subjects are fully in frame',no_detached_parts:'no detached parts',no_major_artifacts:'no major artifacts',
  motion_visible:'motion is visible',wheels_rotate:'wheels rotate',legs_pedal:'legs pedal',parts_stay_attached_in_motion:'parts stay attached in motion'};
const PELICAN_JUDGE_SCORE_KEYS=['prompt_fidelity','pelican_quality','bicycle_quality','interaction_spatial_correctness','animation_quality','visual_coherence','aesthetic_quality'];
const PELICAN_JUDGE_WEIGHTS={prompt_fidelity:0.15,object_quality:0.20,interaction_spatial_correctness:0.20,animation_quality:0.20,visual_coherence:0.15,aesthetic_quality:0.10};
const PELICAN_JUDGE_CAPS={pelican_identifiable:{prompt_fidelity:2,pelican_quality:2},bicycle_identifiable:{prompt_fidelity:2,bicycle_quality:2},pelican_mounted:{interaction_spatial_correctness:2},subjects_fully_in_frame:{aesthetic_quality:3},no_detached_parts:{visual_coherence:3},no_major_artifacts:{visual_coherence:3},motion_visible:{animation_quality:1},parts_stay_attached_in_motion:{animation_quality:3,visual_coherence:3}};
const PELICAN_JUDGE_SYSTEM_PROMPT=`You are a strict, well-calibrated art director grading a rendered SVG illustration. Be factual and precise. Do not be generous: a score of 5 means excellent in that dimension; a score of 0 means the content is missing or unusable. Look carefully before scoring. Do not describe the image, only grade it.

You receive two images. Image 1 is a single still frame rendered from the SVG (the first frame). Image 2 is a contact sheet of 6 frames sampled across one animation cycle, in reading order (top-left to bottom-right). Judge motion from Image 2: compare the frames — do the wheels rotate, do the legs pedal, do parts stay attached while moving? If the 6 frames are identical, there is no visible motion: mark all four motion checklist items false and set animation_quality to 0.

Use the provided prompt and SVG description to judge how well the rendered frame matches the intended content.

STEP 1 — CHECKLIST (exact keys; values must be boolean true/false):
${Object.entries(PELICAN_JUDGE_CHECKLIST).map(([k, v]) => `${k}: ${v}`).join('\n')}

STEP 2 — SCORES (0–5 integers only; 0 = poor or missing, 5 = excellent):
prompt_fidelity: 0–5 (does the frame show the requested subject: a pelican riding a bicycle?)
pelican_quality: 0–5 (how good is the pelican: shape, anatomy, proportions, recognisability?)
bicycle_quality: 0–5 (how good is the bicycle: wheels, frame, handlebars, saddle, pedals?)
interaction_spatial_correctness: 0–5 (is the pelican plausibly riding the bicycle: mounted, feet on pedals, wing on handlebars, plausible scale, no detached parts?)
animation_quality: 0–5 (judged from the 6-frame contact sheet: 0 if the frames are identical, higher when wheels rotate, legs pedal and parts stay attached)
visual_coherence: 0–5 (is the image coherent: no detached parts, no major artifacts, subjects fully in frame?)
aesthetic_quality: 0–5 (overall visual appeal: composition, colour, style, readability?)

STEP 3 — HARD RULES:
- Use integers 0–5 for scores. Do not use .5 values.
- Do not be generous. Use the full scale: score 5 only when the dimension is truly excellent.
- If no pelican is visible, pelican_quality must be 0. If no bicycle is visible, bicycle_quality must be 0.
- If the pelican is not mounted on the bicycle, interaction_spatial_correctness must be at most 2.
- If a motion cue is not visible, animation_quality must be low or 0.
- Do not inflate scores because the image is a cartoon or a simple drawing.

OUTPUT FORMAT - THIS IS MANDATORY AND THE ONLY ACCEPTABLE OUTPUT:
Return a single JSON object and nothing else (no markdown fences, no commentary, no extra keys, no renamed keys, no additional fields):
{"checklist":{"pelican_identifiable":true,"pelican_long_bill":true,"pelican_throat_pouch":true,"pelican_eye":true,"pelican_wing":true,"pelican_legs_or_feet":true,"bicycle_identifiable":true,"bicycle_two_wheels":true,"bicycle_frame_connects_wheels":true,"bicycle_handlebars":true,"bicycle_saddle":true,"bicycle_pedals_or_crank":true,"bicycle_chain_or_chainring":true,"pelican_mounted":true,"feet_on_pedals":true,"wing_on_handlebars":true,"plausible_scale":true,"subjects_fully_in_frame":true,"no_detached_parts":true,"no_major_artifacts":true,"motion_visible":true,"wheels_rotate":true,"legs_pedal":true,"parts_stay_attached_in_motion":true},"notes":"...","scores":{"aesthetic_quality":0,"animation_quality":3,"bicycle_quality":0,"interaction_spatial_correctness":0,"pelican_quality":0,"prompt_fidelity":0,"visual_coherence":0}}

The "checklist" must include all 24 keys exactly as given above, with boolean values. The "scores" must include all 7 keys exactly as given above, with integer values from 0 to 5. Do not invent any other key names.`;
function pelicanScoreConfig(){
  let fileCfg={};try{fileCfg=JSON.parse(fs.readFileSync(PELICAN_SCORE_FILE,'utf8'));}catch(e){}
  const apiKey=String(process.env.OCTOPUS_API_KEY||fileCfg.apiKey||'').trim();
  return {baseUrl:String(process.env.OCTOPUS_BASE_URL||fileCfg.baseUrl||'http://127.0.0.1:8787/v1').replace(/\/+$/,''),model:String(process.env.OCTOPUS_MODEL||fileCfg.model||'gemini-3.8-flash-high'),apiKey,protocol:String(process.env.OCTOPUS_PROTOCOL||fileCfg.protocol||'openai')};
}
function pelicanJudgeOverall(checklist,scores,hasStrip){
  const caps=[];
  for(const [check,cap] of Object.entries(PELICAN_JUDGE_CAPS))if(checklist[check]===false)for(const [sk,capV] of Object.entries(cap))caps.push([sk,capV,check]);
  if(!hasStrip)caps.push(['animation_quality',0,'single still frame']);
  const capped={...scores};
  for(const [sk,capV] of caps)capped[sk]=Math.min(capped[sk],capV);
  const criteria={prompt_fidelity:capped.prompt_fidelity,object_quality:(capped.pelican_quality+capped.bicycle_quality)/2,interaction_spatial_correctness:capped.interaction_spatial_correctness,animation_quality:capped.animation_quality,visual_coherence:capped.visual_coherence,aesthetic_quality:capped.aesthetic_quality};
  return Math.round(Object.entries(PELICAN_JUDGE_WEIGHTS).reduce((acc,[k,w])=>acc+w*criteria[k]/5,0)*100*10)/10;
}
function pelicanParseJudge(text,hasStrip){
  const m=text.match(/\{[\s\S]*\}/);
  if(m){
    try{
      const obj=JSON.parse(m[0]);
      const checklist=obj.checklist||{},scores=obj.scores||{};
      for(const k of Object.keys(PELICAN_JUDGE_CHECKLIST))if(typeof checklist[k]!=='boolean')throw Error('评委 checklist 缺项：'+k);
      for(const k of PELICAN_JUDGE_SCORE_KEYS)if(!Number.isInteger(scores[k])||scores[k]<0||scores[k]>5)throw Error('评委 scores 缺项或越界：'+k);
      return pelicanJudgeOverall(checklist,scores,hasStrip);
    }catch(e){/* 掉到下面的容错抠键 */}
  }
  // 容错：评委不按整 JSON 回时，分别抠 24 个 checklist 键和 7 个 scores 键；缺任何一个仍拒收，不编分
  const checklist={},scores={};
  for(const k of Object.keys(PELICAN_JUDGE_CHECKLIST)){
    const mm=text.match(new RegExp('"'+k+'"\\s*:\\s*(true|false)'));
    if(!mm)throw Error('评委 checklist 缺项：'+k);
    checklist[k]=mm[1]==='true';
  }
  for(const k of PELICAN_JUDGE_SCORE_KEYS){
    const mm=text.match(new RegExp('"'+k+'"\\s*:\\s*(\\d+(?:\\.\\d+)?)'));
    if(!mm)throw Error('评委 scores 缺项或越界：'+k);
    const v=Number(mm[1]);
    if(!Number.isInteger(v)||v<0||v>5)throw Error('评委 scores 缺项或越界：'+k);
    scores[k]=v;
  }
  return pelicanJudgeOverall(checklist,scores,hasStrip);
}
// 分档（用户 2026-11-09 定）：静帧满分 80：<45 差、45–48 中、49–52 良、>=53 优；
// 动图满分 100：<60 差、60–65 中、66–72 良、>72 优。score 为“待评分”等非数字时返回 ''。
function pelicanTier(score,scoreMode){
  const n=Number(score);
  if(!Number.isFinite(n))return '';
  if(scoreMode==='still')return n<45?'差':n<=48?'中':n<=52?'良':'优';
  return n<60?'差':n<=65?'中':n<=72?'良':'优';
}
function pelicanTierLabel(tier){
  return tier==='优'?'优等模型':tier==='良'?'良等模型':tier==='中'?'中等模型':tier==='差'?'差等模型':'待评模型';
}
function pelicanTitle(tier,scoreText,effectiveMode){
  const num=Number(scoreText);
  if(scoreText&&scoreText!=='待评分'&&Number.isFinite(num))return '[鹈鹕测试] '+pelicanTierLabel(tier)+'-'+scoreText+(effectiveMode==='still'?'静':'');
  return '[鹈鹕测试] 待评模型-待评分';
}
function pelicanFolderStamp(ms=Date.now()){
  const d=new Date(ms);const p=n=>String(n).padStart(2,'0');
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+'-'+p(d.getMinutes())+'-'+p(d.getSeconds());
}
function pelicanParseFolderName(name){
  const m=/^(.*?)-(\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2})$/.exec(name);
  const body=m?m[1]:name,stamp=m?m[2]:'';
  const nm=/^\[鹈鹕测试\]\s*(优等模型|良等模型|中等模型|差等模型|待评模型)-(.+)$/.exec(body);
  if(nm){
    const tier={'优等模型':'优','良等模型':'良','中等模型':'中','差等模型':'差'}[nm[1]]||'';
    const mode=/静$/.test(nm[2])?'still':'motion';
    const scoreText=nm[2].replace(/静$/,'');
    const score=scoreText==='待评分'?null:Number(scoreText);
    return {newFormat:true,tier:tier||(score!=null&&Number.isFinite(score)?pelicanTier(score,mode):''),score:Number.isFinite(score)?score:null,scoreText:scoreText==='待评分'||!Number.isFinite(score)?'待评分':scoreText,mode,stamp,unscored:scoreText==='待评分'||!Number.isFinite(score),body,idx:''};
  }
  const om=/^R1-(\d+)_(\d+(?:\.\d+)?)(优|良|中|差)?(静)?$/.exec(name);
  if(om){
    const mode=om[4]==='静'?'still':'motion',score=Number(om[2]);
    return {newFormat:false,tier:om[3]||pelicanTier(score,mode),score,scoreText:om[2],mode,stamp:'',unscored:false,body:name,idx:om[1]};
  }
  return null;
}
function pelicanScoreConfigFileRead(){try{return JSON.parse(fs.readFileSync(PELICAN_SCORE_FILE,'utf8'));}catch{return {};}}
function pelicanScoreConfigFileWrite(cfg){
  const tmp=PELICAN_SCORE_FILE+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(cfg,null,2),'utf8');
  fs.renameSync(tmp,PELICAN_SCORE_FILE);
}
function pelicanFindFoldersBySession(sessionId){
  const root=EXAM_DIR;
  if(!fs.existsSync(root))return [];
  const matches=[];
  const consider=(date,dayDir,full,name,archived,group)=>{
    let st;try{st=fs.statSync(full)}catch{return;}
    if(!st.isDirectory())return;
    const url=pelicanReadSessionUrl(full);
    if(!url||!url.includes('/agent/'+sessionId))return;
    let mtime=st.mtimeMs;
    try{mtime=fs.statSync(path.join(full,'首帧.png')).mtimeMs;}catch{}
    matches.push({date,dayDir,full,name,archived,group,mtime});
  };
  const dates=fs.readdirSync(root).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse();
  for(const date of dates){
    const dayDir=path.join(root,date);
    let entries=[];try{entries=fs.readdirSync(dayDir)}catch{continue;}
    for(const name of entries){
      if(['优','良','中','差','未评分'].includes(name))continue;
      consider(date,dayDir,path.join(dayDir,name),name,false,undefined);
    }
    for(const tier of ['优','良','中','差','未评分']){
      const td=path.join(dayDir,tier);
      if(!fs.existsSync(td))continue;
      let subs=[];try{subs=fs.readdirSync(td)}catch{continue;}
      for(const name of subs)consider(date,dayDir,path.join(td,name),name,true,tier);
    }
  }
  matches.sort((a,b)=>b.mtime-a.mtime);
  return matches;
}
function pelicanFindFolderBySession(sessionId){
  return pelicanFindFoldersBySession(sessionId)[0]||null;
}
function pelicanPruneOldSessionFolders(sessionId,keepFull){
  for(const f of pelicanFindFoldersBySession(sessionId)){
    if(path.resolve(f.full)===path.resolve(keepFull))continue;
    try{fs.rmSync(f.full,{recursive:true,force:true});}catch{}
  }
}
async function pelicanRescoreSession(sessionId){
  if(!/^[a-f0-9-]{36}$/i.test(sessionId))throw Error('无效会话 id');
  const found=pelicanFindFolderBySession(sessionId);
  if(!found)throw Error('找不到这个对话的鹈鹕归档文件夹（只支持鹈鹕抽取出来的会话）');
  const firstFile=path.join(found.full,'首帧.png');
  if(!fs.existsSync(firstFile))throw Error('这个会话没有 首帧.png，无法评分');
  const stripPath=path.join(found.full,'帧拼图.png');
  const stripFile=fs.existsSync(stripPath)?stripPath:null;
  const useStrip=!!stripFile&&!/静$/.test(found.name);
  const scoreRaw=await pelicanScore(firstFile,useStrip?stripFile:null,null,found.name);
  if(!scoreRaw||scoreRaw==='待评分')throw Error('评委没出分（待评分）'+(pelicanScoreLastError?('：'+pelicanScoreLastError):'，稍后再试'));
  const score=Number(scoreRaw);
  if(!Number.isFinite(score))throw Error('评分结果不是数字：'+scoreRaw);
  const effectiveMode=useStrip?'motion':'still';
  const tier=pelicanTier(score,effectiveMode);
  const parsed=pelicanParseFolderName(found.name);
  const stamp=(parsed&&parsed.stamp)||pelicanFolderStamp((()=>{try{return fs.statSync(found.full).mtimeMs}catch{return Date.now()}})());
  const title=pelicanTitle(tier,scoreRaw,effectiveMode);
  const newName=title+'-'+stamp;
  const targetDir=found.archived?path.join(found.dayDir,tier):path.dirname(found.full);
  const target=path.join(targetDir,newName);
  if(path.resolve(target)!==path.resolve(found.full)){
    if(fs.existsSync(target))throw Error('目标文件夹已存在：'+newName);
    if(targetDir!==path.dirname(found.full))fs.mkdirSync(targetDir,{recursive:true});
    fs.renameSync(found.full,target);
  }
  let renamed=false,renameError='';
  try{await pelicanRename(sessionId,title);renamed=true;}catch(e){renameError=String(e.message||e);}
  if(renamed){
    sideCache.active=(sideCache.active||[]).map(x=>x.id===sessionId?{...x,title}:x);
    if(sideCache.archived)sideCache.archived=sideCache.archived.map(x=>x.id===sessionId?{...x,title}:x);
    pushSidebar();scheduleSidebarRefresh(300);
  }
  return {ok:true,sessionId,title,score,tier,scoreRaw,mode:effectiveMode,oldName:found.name,name:newName,date:found.date,renamed,renameError};
}
let pelicanScoreLastError='';
async function pelicanScore(file,stripFile,roundIndex,label){
  const who=label||((roundIndex!=null)?('R1-'+roundIndex):'补评分');
  const fail=(reason)=>{pelicanScoreLastError=reason;try{trace('pelican score '+who+' failed: '+reason);}catch{ }return '待评分';};
  try{
    const cfg=pelicanScoreConfig();
    if(!cfg.apiKey&&!/^https?:\/\/(127\.0\.0\.1|localhost):8787\//.test(cfg.baseUrl))return fail('未配置评委：pelican-score.json 无 apiKey 且 baseUrl 不是本地 8787');
    const hasStrip=!!(stripFile&&fs.existsSync(stripFile));
    const b64=fs.readFileSync(file).toString('base64');
    const stripB64=hasStrip?fs.readFileSync(stripFile).toString('base64'):null;
    const userText=hasStrip?'Evaluate the two images: Image 1 is the first frame, Image 2 is a contact sheet of 6 frames sampled across one animation cycle. Judge motion from Image 2 and output JSON only.':'Evaluate the single still frame following the instructions and output JSON only.';
    const base=cfg.baseUrl.replace(/\/v1\/?$/,'');
    for(let attempt=0;attempt<3;attempt++){
      let text='';
      if(cfg.protocol==='anthropic'){
        const content=[{type:'text',text:userText},{type:'image',source:{type:'base64',media_type:'image/png',data:b64}}];
        if(hasStrip)content.push({type:'text',text:'Image 2 (6-frame contact sheet):'},{type:'image',source:{type:'base64',media_type:'image/png',data:stripB64}});
        const res=await fetch(base+'/v1/messages',{method:'POST',headers:{'Content-Type':'application/json','anthropic-version':'2023-06-01','x-api-key':(cfg.apiKey||'test')},body:JSON.stringify({model:cfg.model,max_tokens:4096,temperature:0,system:PELICAN_JUDGE_SYSTEM_PROMPT,messages:[{role:'user',content}]}),signal:AbortSignal.timeout(120000)});
        if(!res.ok)return fail('评委接口返回 HTTP '+res.status+'（anthropic /v1/messages）');
        const data=await res.json().catch(()=>null);
        text=Array.isArray(data&&data.content)?data.content.filter(c=>c&&c.type==='text').map(c=>String(c.text||'')).join(''):'';
      }else{
        const content=[{type:'text',text:userText},{type:'image_url',image_url:{url:'data:image/png;base64,'+b64}}];
        if(hasStrip)content.push({type:'text',text:'Image 2 (6-frame contact sheet):'},{type:'image_url',image_url:{url:'data:image/png;base64,'+stripB64}});
        const res=await fetch(base+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json','Authorization':(cfg.apiKey?('Bearer '+cfg.apiKey):undefined)},body:JSON.stringify({model:cfg.model,messages:[{role:'system',content:PELICAN_JUDGE_SYSTEM_PROMPT},{role:'user',content}],max_tokens:4096,temperature:0}),signal:AbortSignal.timeout(120000)});
        if(!res.ok)return fail('评委接口返回 HTTP '+res.status+'（openai /v1/chat/completions）');
        const data=await res.json().catch(()=>null);
        text=data&&data.choices&&data.choices[0]&&data.choices[0].message?String(data.choices[0].message.content||''):'';
      }
      try{pelicanScoreLastError='';return String(pelicanParseJudge(text,hasStrip));}catch(e){/* 格式不对再试一次 */}
    }
    return fail('评委返回内容解析不出分数（3 次尝试都失败）');
  }catch(e){
    if(e&&e.name==='TimeoutError')return fail('评委调用 120 秒超时');
    return fail('评分异常：'+String((e&&e.message)||e));
  }
}
// 动图采帧：动画已在 Arena 对话页里循环播放，直接对着 live 画面连截 6 张（间隔 600ms，覆盖约 3 秒，
// 常见鹈鹕 SVG 循环 2–4 秒）。不用另找 SVG 源码、不用渲染——模型出的图本来就在页上动。
// CDP 截不到时回退 capturePage。采不到 3 张以上返回 []，调用方退回单静帧评分。
async function pelicanCaptureFrames(v,tmpDir){
  const files=[];
  const clip=v?{x:Math.round(v.x),y:Math.round(v.y),width:Math.round(v.w),height:Math.round(v.h),scale:1}:null;
  let attached=false;
  try{
    if(clip){try{arena.webContents.debugger.attach();attached=true;}catch{}}
    for(let k=0;k<6;k++){
      if(pelicanAuto.stop)break;
      if(k>0)await pelicanSleep(600);
      const f=path.join(tmpDir,'frame-'+(k+1)+'.png');
      let ok=false;
      if(attached){
        try{
          const res=await arena.webContents.debugger.sendCommand('Page.captureScreenshot',{format:'png',clip});
          if(res&&res.data){const buf=Buffer.from(res.data,'base64');if(buf.length>1024){fs.writeFileSync(f,buf);ok=true;}}
        }catch{}
      }
      if(!ok){
        try{
          const rect=clip?{x:Math.max(0,clip.x),y:Math.max(0,clip.y),width:clip.width,height:clip.height}:null;
          const shot=rect?await arena.webContents.capturePage(rect):await arena.webContents.capturePage();
          const png=shot.toPNG();
          if(png.length>1024){fs.writeFileSync(f,png);ok=true;}
        }catch{}
      }
      if(ok)files.push(f);
    }
  }finally{
    if(attached){try{arena.webContents.debugger.detach();}catch{}}
  }
  return files;
}
// 帧拼图：把 6 帧放进一个 3 列 x 2 行的隐藏窗口里排好，再整页截成一张图。不引任何新依赖，只用 Electron 自带能力。
async function pelicanBuildStrip(frameFiles,stripFile){
  const tmpDir=path.dirname(stripFile);
  const sheetPath=path.join(tmpDir,'sheet.html');
  let cellH=300;
  try{
    const sz=nativeImage.createFromPath(frameFiles[0]).getSize();
    if(sz.width>0&&sz.height>0)cellH=Math.max(120,Math.min(600,Math.round(400*sz.height/sz.width)));
  }catch{}
  const html='<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:0;display:grid;grid-template-columns:repeat(3,400px);}img{width:400px;display:block;}</style></head><body>'+frameFiles.map(f=>'<img src="'+path.basename(f)+'">').join('')+'</body></html>';
  fs.writeFileSync(sheetPath,html,'utf8');
  let win=null;
  try{
    win=new BrowserWindow({width:1200,height:cellH*2,show:false,backgroundColor:'#ffffff',webPreferences:{}});
    await new Promise((resolve,reject)=>{
      const to=setTimeout(()=>reject(new Error('sheet load timeout')),20000);
      win.webContents.once('did-finish-load',()=>{clearTimeout(to);resolve();});
      win.webContents.once('did-fail-load',()=>{clearTimeout(to);reject(new Error('sheet load failed'));});
      win.loadFile(sheetPath);
    });
    await pelicanSleep(800);
    const png=(await win.webContents.capturePage()).toPNG();
    if(png.length<5120)throw new Error('帧拼图空白或过小');
    fs.writeFileSync(stripFile,png);
    return true;
  }catch(e){trace('pelican strip failed: '+String(e.message||e));return false;}
  finally{
    try{fs.unlinkSync(sheetPath);}catch{}
    if(win&&!win.isDestroyed()){try{win.destroy();}catch{}}
  }
}
// 按分数归档：把某天文件夹里已评分的文件夹，按档位挪进同天文件夹下的 优/良/中/差 子文件夹，
// 每个档位里还是分数+序号的文件夹。名字只认分数+序号（R1-3_51静 / R1-1_73），
// 旧的带档位名（R1-1_51良静 / R1-1_73优）也认，挪过去时顺手把档位从名字里去掉。
// 没分数的（不评分 / 待评分）归不了档，跳过并上报。tier 只在这里用，不写进名字。
// 会话链接：收图时把 https://arena.ai/agent/<sid> 写进文件夹里的 会话链接.txt，
// 扫描时读出来给列表页显示、“打开”跳转用。老文件夹没有这个文件就返回空串。
function pelicanReadSessionUrl(dir){
  try{
    const f=path.join(dir,'会话链接.txt');
    if(!fs.existsSync(f))return '';
    const u=fs.readFileSync(f,'utf8').trim().split(/\s+/)[0]||'';
    return /^https:\/\/arena\.ai\/agent\/[a-f0-9-]{36}(\?.*)?$/i.test(u)?u:'';
  }catch{return '';}
}
function pelicanScanItem(full,name,archived,tierOverride){
  let st; try{st=fs.statSync(full);}catch{return null;}
  if(!st.isDirectory())return null;
  const p=pelicanParseFolderName(name);
  if(!p||p.unscored)return null;
  const mode=p.mode,score=p.score,tier=tierOverride||p.tier;
  if(!tier)return null;
  let files=[]; try{files=fs.readdirSync(full);}catch{}
  const normalized=p.newFormat?name:('R1-'+p.idx+'_'+p.scoreText+(mode==='still'?'静':''));
  return {name,score,mode,tier,archived:!!archived,normalized,collectedAt:new Date(st.mtimeMs).toISOString(),hasFirst:files.includes('首帧.png'),hasStrip:files.includes('帧拼图.png'),hasHtml:files.includes('动画.html'),sessionUrl:pelicanReadSessionUrl(full)};
}
function pelicanArchiveScan(dateStr){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(dateStr))throw Error('日期格式不对');
  const dayDir=path.join(EXAM_DIR,dateStr);
  const groups={'优':[],'良':[],'中':[],'差':[]};
  const skipped=[];
  if(!fs.existsSync(dayDir))return {date:dateStr,dayDir,groups,skipped,exists:false,total:0};
  for(const name of fs.readdirSync(dayDir)){
    const full=path.join(dayDir,name);
    let st; try{st=fs.statSync(full);}catch{continue;}
    if(!st.isDirectory())continue;
    if(name.endsWith('_tmp'))continue; // 进行中的临时文件夹不进归档列表
    if(['优','良','中','差','未评分'].includes(name)){
      // 已归档进档位文件夹的也列出来（archived:true），列表页照搬主页、全部显示
      if(['优','良','中','差'].includes(name)){
        for(const sub of fs.readdirSync(full)){
          const item=pelicanScanItem(path.join(full,sub),sub,true,name);
          if(item)groups[name].push(item);
        }
      }
      continue;
    }
    const item=pelicanScanItem(full,name,false);
    if(!item){let _f=[];try{_f=fs.readdirSync(full);}catch{} skipped.push({name,reason:'没有分数，归不了档',hasFirst:_f.includes('首帧.png'),hasStrip:_f.includes('帧拼图.png'),hasHtml:_f.includes('动画.html'),collectedAt:new Date(st.mtimeMs).toISOString(),sessionUrl:pelicanReadSessionUrl(full)});continue;}
    groups[item.tier].push(item);
  }
  const total=Object.values(groups).reduce((n,a)=>n+a.length,0);
  return {date:dateStr,dayDir,groups,skipped,exists:true,total};
}
// 按分数归档不按日期：扫 鹈鹕测试\ 下全部 YYYY-MM-DD 文件夹，四个档（优/良/中/差）就是四个大分类，
// 照抄指纹那边“大模型分组里装小模型”的做法。每个对话自带抽到日期（date 只当卡片信息，不当筛选条件）。
function pelicanArchiveScanAll(){
  const root=EXAM_DIR;
  const groups={'优':[],'良':[],'中':[],'差':[]};
  const skipped=[];
  const dates=[];
  if(!fs.existsSync(root))return {dayDir:root,groups,skipped,exists:false,total:0,dates};
  for(const d of fs.readdirSync(root).sort()){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(d))continue;
    let sc; try{sc=pelicanArchiveScan(d);}catch{continue;}
    if(!sc.exists)continue;
    dates.push(d);
    for(const t of ['优','良','中','差'])for(const it of sc.groups[t])groups[t].push({...it,date:d});
    for(const x of sc.skipped)skipped.push({...x,date:d});
  }
  const total=Object.values(groups).reduce((n,a)=>n+a.length,0);
  return {dayDir:root,groups,skipped,exists:dates.length>0,total,dates};
}
function pelicanFindItem(scan,name,date){
  for(const t of ['优','良','中','差']){
    const f=scan.groups[t].find(x=>x.name===name&&(!date||x.date===date));
    if(f)return f;
  }
  // 未评分的也在 skipped 里：之前这里只找四个档位，所以未评分项永远“找不到”，归档/打开都无效。
  const s=(scan.skipped||[]).find(x=>x.name===name&&(!date||x.date===date));
  if(s)return {...s,unscored:true};
  return null;
}
function pelicanStatusSnapshot(){return {ok:true,running:pelicanAuto.running,stop:pelicanAuto.stop,done:pelicanAuto.done,total:pelicanAuto.total,infinite:pelicanAuto.infinite,round:pelicanAuto.round,totalRounds:pelicanAuto.totalRounds,x:pelicanAuto.x,score:pelicanAuto.score,scoreMode:pelicanAuto.scoreMode,intervalSec:pelicanAuto.intervalSec,current:pelicanAuto.current,results:pelicanAuto.results,lastError:pelicanAuto.lastError,startedAt:pelicanAuto.startedAt};}
function pelicanStop(){if(!pelicanAuto.running)return {ok:true,note:'not running'};pelicanAuto.stop=true;return {ok:true,stopping:true};}
let startingTest=false;
async function harvestAction(action,data){
  if(action==='harvest-status'){
    const status=await bridgeRequest('/api/harvest/status');
    if(status?.running)startMascotWatch();
    return status;
  }
  const start=action==='harvest-start';
  if(start){
    if(startingTest||pelicanAuto.running)throw Error('已有测试正在进行，请先停止');
    startingTest=true;
  }
  try{
    const result=await bridgeRequest(start?'/api/harvest/start':'/api/harvest/stop',start?(data||{}):{});
    startMascotWatch();
    return result;
  }finally{if(start)startingTest=false;}
}
async function pelicanStart(data){
  if(startingTest||pelicanAuto.running)throw Error('已有测试正在进行，请先停止');
  startingTest=true;
  try{
    if((await bridgeRequest('/api/harvest/status')).running)throw Error('请先停止指纹测试');
    return beginPelican(data);
  }finally{startingTest=false;}
}
function beginPelican(data){
  const infinite=data.infinite===true;
  // 次数：新口径 data.times（自由填）；兼容旧口径 data.rounds×data.x / data.x
  const legacyTotal=data.rounds!=null?Math.max(0,Number(data.rounds)||0)*Math.max(1,Number(data.x)||1):Math.max(1,Number(data.x)||1);
  const total=infinite?0:Math.max(1,Math.min(10000,Number(data.times??legacyTotal)||5));
  const scoreMode=["none","still","motion"].includes(data.scoreMode)?data.scoreMode:(data.score===true?"motion":"none");
  const score=scoreMode!=="none";
  const intervalSec=Math.max(0,Math.min(3600,Number(data.intervalSec??30)||0));
  if(pelicanAuto.running)throw Error('鹈鹕自动测试已在运行，先点停止');
  pelicanAutoRun(total,{scoreMode,score,intervalSec,infinite}).catch(e=>{pelicanAuto.lastError=String(e.message||e);pelicanAuto.running=false;});
  return {ok:true,started:true,times:total,infinite,scoreMode,score,intervalSec};
}
async function pelicanDismissReview(){
  if(!arena||arena.webContents.isDestroyed())return;
  try{
    await arena.webContents.executeJavaScript(`(()=>{
      const vis=el=>el.offsetParent!==null||el.getClientRects().length>0;
      const btns=[...document.querySelectorAll('button,[role="button"]')].filter(vis);
      const label=b=>String(b.innerText||b.getAttribute('aria-label')||'').trim();
      const cont=btns.find(b=>/^(继续工作|Keep working|Continuer|Weiterarbeiten|Weiter|Continuar|Seguir trabajando|Continua|Продолжить|続ける|계속|Lanjutkan|Tiếp tục|Doorgaan|Kontynuuj|Devam|تابع|مواصلة)$/i.test(label(b)));
      if(cont){cont.click();return true;}
      const yes=btns.find(b=>/^(是|Yes|Oui|نعم|はい|예|Ja|Sí|Sim|Да|Sì|Evet|Ya|Có|Tak)$/i.test(label(b)));
      const no=btns.find(b=>/^(否|No|Non|لا|いいえ|아니요|Nein|Não|Нет|Hayır|Tidak|Không|Nee|Nie)$/i.test(label(b)));
      if(yes&&no){yes.click();return true;}
      return false;
    })()`,true);
  }catch{}
}
function pelicanImageLooksBlank(file){
  try{
    const img=nativeImage.createFromPath(file);
    const sz=img.getSize();if(!sz.width||!sz.height)return true;
    const bmp=img.getBitmap();const total=sz.width*sz.height;
    if(!bmp||bmp.length<total*4)return true;
    const stride=Math.max(1,Math.floor(total/4000));
    const br=bmp[0],bg=bmp[1],bb=bmp[2];let diff=0,count=0;
    for(let p=0;p<total;p+=stride){const i=p*4;count++;if(Math.abs(bmp[i]-br)+Math.abs(bmp[i+1]-bg)+Math.abs(bmp[i+2]-bb)>24)diff++;}
    return diff<Math.max(3,Math.floor(count*0.002));
  }catch{return true;}
}
async function pelicanAutoRun(total,opts={}){
  const infinite=opts.infinite===true;
  pelicanAuto.running=true;pelicanAuto.stop=false;pelicanAuto.done=0;pelicanAuto.total=total;pelicanAuto.infinite=infinite;pelicanAuto.round=0;pelicanAuto.totalRounds=total;pelicanAuto.x=1;pelicanAuto.scoreMode=["none","still","motion"].includes(opts.scoreMode)?opts.scoreMode:(opts.score===true?"motion":"none");pelicanAuto.score=pelicanAuto.scoreMode!=="none";pelicanAuto.intervalSec=Math.max(0,Math.min(3600,Number(opts.intervalSec??30)||0));pelicanAuto.results=[];pelicanAuto.lastError=null;pelicanAuto.current=null;pelicanAuto.startedAt=new Date().toISOString();
  try{
    let i=0;
    while(!pelicanAuto.stop&&(infinite||i<total)){
      if(i){
        pelicanAuto.current={phase:'wait',round:i,index:i,total:infinite?null:total};
        const delay=pelicanAuto.intervalSec;
        if(!await pelicanSleepOrStop(delay*1000))break;
      }
      const now=new Date();
      const dateStr=now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0')+'-'+String(now.getDate()).padStart(2,'0');
      const outDir=path.join(EXAM_DIR,dateStr);
      fs.mkdirSync(outDir,{recursive:true});
      i+=1;pelicanAuto.done=i;pelicanAuto.round=i;
      const t0=Date.now();const dur=()=>Math.round((Date.now()-t0)/1000);
      const pushResult=(r)=>{pelicanAuto.results.push(r);if(infinite&&pelicanAuto.results.length>200)pelicanAuto.results.shift();try{trace('pelican round '+r.index+' '+(r.ok?'ok':'failed')+' 用时 '+r.durationSec+' 秒'+(r.ok&&r.score&&r.score!=='不评分'?(' · '+r.score+(r.tier?('（'+r.tier+'档）'):'')):'')+(r.ok?'':(' · '+(r.reason||''))));}catch{}};
      // 顺序：一个对话发完、等图、收图、存好，再建下一个对话；不再先发完一轮再回头收
      pelicanAuto.current={phase:'send',round:1,index:i,total:infinite?null:total};
      const beforeId=await pelicanNewSession();
      if(pelicanAuto.stop)break;
      const r=await arenaSend(PELICAN_PROMPT);
      if(!r||!r.ok){pushResult({round:1,index:i,ok:false,reason:'发送鹈鹕提示词失败',durationSec:dur()});continue;}
      let sid='';
      const sidDeadline=Date.now()+180000;
      let lastNudge=0;
      while(Date.now()<sidDeadline&&!sid){
        if(pelicanAuto.stop)break;
        const cur=pelicanSessionIdFromUrl(pelicanArenaUrl());
        if(cur&&cur!==beforeId){sid=cur;break;}
        if(Date.now()-lastNudge>7000){
          lastNudge=Date.now();
          try{
            await arena.webContents.executeJavaScript(`(()=>{const ed=[...document.querySelectorAll('[contenteditable="true"]')].find(e=>e.offsetParent!==null);if(!ed)return false;const txt=(ed.innerText||ed.textContent||'').trim();if(txt.length<10)return false;const b=[...document.querySelectorAll('button,[role="button"]')].find(x=>!x.disabled&&/^(Send message|发送消息)$/i.test(((x.getAttribute('aria-label')||'')+' '+(x.innerText||'')).trim()));if(!b)return false;b.click();return true;})()`,true);
          }catch{}
        }
        await pelicanSleep(1500);
      }
      if(!sid){pushResult({round:1,index:i,ok:false,reason:'180 秒内未拿到新会话 id（可能卡在排队/验证）',durationSec:dur()});continue;}
      const url='https://arena.ai/agent/'+sid;
      pelicanAuto.current={phase:'wait-image',round:1,index:i,total:infinite?null:total};
      // 文件夹结构：每张图一个文件夹，名=标题+时间日期，里面放首帧 + 帧拼图，不写 JSON。
      // 顺序：等有效画面 -> 存首帧 -> 采 6 帧拼帧拼图（评分开时才采）-> 双图打分 -> 文件夹按分数定名。
      const itemDir0=path.join(outDir,'R1-'+i+'_tmp');
      fs.mkdirSync(itemDir0,{recursive:true});
      // 会话链接和首帧放一起：以后点“打开”就靠它跳回这个会话；文件夹改名/归档跟着走。
      try{fs.writeFileSync(path.join(itemDir0,'会话链接.txt'),url+'\n');}catch(e){trace('pelican session url save failed: '+String(e.message||e));}
      const tmpFile=path.join(itemDir0,'首帧.png');
      let saved=null,v=null;
      const visualDeadline=Date.now()+600000;
      while(Date.now()<visualDeadline&&!pelicanAuto.stop){
        const candidate=await pelicanWaitVisual(Math.max(1000,visualDeadline-Date.now()));
        if(!candidate)break;
        await pelicanDismissReview();
        let res=null;
        try{res=await pelicanCaptureVisual(candidate,tmpFile);}catch(e){res=null;}
        if(res&&!pelicanImageLooksBlank(tmpFile)){saved=res;v=candidate;break;}
        try{fs.unlinkSync(tmpFile);}catch{}
        await pelicanSleep(3000);
      }
      if(!saved){try{fs.rmSync(itemDir0,{recursive:true,force:true});}catch{} pushResult({round:1,index:i,sessionId:sid,ok:false,reason:pelicanAuto.stop?'已手动停止':'600 秒内未见有效鹈鹕画面',durationSec:dur()});continue;}
      let stripFile=null;
      if(pelicanAuto.scoreMode==='motion'){
        try{
          const frames=await pelicanCaptureFrames(v,itemDir0);
          if(frames.length>=3&&await pelicanBuildStrip(frames,path.join(itemDir0,'帧拼图.png')))stripFile=path.join(itemDir0,'帧拼图.png');
          for(const f of frames)try{fs.unlinkSync(f);}catch{}
        }catch(e){trace('pelican frames failed: '+String(e.message||e));}
      }
      const scoreTag=pelicanAuto.score?await pelicanScore(tmpFile,stripFile,i):null;
      const scoreError=pelicanAuto.score?pelicanScoreLastError:'';
      // 动图档拼图失败会退回单静帧：此时按静帧分档算、文件夹名和对话名带“静”，一眼能看出是静帧分不是动图分。
      const effectiveMode=(pelicanAuto.scoreMode==='motion'&&!stripFile)?'still':pelicanAuto.scoreMode;
      const tier=scoreTag?pelicanTier(scoreTag,effectiveMode):'';
      const title=pelicanTitle(tier,scoreTag,effectiveMode);
      const base=title+'-'+pelicanFolderStamp();
      const itemDir=path.join(outDir,base);
      try{
        if(fs.existsSync(itemDir))fs.rmSync(itemDir,{recursive:true,force:true});
        fs.renameSync(itemDir0,itemDir);pelicanPruneOldSessionFolders(sid,itemDir);
      }catch(e){pushResult({round:1,index:i,sessionId:sid,ok:false,reason:'建文件夹失败：'+String(e.message||e),durationSec:dur()});continue;}
      const file=path.join(itemDir,'首帧.png');
      const strip=stripFile?path.join(itemDir,'帧拼图.png'):null;
      let renamed=false,renameError='';
      try{await pelicanRename(sid,title);renamed=true;}catch(e){renameError=String(e.message||e);}
      if(renamed){sideCache.active=(sideCache.active||[]).map(x=>x.id===sid?{...x,title}:x);if(sideCache.archived)sideCache.archived=sideCache.archived.map(x=>x.id===sid?{...x,title}:x);pushSidebar();scheduleSidebarRefresh(300);}
      pushResult({round:1,index:i,sessionId:sid,sessionUrl:url,ok:true,file,strip,title,score:scoreTag||'不评分',tier:tier||'',scoreMode:pelicanAuto.scoreMode,effectiveScoreMode:effectiveMode,renamed,renameError,via:saved&&saved.via,frames:strip?6:0,durationSec:dur(),scoreError:scoreError});
      await pelicanDismissReview();
      // 每完成一次，等间隔（默认 30 秒）再开始下一次；最后一次不等待

    }
    await pelicanDismissReview();
  }catch(e){
    pelicanAuto.lastError=String(e.message||e);
  }finally{
    pelicanAuto.running=false;pelicanAuto.current=null;pelicanAuto.stop=false;
  }
}
function saveProxyVault(){if(!safeStorage.isEncryptionAvailable())throw Error('系统加密不可用');const tmp=PROXY_VAULT+'.tmp';fs.writeFileSync(tmp,safeStorage.encryptString(JSON.stringify(proxyData)));fs.renameSync(tmp,PROXY_VAULT);}
// ---- 托盘后台：关闭窗口不退出，MCP/隧道保持在线；托盘菜单可显示/隐藏、启停 MCP、开机自启、退出 ----
let tray=null;
const AUTOSTART_REG_KEY='ArenaWorker';
function showMainWindow(){if(!win||win.isDestroyed())return;if(win.isMinimized())try{win.restore();}catch{} win.show();win.focus();}
function autostartCommand(){return '"'+process.execPath+'" "'+__dirname+'" --hidden';}
function autostartEnabled(){try{const cp=require('node:child_process');const out=cp.execFileSync('reg',['query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','/v',AUTOSTART_REG_KEY],{windowsHide:true,encoding:'utf8'});return out.includes(AUTOSTART_REG_KEY);}catch{return false;}}
function setAutostart(on){try{const cp=require('node:child_process');const key='HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';if(on)cp.execFileSync('reg',['add',key,'/v',AUTOSTART_REG_KEY,'/t','REG_SZ','/d',autostartCommand(),'/f'],{windowsHide:true});else cp.execFileSync('reg',['delete',key,'/v',AUTOSTART_REG_KEY,'/f'],{windowsHide:true});trace('autostart '+(on?'on':'off'));return true;}catch(e){trace('autostart toggle failed: '+String(e.message||e));return false;}}
function trayMenuTemplate(){
  let st={};try{st=mcpManager.status();}catch{}
  const ready=!!st.ready, running=!!st.running, starting=!!st.starting;
  return [
    {label:'打开 Arena Worker',click:()=>showMainWindow()},
    {type:'separator'},
    {label:ready?'本地 MCP 已就绪':(starting?'本地 MCP 启动中…':'本地 MCP 未运行'),enabled:false},
    running
      ? {label:'停止本地 MCP',click:()=>{mcpManager.stopAll().catch(e=>trace('tray stopAll failed: '+String(e.message||e))).finally(()=>rebuildTrayMenu());}}
      : {label:'启动本地 MCP',enabled:!starting,click:()=>{mcpManager.startAll().catch(e=>trace('tray startAll failed: '+String(e.message||e))).finally(()=>rebuildTrayMenu());}},
    {type:'separator'},
    {label:'开机自启',type:'checkbox',checked:autostartEnabled(),click:(it)=>{if(!setAutostart(!!it.checked))rebuildTrayMenu();}},
    {label:'退出',click:()=>{app.quit();}},
  ];
}
function rebuildTrayMenu(){try{if(tray)tray.setContextMenu(require('electron').Menu.buildFromTemplate(trayMenuTemplate()));}catch(e){trace('tray menu failed: '+String(e.message||e));}}
function keepTrayIconInOverflow(){
  // Reapply even when already zero: Explorer may still have the icon promoted in memory. Only this executable is affected.
  if(process.platform!=='win32')return;
  const ps="$ErrorActionPreference='SilentlyContinue';$root='HKCU:\\Control Panel\\NotifyIconSettings';$exe=[System.IO.Path]::GetFullPath($env:PROMOTE_EXE);foreach($k in (Get-ChildItem $root)){ $p=Get-ItemProperty $k.PSPath; if($p.ExecutablePath -and ([System.IO.Path]::GetFullPath($p.ExecutablePath) -ieq $exe)){ Set-ItemProperty $k.PSPath -Name IsPromoted -Type DWord -Value 1; Start-Sleep -Milliseconds 80; Set-ItemProperty $k.PSPath -Name IsPromoted -Type DWord -Value 0; Write-Output ('overflow '+$k.PSChildName) } }";
  try{require('node:child_process').execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,timeout:15000,env:{...process.env,PROMOTE_EXE:process.execPath}},(err,stdout)=>{if(String(stdout||'').trim())trace('tray '+String(stdout).trim());});}catch(e){trace('tray overflow preference failed: '+String(e.message||e));}
}
function createTray(){
  if(tray)return;
  try{
    tray=new (require('electron').Tray)(path.join(__dirname,'app-mark.png'));
    tray.setToolTip('Arena Worker');
    tray.on('click',()=>{try{if(win&&!win.isDestroyed()&&win.isVisible()&&!win.isMinimized())win.hide();else showMainWindow();}catch{}});
    tray.on('double-click',()=>showMainWindow());
    rebuildTrayMenu();
    setInterval(()=>{if(tray)rebuildTrayMenu();},5000).unref?.();
    setTimeout(keepTrayIconInOverflow,1500);setTimeout(keepTrayIconInOverflow,6000);
    trace('tray created');
  }catch(e){tray=null;trace('tray create failed: '+String(e.message||e));}
}
app.on('second-instance',(_e,argv)=>{showMainWindow();if((argv||[]).includes('--open-mcp'))openMcpWindow();if((argv||[]).includes('--open-workspace'))openAgentWorkspace();});
app.on('before-quit',()=>{agentWorkspace.close();appUpdater.close();try{workspaceServer?.close();}catch{} try{if(tray){tray.destroy();tray=null;}}catch{}});
app.on('before-quit',async event=>{if(quitting)return;event.preventDefault();quitting=true;try{await proxyRuntime?.close();}catch{} try{await mcpManager.stopAll({closeGateway:true});}catch{} if(backend&&!backend.killed){await new Promise(res=>{const to=setTimeout(()=>{try{require('node:child_process').execFile('taskkill',['/T','/F','/PID',String(backend.pid)],()=>{});}catch{} res();},3000); backend.once('exit',()=>{clearTimeout(to);res();}); try{backend.kill();}catch{clearTimeout(to);res();}});} app.quit();});
app.whenReady().then(async()=>{
 net.createServer(socket=>{socket.once('data',async data=>{const command=data.toString().trim();try{
   if(command==='quit'){socket.end('ok');app.quit();}
   else if(command==='status'){socket.end(JSON.stringify({visible:win?.isVisible(),enabled:win?.isEnabled(),minimized:win?.isMinimized(),focused:win?.isFocused(),children:win?.getChildWindows().length,modal,views:win?.contentView.children.map(v=>({bounds:v.getBounds(),visible:v.getVisible(),destroyed:v.webContents.isDestroyed()}))}));}
   else if(command==='mcp-status'){const st=mcpManager.status();socket.end(JSON.stringify({ready:st.ready,mode:st.tunnel.mode,publicUrl:st.tunnel.publicUrl,running:st.tunnel.running,error:st.tunnel.error,cfWarmUrl:st.tunnel.cfWarmUrl,cfRateLimitedUntil:st.tunnel.cfRateLimitedUntil,tailscale:st.tunnel.tailscale,server:st.tunnel.server}));}
   else if(command.startsWith('tunnel:')){const mode=command.slice(7);await mcpManager.setTunnelMode(mode);const st=mcpManager.status();socket.end(JSON.stringify({ok:true,mode:st.tunnel.mode,publicUrl:st.tunnel.publicUrl,ready:st.ready,cfWarmUrl:st.tunnel.cfWarmUrl}));}
   else if(command==='coldstart-check'){await mcpManager.ensureReady();const pack=mcpManager.buildColdstart();const st=mcpManager.status();socket.end(JSON.stringify({ok:true,mode:st.tunnel.mode,base:st.tunnel.publicUrl,chars:pack.length,sha256:crypto.createHash('sha256').update(pack).digest('hex'),hasBase:pack.includes(st.tunnel.publicUrl+'/windows/mcp')&&pack.includes(st.tunnel.publicUrl+'/browser/mcp'),hasPlaceholder:/\{\{[A-Z_]+\}\}/.test(pack)}));}
   else socket.end();
  }catch(e){try{socket.end(JSON.stringify({ok:false,error:String(e.message||e)}));}catch{}}});}).listen(PIPE);
 await main();
 appUpdater.start();
 const healthIndex=process.argv.indexOf('--update-health-id');
 if(healthIndex>=0&&/^[a-f0-9-]{36}$/.test(process.argv[healthIndex+1]||'')){
  const id=process.argv[healthIndex+1];let attempts=0;
  const verify=setInterval(async()=>{try{const response=await fetch('http://127.0.0.1:20140/health',{signal:AbortSignal.timeout(2000)});const h=await response.json();if(response.ok&&h.ok&&h.launcherInstance===BOOT_ID&&h.version===require('./package.json').version&&backend&&backend.exitCode===null&&win&&!win.isDestroyed()){fs.writeFileSync(path.join(DATA,'updates','health-'+id+'.json'),JSON.stringify({ok:true,version:require('./package.json').version}));clearInterval(verify);}}catch{}if(++attempts>=40)clearInterval(verify);},1000);verify.unref?.();
 }
}).catch(error=>{trace('startup failure: '+String(error.stack||error));dialog.showErrorBox('Arena Worker启动失败',String(error.message));app.quit();});
app.on('window-all-closed',()=>{if(!quitting)app.quit();});
