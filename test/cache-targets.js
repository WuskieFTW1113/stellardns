'use strict';
/* Regression coverage for the local default rewrite-target modifications carried over
 * from v24.1: new categories (direct, move-domain) inherit defaultCacheTarget and
 * defaultCacheTarget6, and every write path validates and trims those defaults. */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, '.cache-targets-data');
const CONFIG = path.join(DATA, 'config.json');
const DNS_PORT = 1064, WEB_PORT = 5394, BLOCK_PORT = 18064, FAKE_PORT = 15404;
const TOKEN = 'cache-targets-token-0123456789';

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(CONFIG, JSON.stringify({
  dns: { host: '127.0.0.1', host6: false, port: DNS_PORT, tcp: false, ednsUdpSize: 1232 },
  web: { host: '127.0.0.1', port: WEB_PORT, apiToken: TOKEN },
  upstreams: [{ name: 'fake', address: '127.0.0.1', port: FAKE_PORT }],
  workers: 1, dot: false, doh: false, blockPagePort: BLOCK_PORT,
  cache: { maxEntries: 2000, maxHeapMB: 64, minTtl: 1, maxTtl: 3600, negMaxTtl: 60, serveStale: true, serveStaleMaxAge: 3600, prefetch: false, prefetchWindow: 5, snapshotIntervalSec: 300 },
  log: { ringSize: 100, file: false, maxFileBytes: 1048576, keepFiles: 1 },
  blocklists: [], blockAllowlist: [], blockedResponse: 'nxdomain',
  localRecords: [], internalZones: [], categories: {},
  defaultCacheTarget: ' 192.0.2.10 ', defaultCacheTarget6: ' 2001:db8::10 ',
  clientAcl: [], rateLimitPerClientQps: 0, subnetPolicies: [], conditionalForwarders: [], reverseForwarders: [],
  dnssec: 'passthrough', rebindingProtection: true, dnsCookies: false, caseRandomization: false,
  hedge: true, hedgeDelayMs: 60, blocklistRefreshHours: 24
}, null, 2));

const request = (method, p, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: WEB_PORT, path: p, method,
    headers: { 'x-api-token': TOKEN, 'content-type': 'application/json' }, timeout: 5000 }, res => {
    let b = '';
    res.on('data', c => { b += c; });
    res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(new Error(`${p}: ${b.slice(0, 120)}`)); } });
  });
  req.on('error', reject);
  req.on('timeout', () => req.destroy(new Error(`timeout ${p}`)));
  if (body !== undefined) req.write(JSON.stringify(body));
  req.end();
});
const get = (p) => request('GET', p);
const post = (p, body = {}) => request('POST', p, body);
const diskDefaults = () => {
  const c = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  return { v4: c.defaultCacheTarget, v6: c.defaultCacheTarget6 };
};

