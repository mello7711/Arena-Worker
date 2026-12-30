import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {McpManager} from '../desktop/mcp-manager.cjs';

test('a fresh Windows-MCP gets Arena visuals without removing upstream ownership or consent checks',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'arena-control-adapter-'));
 try {
  const base=path.join(root,'cache','archive-v0','fixture','windows_mcp');fs.mkdirSync(path.join(base,'desktop'),{recursive:true});
  fs.writeFileSync(path.join(base,'desktop','service.py'),'class Desktop:\n    pass\n');
  fs.writeFileSync(path.join(base,'desktop','control_overlay.py'),'# upstream visual module\n');
  const original='from windows_mcp.desktop import control_overlay\ncontroller.set_health_probe(control_overlay.is_healthy)\ncontroller.arm_visible(generation)\nControlToolGate(controller, notifier, ask_consent=ask_consent)\n';
  fs.writeFileSync(path.join(base,'__main__.py'),original);
  const manager=Object.assign(Object.create(McpManager.prototype),{runtimeDir:root,_compLog(){}});
  assert.ok(manager._patchWindowsMcp()>0);
  const result=fs.readFileSync(path.join(base,'__main__.py'),'utf8');
  assert.equal(result,original.replace('import control_overlay','import arena_visual as control_overlay'));
  assert.ok(fs.existsSync(path.join(base,'desktop','control_overlay.py')));
  assert.ok(fs.existsSync(path.join(base,'desktop','arena_visual.py')));
  assert.ok(fs.existsSync(path.join(base,'desktop','ai_cursor.py')));
  assert.equal(manager._patchWindowsMcp(),0);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
