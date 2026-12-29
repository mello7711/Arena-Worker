const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('toastBridge',{
  toggle:()=>ipcRenderer.send('fab-toggle'),
  onToggle:fn=>ipcRenderer.on('fab-toggle',()=>fn()),
  onFab:fn=>ipcRenderer.on('fab-state',(_e,state)=>fn(state)),
  onState:fn=>ipcRenderer.on('toast-state',(_e,s)=>fn(s)),
  onMascot:fn=>ipcRenderer.on('mascot-state',(_e,s)=>fn(s)),
  onTheme:fn=>ipcRenderer.on('shell-theme',(_e,p)=>fn(p)),
  act:(action,data)=>ipcRenderer.invoke('toast-action',action,data||{})
});
