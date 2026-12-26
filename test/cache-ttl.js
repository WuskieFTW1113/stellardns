'use strict';
/* Regression: a cache hit must return the TTL the entry has left, not replay the original
 * upstream TTL. Also checks that flushing removes the snapshot and the next query goes
 * back to the upstream. */
const path = require('path');
const fs = require('fs');
const dgram = require('dgram');
const http = require('http');
const { spawn } = require('child_process');
const dnsPacket = require('dns-packet');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, '.cache-ttl-data');
const DNS_PORT = 1060, WEB_PORT = 5390, FAKE_PORT = 15360;
const TOKEN = 'ttl-token-0123456789abcdef';
const QNAME = 'ttl.example.test';

let upstreamQueries = 0;
const fake = dgram.createSocket('udp4');
fake.on('message', (msg, rinfo) => {
  upstreamQueries++;
  let q; try { q = dnsPacket.decode(msg); } catch { return; }
  const question = q.questions[0];
  const answers = [{ name: question.name, type: 'A', ttl: 30, class: 'IN', data: '1.2.3.4' }];
  const out = dnsPacket.encode({
    type: 'response', id: q.id,
    flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE,
    questions: q.questions, answers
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
  workers: 1, dot: false, doh: false,
  cache: { maxEntries: 100, maxHeapMB: 32, minTtl: 1, maxTtl: 3600, negMaxTtl: 60, serveStale: false, serveStaleMaxAge: 60, prefetch: false, prefetchWindow: 5, snapshotIntervalSec: 1 },
  log: { ringSize: 50, file: false, maxFileBytes: 1048576, keepFiles: 1 },
  blocklists: [], blockAllowlist: [], blockedResponse: 'nxdomain',
  localRecords: [], internalZones: [], categories: {},
  clientAcl: [], rateLimitPerClientQps: 0, conditionalForwarders: [], reverseForwarders: [],
  internalFallback: false,
  dnssec: 'passthrough', rebindingProtection: true, dnsCookies: false, caseRandomization: false,
  blocklistRefreshHours: 24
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
const flush = () => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: WEB_PORT, path: '/api/flush', method: 'POST', headers: { 'x-api-token': TOKEN }, timeout: 3000 }, res => {
    let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve({}); } });
  });
  req.on('error', reject);
  req.end();
});
const ask = () => new Promise((resolve, reject) => {
  const sock = dgram.createSocket('udp4');
  const q = dnsPacket.encode({ type: 'query', id: 0x5353, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: 'A', name: QNAME }] });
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
  if (!up) { console.log('  server did not start\n' + log); child.kill(); fake.close(); process.exit(1); }

  const first = await ask();
  const ttl1 = (first.answers || [])[0]?.ttl;
  check('first answer carries the upstream TTL', ttl1 === 30, `ttl=${ttl1}`);
  check('first query reached the upstream', upstreamQueries === 1, `upstream=${upstreamQueries}`);

  await new Promise(r => setTimeout(r, 2200));
  const second = await ask();
  const ttl2 = (second.answers || [])[0]?.ttl;
  const stats = await get('/api/stats');
  check('second query was served from cache', upstreamQueries === 1 && stats.stats.cacheHits >= 1,
    `upstream=${upstreamQueries} hits=${stats.stats && stats.stats.cacheHits}`);
  check('cache hit TTL aged down instead of replaying 30', ttl2 <= 28 && ttl2 >= 20, `ttl=${ttl2}`);

  const snap = path.join(DATA, 'cache.snapshot.json');
  for (let i = 0; i < 20 && !fs.existsSync(snap); i++) await new Promise(r => setTimeout(r, 150));
  check('snapshot was written', fs.existsSync(snap));

  const flushed = await flush();
  check('flush clears the cache', flushed.flushed >= 1, JSON.stringify(flushed));
  const snapAfter = fs.existsSync(snap) ? fs.readFileSync(snap, 'utf8') : '';
  check('flush removes the entry from disk snapshot', snapAfter === '' || snapAfter === '[]', snapAfter.slice(0, 40));

  const third = await ask();
  check('query after flush goes back to the upstream', upstreamQueries === 2 && (third.answers || [])[0]?.ttl === 30,
    `upstream=${upstreamQueries} ttl=${(third.answers || [])[0]?.ttl}`);

  child.kill();
  fake.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log(failed ? `\n  ${failed} failed` : '\n  all passed');
  process.exit(failed ? 1 : 0);
})();
