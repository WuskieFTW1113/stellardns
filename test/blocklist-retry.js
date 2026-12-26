'use strict';
/* Regression: a blocklist download that fails twice must be retried and applied on the
 * third attempt; a list that keeps failing must stop after three attempts and keep the
 * last good blocklist instead of wiping it. */
const path = require('path');
const fs = require('fs');
const dgram = require('dgram');
const http = require('http');
const { spawn } = require('child_process');
const dnsPacket = require('dns-packet');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, '.blocklist-retry-data');
const DNS_PORT = 1059, WEB_PORT = 5389, BL_PORT = 18090;
const TOKEN = 'retry-token-0123456789abcdef';
const BLOCKED = 'ads.retry.test';

let requests = 0;
let failNext = 2;
let alwaysFail = false;
const listServer = http.createServer((req, res) => {
  requests++;
  if (alwaysFail || requests <= failNext) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    return res.end('temporarily unavailable');
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('! retry test list\n||ads.retry.test^\n||tracker.retry.test^\n');
});
listServer.listen(BL_PORT, '127.0.0.1');

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  dns: { host: '127.0.0.1', host6: false, port: DNS_PORT, tcp: false, ednsUdpSize: 1232 },
  web: { host: '127.0.0.1', port: WEB_PORT, apiToken: TOKEN },
  upstreams: [{ name: 'blackhole', address: '127.0.0.1', port: 9 }],
  workers: 1, dot: false, doh: false,
  cache: { maxEntries: 100, maxHeapMB: 32, minTtl: 1, maxTtl: 3600, negMaxTtl: 60, serveStale: false, serveStaleMaxAge: 60, prefetch: false, prefetchWindow: 5, snapshotIntervalSec: 300 },
  log: { ringSize: 50, file: false, maxFileBytes: 1048576, keepFiles: 1 },
  blocklists: [{ name: 'retry.txt', url: `http://127.0.0.1:${BL_PORT}/list.txt`, enabled: true }],
  blocklistRefreshHours: 24,
  blockAllowlist: [], blockedResponse: 'nxdomain',
  localRecords: [], internalZones: [], categories: {},
  clientAcl: [], rateLimitPerClientQps: 0, conditionalForwarders: [], reverseForwarders: [],
  internalFallback: false,
  dnssec: 'passthrough', rebindingProtection: true, dnsCookies: false, caseRandomization: false
}, null, 2));

const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, STELLARDNS_CONFIG: path.join(DATA, 'config.json'), STELLARDNS_DATA: DATA },
  stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
child.stdout.on('data', d => { log += d; });
child.stderr.on('data', d => { log += d; });

const get = p => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: WEB_PORT, path: p, headers: { 'x-api-token': TOKEN }, timeout: 3000 }, res => {
    let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve({}); } });
  }).on('error', reject);
});
const post = p => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: WEB_PORT, path: p, method: 'POST', headers: { 'x-api-token': TOKEN }, timeout: 15000 }, res => {
    let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve({}); } });
  });
  req.on('error', reject);
  req.on('timeout', () => req.destroy(new Error('web timeout')));
  req.end();
});
const ask = name => new Promise((resolve, reject) => {
  const sock = dgram.createSocket('udp4');
  const q = dnsPacket.encode({ type: 'query', id: 0x5252, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: 'A', name }] });
  const timer = setTimeout(() => { sock.close(); reject(new Error('no response (timeout)')); }, 3000);
  sock.on('message', m => { clearTimeout(timer); sock.close(); resolve(dnsPacket.decode(m)); });
  sock.send(q, DNS_PORT, '127.0.0.1');
});

let failed = 0;
function check(label, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
}

(async () => {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { try { await get('/api/whoami'); up = true; } catch { await new Promise(r => setTimeout(r, 250)); } }
  if (!up) { console.log('  server did not start\n' + log); child.kill(); listServer.close(); process.exit(1); }

  let meta = null;
  for (let i = 0; i < 60; i++) {
    meta = await get('/api/blocklists').catch(() => null);
    if (meta && meta.meta && meta.meta.entries === 2) break;
    await new Promise(r => setTimeout(r, 250));
  }
  check('list loaded after two failures', meta && meta.meta && meta.meta.entries === 2,
    meta && meta.meta ? JSON.stringify(meta.meta.lists || meta.meta) : 'no metadata');
  check('download retried exactly twice, then succeeded', requests === 3, `requests=${requests}`);

  const blocked = await ask(BLOCKED).catch(e => ({ error: e.message }));
  check('retried list blocks its domain', !blocked.error && (blocked.flags & 0xf) === 3,
    blocked.error || `rcode=${blocked.flags & 0xf}`);

  alwaysFail = true;
  const before = requests;
  const refresh = await post('/api/blocklists/refresh').catch(e => ({ error: e.message }));
  check('total failure is reported and keeps the last good list', refresh.ok === false && refresh.kept === 2,
    JSON.stringify(refresh));
  check('retries are bounded to three attempts', requests - before === 3, `new requests=${requests - before}`);

  const stillBlocked = await ask(BLOCKED).catch(e => ({ error: e.message }));
  check('last good blocklist stays active after failure', !stillBlocked.error && (stillBlocked.flags & 0xf) === 3,
    stillBlocked.error || `rcode=${stillBlocked.flags & 0xf}`);

  child.kill();
  listServer.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log(failed ? `\n  ${failed} failed` : '\n  all passed');
  process.exit(failed ? 1 : 0);
})();