async function main() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...process.env, STELLARDNS_CONFIG: CONFIG, STELLARDNS_DATA: DATA, NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  const stopChild = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    let timer;
    const done = () => { if (timer) clearTimeout(timer); resolve(); };
    child.once('exit', done);
    try { child.kill('SIGTERM'); } catch { done(); return; }
    timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
  });
  const fail = async (m) => {
    console.error('  FAIL  ' + m);
    console.error(log.split('\n').slice(-8).join('\n'));
    await stopChild();
    process.exit(1);
  };

  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    try { await get('/api/whoami'); up = true; } catch { await new Promise(r => setTimeout(r, 250)); }
  }
  if (!up) return fail('server did not start');

  let checks = 0, fails = 0;
  const check = (name, ok, detail) => {
    checks++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
    if (!ok) fails++;
  };

  // 1) loadConfig trims the defaults before persisting them.
  const s0 = await get('/api/stats');
  const d0 = diskDefaults();
  check('load trims default targets',
    s0.config.defaultCacheTarget === '192.0.2.10' && s0.config.defaultCacheTarget6 === '2001:db8::10' &&
    d0.v4 === '192.0.2.10' && d0.v6 === '2001:db8::10',
    `${s0.config.defaultCacheTarget} / ${s0.config.defaultCacheTarget6}`);

  // 2) settings validation rejects bad literals and keeps the saved defaults.
  const bad4 = await post('/api/settings', { defaultCacheTarget: 'cache.example.com' });
  const bad6 = await post('/api/settings', { defaultCacheTarget6: '192.0.2.11' });
  const s1 = await get('/api/stats');
  check('bad defaultCacheTarget is rejected', /defaultCacheTarget must be a valid IPv4 address/.test(bad4.error || ''), JSON.stringify(bad4));
  check('bad defaultCacheTarget6 is rejected', /defaultCacheTarget6 must be a valid IPv6 address/.test(bad6.error || ''), JSON.stringify(bad6));
  check('rejected settings leave defaults untouched',
    s1.config.defaultCacheTarget === '192.0.2.10' && s1.config.defaultCacheTarget6 === '2001:db8::10');

  // 3) settings accepts and trims new defaults, persisted to disk.
  const saved = await post('/api/settings', { defaultCacheTarget: ' 192.0.2.20 ', defaultCacheTarget6: ' 2001:db8::20 ' });
  const s2 = await get('/api/stats');
  const d2 = diskDefaults();
  check('settings saves trimmed default targets',
    saved.ok === true && s2.config.defaultCacheTarget === '192.0.2.20' && s2.config.defaultCacheTarget6 === '2001:db8::20' &&
    d2.v4 === '192.0.2.20' && d2.v6 === '2001:db8::20',
    `${s2.config.defaultCacheTarget} / ${s2.config.defaultCacheTarget6}`);

  // 4) a new category inherits both defaults.
  const newCat = await post('/api/category', { category: 'auto' });
  const full1 = await get('/api/category/full');
  check('new category inherits default targets',
    newCat.target === '192.0.2.20' && newCat.target6 === '2001:db8::20' &&
    full1.auto && full1.auto.target === '192.0.2.20' && full1.auto.target6 === '2001:db8::20',
    `${newCat.target} / ${newCat.target6}`);

  // 5) explicit category targets are validated, and a rejected request creates nothing.
  const badCat = await post('/api/category', { category: 'bad', target: 'not-an-ip' });
  const badCat6 = await post('/api/category', { category: 'bad6', target6: '192.0.2.99' });
  const full2 = await get('/api/category/full');
  check('category rejects invalid target', /target must be empty or an IPv4 address/.test(badCat.error || ''), JSON.stringify(badCat));
  check('category rejects invalid target6', /target6 must be empty or an IPv6 address/.test(badCat6.error || ''), JSON.stringify(badCat6));
  check('rejected categories are not created', !full2.bad && !full2.bad6);

  // 6) explicit targets are trimmed; domains update keeps omitted targets.
  const trimCat = await post('/api/category', { category: 'trimmed', target: ' 192.0.2.30 ', target6: ' 2001:db8::30 ', domains: ['CDN.Example.COM'] });
  const autoWithDomain = await post('/api/category', { category: 'auto', domains: ['cdn.example.com'] });
  check('explicit category targets are trimmed',
    trimCat.target === '192.0.2.30' && trimCat.target6 === '2001:db8::30' && trimCat.domains[0] === 'cdn.example.com',
    `${trimCat.target} / ${trimCat.target6}`);
  check('domain update keeps inherited targets',
    autoWithDomain.target === '192.0.2.20' && autoWithDomain.target6 === '2001:db8::20' && autoWithDomain.domains.includes('cdn.example.com'));

  // 7) move-domain creates the destination category with both defaults and moves the domain.
  const moved = await post('/api/category/move-domain', { domain: 'cdn.example.com', from: 'auto', to: 'moved' });
  const full3 = await get('/api/category/full');
  check('move-domain creates category with default targets',
    moved.moved === 'cdn.example.com' && full3.moved &&
    full3.moved.target === '192.0.2.20' && full3.moved.target6 === '2001:db8::20' &&
    full3.moved.domains.includes('cdn.example.com') && !full3.auto.domains.includes('cdn.example.com'),
    full3.moved ? `${full3.moved.target} / ${full3.moved.target6}` : JSON.stringify(moved));

  // 8) import-uklans rejects invalid defaults before attempting any download.
  const t0 = Date.now();
  const imp4 = await post('/api/import-uklans', { defaultTarget: 'cache.example.com' });
  const imp6 = await post('/api/import-uklans', { defaultTarget6: '192.0.2.55' });
  const impMs = Date.now() - t0;
  const s3 = await get('/api/stats');
  check('import-uklans rejects invalid defaultTarget', /defaultTarget must be an IPv4 address/.test(imp4.error || ''), JSON.stringify(imp4));
  check('import-uklans rejects invalid defaultTarget6', /defaultTarget6 must be an IPv6 address/.test(imp6.error || ''), JSON.stringify(imp6));
  check('rejected import leaves defaults untouched',
    s3.config.defaultCacheTarget === '192.0.2.20' && s3.config.defaultCacheTarget6 === '2001:db8::20' && impMs < 1000,
    `${impMs}ms`);

  // 9) defaults can be cleared, and later categories get empty targets.
  const cleared = await post('/api/settings', { defaultCacheTarget: ' ', defaultCacheTarget6: '' });
  const clearedCat = await post('/api/category', { category: 'cleared' });
  const d4 = diskDefaults();
  check('defaults can be cleared',
    cleared.ok === true && clearedCat.target === '' && clearedCat.target6 === '' && d4.v4 === '' && d4.v6 === '',
    `${JSON.stringify(d4)} ${JSON.stringify({ target: clearedCat.target, target6: clearedCat.target6 })}`);

  await stopChild();
  console.log(`\n  ${checks - fails} passed, ${fails} failed`);
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit(fails ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
