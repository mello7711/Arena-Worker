const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('controls',{
  winCtl:act=>ipcRenderer.invoke('window-control',act),
  winTheme:fn=>ipcRenderer.on('shell-theme',(_,t)=>fn(t))
});
