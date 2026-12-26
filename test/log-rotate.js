'use strict';
/* Regression: with workers:2 each worker writes the same queries.log. When the file is over
 * the limit at startup, every worker tries to rotate it at once; the old code crashed a
 * worker with ENOENT renaming queries.log.2 -> queries.log.3. All workers must survive. */
const path = require('path');
const fs = require('fs');
const dgram = require('dgram');
const http = require('http');
const { spawn } = require('child_process');
const dnsPacket = require('dns-packet');

const ROOT = path.join(__dirname, '..');
if (process.platform !== 'linux') {
  console.log('  SKIP (multi-worker shared UDP sockets need Linux)');
  process.exit(0);
}
const DATA = path.join(ROOT, '.log-rotate-data');
const DNS_PORT = 1061, WEB_PORT = 5391, FAKE_PORT = 15361;
const TOKEN = 'rotate-token-0123456789abcdef';

const fake = dgram.createSocket('udp4');
fake.on('message', (msg, rinfo) => {
  let q; try { q = dnsPacket.decode(msg); } catch { return; }
  const question = q.questions[0];
  const out = dnsPacket.encode({
    type: 'response', id: q.id,
    flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE,
    questions: q.questions,
    answers: [{ name: question.name, type: 'A', ttl: 60, class: 'IN', data: '1.2.3.4' }]
  });
  fake.send(out, rinfo.port, rinfo.address);
});
fake.bind(FAKE_PORT, '127.0.0.1');

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  dns: { host: '127.0.0.1', host6: false, port: DNS_PORT, tcp: false, ednsUdpSize: 1232 },
  web: { host: '127.0.0.1', port: WEB_PORT, apiToken: TOKEN },
  upstreams: [{ name: 'fake', address: '127.0.0.1', port: FAKE_PORT }],
  workers: 2, dot: false, doh: false, blockPagePort: 18091,
  cache: { maxEntries: 100, maxHeapMB: 32, minTtl: 1, maxTtl: 3600, negMaxTtl: 60, serveStale: false, serveStaleMaxAge: 60, prefetch: false, prefetchWindow: 5, snapshotIntervalSec: 300 },
  log: { ringSize: 50, file: true, maxFileBytes: 200, keepFiles: 2 },
  blocklists: [], blockAllowlist: [], blockedResponse: 'nxdomain',
  localRecords: [], internalZones: [], categories: {},
  clientAcl: [], rateLimitPerClientQps: 0, conditionalForwarders: [], reverseForwarders: [],
  internalFallback: false,
  dnssec: 'passthrough', rebindingProtection: true, dnsCookies: false, caseRandomization: false,
  blocklistRefreshHours: 24
}, null, 2));
// Old log files present at boot: the exact state that made concurrent rotation crash.
fs.writeFileSync(path.join(DATA, 'queries.log.1'), 'x'.repeat(400));
fs.writeFileSync(path.join(DATA, 'queries.log.2'), 'x'.repeat(400));
fs.writeFileSync(path.join(DATA, 'queries.log'), 'x'.repeat(400));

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
function ask(name) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const q = dnsPacket.encode({ type: 'query', id: Math.floor(Math.random() * 65535), flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: 'A', name }] });
    const timer = setTimeout(() => { sock.close(); reject(new Error('timeout ' + name)); }, 3000);
    sock.on('message', m => { clearTimeout(timer); sock.close(); resolve(dnsPacket.decode(m)); });
    sock.send(q, DNS_PORT, '127.0.0.1');
  });
}

(async () => {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { try { await get('/api/whoami'); up = true; } catch { await new Promise(r => setTimeout(r, 250)); } }
  if (!up) { console.log('  server did not start\n' + log); child.kill(); fake.close(); process.exit(1); }

  let answered = 0;
  for (let wave = 0; wave < 3; wave++) {
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => ask(`h${wave * 50 + i}.rotate.test`).catch(e => ({ error: e.message }))));
    answered += results.filter(r => !r.error).length;
  }
  await new Promise(r => setTimeout(r, 1500));
  const stats = await get('/api/stats').catch(() => ({}));
  const ok = answered === 150 && !/\[fatal\] uncaught/.test(log) && stats.workers === 2;
  console.log(`  answered ${answered}/150, workers=${stats.workers}, fatal=${/\[fatal\] uncaught/.test(log)}`);
  if (!ok) console.log(log.slice(-1000));
  console.log(ok ? '  PASS' : '  FAIL');
  child.kill();
  fake.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})();
