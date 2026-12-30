import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {McpManager} from '../desktop/mcp-manager.cjs';
const source=fs.readFileSync(new URL('../desktop/mcp-runtime/extension/task-groups.js',import.meta.url),'utf8');
function fixture() {
 const groups=new Map(),assignments=[],state={};let id=10;
 const chrome={storage:{session:{get:async()=>structuredClone(state),set:async value=>Object.assign(state,structuredClone(value))}},
  tabs:{get:async id=>({id,windowId:id===3?2:1,incognito:false,url:'https://github.com/mello7711/Arena-Worker'}),group:async args=>{assignments.push(args);if(args.groupId!==undefined)return args.groupId;groups.set(++id,{id,windowId:args.tabIds[0]===3?2:1});return id;}},
  tabGroups:{get:async id=>{if(!groups.has(id))throw Error('missing');return groups.get(id);},update:async(id,data)=>Object.assign(groups.get(id),data)}};
 const c={URL,chrome};vm.createContext(c);vm.runInContext(source,c);
 return {api:c.createArenaTaskGrouper(chrome),groups,assignments,chrome,reload(){return c.createArenaTaskGrouper(chrome);}};
}
test('parallel tabs in one task reuse a named group across worker restarts',async()=>{
 const f=fixture(),options={task:'调研浏览器自动化',taskId:'research'};
 const [a,b]=await Promise.all([f.api.group([1],options),f.api.group([2],options)]);
 assert.equal(a.groupId,b.groupId);assert.match(a.name,/🔎 调研浏览器自动化/);assert.equal(f.groups.size,1);
 assert.equal((await f.reload().group([2],options)).groupId,a.groupId);
});
test('different tasks and browser windows stay separate',async()=>{
 const f=fixture();
 const a=await f.api.group([1],{task:'修复工作台',taskId:'a'});
 const b=await f.api.group([2],{task:'修复工作台',taskId:'b'});
 const c=await f.api.group([3],{task:'修复工作台',taskId:'a'});
 assert.equal(new Set([a.groupId,b.groupId,c.groupId]).size,3);
 await assert.rejects(f.api.group([1,3],{}),/同一个浏览器窗口/);
});
test('manual renames are preserved and a removed group can be recreated',async()=>{
 const f=fixture(),options={task:'阅读文档',taskId:'docs'};
 const a=await f.api.group([1],options);f.groups.get(a.groupId).title='我自己的名称';
 assert.equal((await f.api.group([2],options)).name,'我自己的名称');
 f.groups.delete(a.groupId);assert.notEqual((await f.api.group([1],options)).groupId,a.groupId);
});
test('icons are optional and omitted task metadata uses a site label',async()=>{
 const f=fixture();
 assert.equal((await f.api.group([1],{task:'📚 阅读文档'})).name,'📚 阅读文档');
 assert.equal((await f.api.group([2],{task:'阅读文档',icon:false})).name,'阅读文档');
 assert.match((await f.api.group([1],{})).name,/GitHub 项目/);
});
test('both MCP tab creation routes forward the calling agents task metadata',async()=>{
 const m=Object.create(McpManager.prototype),calls=[];
 m._sendExt=async(action,args)=>{calls.push({action,args});return action==='read'?'':{tabId:1,group:{name:'📚 阅读文档'}};};
 for(const name of ['browser_tabs','browser_navigate']) {
  await m._callBrowserTool(name,{action:'new',url:'https://example.com',task:'阅读文档',taskId:'docs',icon:'📚'});
 }
 assert.equal(calls.filter(c=>c.action==='tabs.new').length,2);
 for(const c of calls.filter(c=>c.action==='tabs.new'))assert.equal(c.args.taskId,'docs');
});
