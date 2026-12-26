'use strict';
/* Regression: the local PTR record for the resolver's own private address must answer
 * directly and never reach the reverse forwarder. Also checks that both shipped config
 * files carry the record, so a reinstall from this tree cannot drop it. */
const path = require('path');
const fs = require('fs');
const dgram = require('dgram');
const http = require('http');
const { spawn } = require('child_process');
const dnsPacket = require('dns-packet');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, '.ptr-record-data');
const DNS_PORT = 1058, WEB_PORT = 5388, REV_PORT = 15358;
const TOKEN = 'ptr-token-0123456789abcdef';
const QNAME = '10.9.168.192.in-addr.arpa';
const PTR_NAME = 'stellardns.ad.stellarhomelab.net';

function findPtr(file) {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  return (cfg.localRecords || []).find(r =>
    String(r.name || '').toLowerCase() === QNAME && String(r.type || '').toUpperCase() === 'PTR');
}

let failed = 0;
function check(label, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
}

const examplePtr = findPtr('config.example.json');
const shippedPtr = findPtr('config.json');
check('config.example.json carries the PTR record', !!examplePtr && examplePtr.data === PTR_NAME,
  examplePtr ? examplePtr.data : 'missing');
check('config.json carries the PTR record', !!shippedPtr && shippedPtr.data === PTR_NAME,
  shippedPtr ? shippedPtr.data : 'missing');
if (failed) process.exit(1);

// A reverse forwarder that would give a wrong answer if the PTR record failed to match.
let revQueries = 0;
const rev = dgram.createSocket('udp4');
rev.on('message', (msg, rinfo) => {
  revQueries++;
  let q; try { q = dnsPacket.decode(msg); } catch { return; }
  const question = q.questions[0];
  const answers = question.type === 'PTR'
    ? [{ name: question.name, type: 'PTR', ttl: 60, class: 'IN', data: 'wrong.internal' }]
    : [];
  const out = dnsPacket.encode({
    type: 'response', id: q.id,
    flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE,
    questions: q.questions, answers
  });
  rev.send(out, rinfo.port, rinfo.address);
});
rev.bind(REV_PORT, '127.0.0.1');

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  dns: { host: '127.0.0.1', host6: false, port: DNS_PORT, tcp: false, ednsUdpSize: 1232 },
  web: { host: '127.0.0.1', port: WEB_PORT, apiToken: TOKEN },
  upstreams: [{ name: 'blackhole', address: '127.0.0.1', port: 9 }],
  workers: 1, dot: false, doh: false,
  cache: { maxEntries: 100, maxHeapMB: 32, minTtl: 1, maxTtl: 3600, negMaxTtl: 60, serveStale: false, serveStaleMaxAge: 60, prefetch: false, prefetchWindow: 5, snapshotIntervalSec: 300 },
  log: { ringSize: 50, file: false, maxFileBytes: 1048576, keepFiles: 1 },
  blocklists: [], blockAllowlist: [], blockedResponse: 'nxdomain',
  localRecords: [shippedPtr], internalZones: [], categories: {},
  clientAcl: [], rateLimitPerClientQps: 0, conditionalForwarders: [],
  reverseForwarders: [{ name: 'rev', address: '127.0.0.1', port: REV_PORT }],
  internalFallback: false, internalTtlCap: 30,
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
const ask = () => new Promise((resolve, reject) => {
  const sock = dgram.createSocket('udp4');
  const q = dnsPacket.encode({ type: 'query', id: 0x5151, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: 'PTR', name: QNAME }] });
  const timer = setTimeout(() => { sock.close(); reject(new Error('no response (timeout)')); }, 3000);
  sock.on('message', m => { clearTimeout(timer); sock.close(); resolve(dnsPacket.decode(m)); });
  sock.send(q, DNS_PORT, '127.0.0.1');
});

(async () => {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { try { await get('/api/whoami'); up = true; } catch { await new Promise(r => setTimeout(r, 250)); } }
  if (!up) { console.log('  server did not start\n' + log); child.kill(); rev.close(); process.exit(1); }

  const resp = await ask().catch(e => ({ error: e.message }));
  const answer = !resp.error && (resp.answers || [])[0];
  check('private PTR answers NOERROR', !resp.error && (resp.flags & 0xf) === 0, resp.error || `rcode=${resp.flags & 0xf}`);
  check('private PTR returns the local name', !!answer && answer.type === 'PTR' && answer.data === PTR_NAME,
    answer ? `${answer.type} ${answer.data}` : 'no answer');
  check('private PTR TTL is clamped to the internal cap', !!answer && answer.ttl <= 30, answer ? `ttl=${answer.ttl}` : 'no answer');
  check('reverse forwarder was never queried', revQueries === 0, `queries=${revQueries}`);

  child.kill();
  rev.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log(failed ? `\n  ${failed} failed` : '\n  all passed');
  process.exit(failed ? 1 : 0);
})();
