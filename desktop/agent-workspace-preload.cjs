const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('agentApi',{invoke:(action,data={})=>ipcRenderer.invoke('agent-workspace',action,data)});
const legacy=['home-open','coldstart-copy','coldstart-send','coldstart-backup-copy','coldstart-backup-send','session-export','session-import','relay-list','relay-copy','relay-send'];
contextBridge.exposeInMainWorld('workbench',{invoke:(action,data={})=>legacy.includes(action)?ipcRenderer.invoke('workbench',action,data):Promise.reject(Error('不允许的工作区操作'))});
