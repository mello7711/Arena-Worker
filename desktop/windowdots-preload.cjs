const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('winCtl',act=>ipcRenderer.invoke('window-control',act));

