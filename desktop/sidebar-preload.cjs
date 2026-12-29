const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('bridge',{
  invoke:(action,data)=>ipcRenderer.invoke('sidebar',action,data||{}),
  onDismissMenu:fn=>ipcRenderer.on('sidebar-dismiss-menu',()=>fn()),
  onState:fn=>ipcRenderer.on('sidebar-state',(_,s)=>fn(s)),
  onTheme:fn=>ipcRenderer.on('shell-theme',(_,t)=>fn(t))
});
