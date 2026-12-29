const {ipcRenderer,webFrame}=require('electron');

webFrame.insertCSS(`
  :root{--sidebar-width:0px!important}
  [class*="--sidebar-width"]{display:none!important}
  html,body{overflow:hidden!important}
  html::after{
    content:"";position:fixed;inset:0;z-index:2147483647;pointer-events:none;
    --r:14px;
    background:
      radial-gradient(circle at bottom right,transparent calc(var(--r) - .6px),var(--arena-corner-color) var(--r)) top left,
      radial-gradient(circle at bottom left,transparent calc(var(--r) - .6px),var(--arena-corner-color) var(--r)) top right,
      radial-gradient(circle at top right,transparent calc(var(--r) - .6px),var(--arena-corner-color) var(--r)) bottom left,
      radial-gradient(circle at top left,transparent calc(var(--r) - .6px),var(--arena-corner-color) var(--r)) bottom right;
    background-size:var(--r) var(--r);
    background-repeat:no-repeat;
  }
`);
ipcRenderer.on('arena-corner-color',(_event,color)=>{
  document.documentElement?.style.setProperty('--arena-corner-color',color);
});
