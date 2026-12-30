import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { McpManager } = createRequire(import.meta.url)('../desktop/mcp-manager.cjs');
function fixture(healthy) {
  const m = Object.create(McpManager.prototype);
  Object.assign(m, { settings: { tunnelMode: 'server', serverUrl: 'https://previous.example' }, publicUrl: 'https://previous.example', wantRunning: true, _stopping: false, _tunnelGen: 0, relayConnected: true, tsInfo: { running: false } });
  m._clearTunnelRestartTimers = () => {};
  m._compLog = () => {};
  m._guardStart = (_, start) => start();
  m.startCloudflared = async () => 'https://candidate.trycloudflare.com';
  m._verifyPublicHealth = async () => healthy;
  m._stopTunnelKind = async () => {};
  m.saveSettings = patch => Object.assign(m.settings, patch);
  m.status = () => ({ mode: m.settings.tunnelMode, url: m.publicUrl });
  return m;
}
test('unreachable Cloudflare candidate cannot replace a working server', async () => {
  const m = fixture(false);
  await assert.rejects(m._setTunnelMode('cf'), /health/);
  assert.equal(m.settings.tunnelMode, 'server');
  assert.equal(m.publicUrl, 'https://previous.example');
  assert.equal(m._switchState, null);
});
test('verified Cloudflare candidate commits its mode and address together', async () => {
  const m = fixture(true);
  const result = await m._setTunnelMode('cf');
  assert.deepEqual(result, { mode: 'cf', url: 'https://candidate.trycloudflare.com' });
  assert.equal(m._switchState, null);
});
