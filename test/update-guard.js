'use strict';
/* Regression coverage for the local IPv6 rewrite/cache-target patch guard: a console
 * update or rollback whose files lack the local markers must be refused before any
 * backup, file replacement, update journal write or restart. The GitHub download is
 * replaced by a preload https.get mock so the real /api/update/check/apply/rollback
 * handlers run without network access. */
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-update-guard-'));
const runtime = path.join(tmp, 'app');
const data = path.join(tmp, 'data');
const configPath = path.join(tmp, 'config.json');
const preloadPath = path.join(tmp, 'mock-https.js');
const stockServerPath = path.join(tmp, 'stock-server.js');
const stockUiPath = path.join(tmp, 'stock-index.html');
const WEB_PORT = 5399, DNS_PORT = 1069, BLOCK_PORT = 18069, FAKE_PORT = 15419;
const TOKEN = 'update-guard-token-0123456789';

fs.mkdirSync(path.join(runtime, 'public'), { recursive: true });
fs.mkdirSync(data, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(runtime, 'server.js'));
fs.copyFileSync(path.join(ROOT, 'public', 'index.html'), path.join(runtime, 'public', 'index.html'));

const stockServer = '// stock upstream server.js without local patches\n';
const stockUi = '<!doctype html>\n<html><body>stock console</body></html>\n';
fs.writeFileSync(stockServerPath, stockServer);
fs.writeFileSync(stockUiPath, stockUi);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sums = sha(Buffer.from(stockServer)) + '  server.js\n' + sha(Buffer.from(stockUi)) + '  public/index.html\n';
const release = [{
  tag_name: 'v99.0.0',
  html_url: 'https://github.com/WuskieFTW1113/stellardns/releases/tag/v99.0.0',
  published_at: '2026-12-26T00:00:00Z', prerelease: false, draft: false, body: 'fixture release'
}];
fs.writeFileSync(preloadPath, `'use strict';
const fs = require('fs');
const { EventEmitter } = require('events');
const https = require('https');
const originalGet = https.get.bind(https);
const stockServerPath = ${JSON.stringify(stockServerPath)};
const stockUiPath = ${JSON.stringify(stockUiPath)};
const release = ${JSON.stringify(release)};
const sums = ${JSON.stringify(sums)};
function reply(cb, status, body) {
  const req = new EventEmitter();
  req.destroy = () => {};
  const res = new EventEmitter();
  res.statusCode = status;
  res.headers = {};
  res.resume = () => {};
  process.nextTick(() => {
    if (cb) cb(res);
    if (body && body.length) res.emit('data', body);
    res.emit('end');
  });
  return req;
}
https.get = function (url, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  const u = new URL(String(url));
  if (u.hostname === 'api.github.com') {
    return reply(cb, 200, Buffer.from(JSON.stringify(release)));
  }
  if (u.hostname === 'raw.githubusercontent.com') {
    const prefix = '/WuskieFTW1113/stellardns/v99.0.0';
    if (u.pathname === prefix + '/server.js') return reply(cb, 200, fs.readFileSync(stockServerPath));
    if (u.pathname === prefix + '/public/index.html') return reply(cb, 200, fs.readFileSync(stockUiPath));
    if (u.pathname === prefix + '/SHA256SUMS') return reply(cb, 200, Buffer.from(sums));
    return reply(cb, 404, Buffer.alloc(0));
  }
  return originalGet(url, options, cb);
};
`);

fs.writeFileSync(configPath, JSON.stringify({
  dns: { host: '127.0.0.1', host6: false, port: DNS_PORT, tcp: false, ednsUdpSize: 1232 },
  web: { host: '127.0.0.1', port: WEB_PORT, apiToken: TOKEN },
  upstreams: [{ name: 'fake', address: '127.0.0.1', port: FAKE_PORT }],
  workers: 1, dot: false, doh: false, blockPagePort: BLOCK_PORT,
  cache: { maxEntries: 2000, maxHeapMB: 64, minTtl: 1, maxTtl: 3600, negMaxTtl: 60, serveStale: true, serveStaleMaxAge: 3600, prefetch: false, prefetchWindow: 5, snapshotIntervalSec: 300 },
  log: { ringSize: 100, file: false, maxFileBytes: 1048576, keepFiles: 1 },
  blocklists: [], blockAllowlist: [], blockedResponse: 'nxdomain',
  localRecords: [], internalZones: [], categories: {},
  defaultCacheTarget: '192.0.2.10', defaultCacheTarget6: '2001:db8::10',
  clientAcl: [], rateLimitPerClientQps: 0, subnetPolicies: [], conditionalForwarders: [], reverseForwarders: [],
  dnssec: 'passthrough', rebindingProtection: true, dnsCookies: false, caseRandomization: false,
  hedge: true, hedgeDelayMs: 60, blocklistRefreshHours: 24,
  update: { channel: 'stable', repo: 'WuskieFTW1113/stellardns', autoCheck: false, checkIntervalHours: 6 }
}, null, 2));

const request = (method, p, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: WEB_PORT, path: p, method,
    headers: { 'x-api-token': TOKEN, 'content-type': 'application/json' }, timeout: 10000 }, res => {
    let b = '';
    res.on('data', c => { b += c; });
    res.on('end', () => {
      let json = null;
      try { json = JSON.parse(b); } catch {}
      resolve({ status: res.statusCode, body: b, json });
    });
  });
  req.on('error', reject);
  req.on('timeout', () => req.destroy(new Error(`timeout ${p}`)));
  if (body !== undefined) req.write(JSON.stringify(body));
  req.end();
});
const fileSha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

async function main() {
  const child = spawn(process.execPath, ['--require', preloadPath, path.join(runtime, 'server.js')], {
    cwd: runtime,
    env: { ...process.env, STELLARDNS_CONFIG: configPath, STELLARDNS_DATA: data, NODE_PATH: path.join(ROOT, 'node_modules'), NODE_ENV: 'test' },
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
  const cleanup = async () => {
    await stopChild();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  };
  let checks = 0, fails = 0;
  const check = (name, ok, detail) => {
    checks++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
    if (!ok) fails++;
  };

  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      try { const v = await request('GET', '/api/version'); up = v.status === 200; } catch { await new Promise(r => setTimeout(r, 250)); }
    }
    if (!up) throw new Error('server did not start: ' + log.slice(-800));
    const ver0 = await request('GET', '/api/version');
    const pid = ver0.json && ver0.json.pid;

    const checked = await request('POST', '/api/update/check', {});
    const avail = checked.json && checked.json.available;
    check('check sees mocked release v99.0.0',
      checked.status === 200 && avail && avail.version === '99.0.0' && avail.newer === true,
      JSON.stringify(avail && { version: avail.version, newer: avail.newer }));

    const liveServer = path.join(runtime, 'server.js');
    const liveUi = path.join(runtime, 'public', 'index.html');
    const before = { server: fileSha(liveServer), ui: fileSha(liveUi) };
    const backupDir = path.join(data, 'update', 'backup-26.0.1');
    const journal = path.join(data, 'update', 'last.json');

    const applied = await request('POST', '/api/update/apply', { confirm: 'update', version: '99.0.0' });
    const err = String((applied.json && applied.json.error) || '');
    check('apply refuses release without local patches',
      applied.status === 400 && /update blocked/.test(err) &&
      /server\.js lacks the local IPv6 rewrite\/cache-target changes/.test(err) &&
      /index\.html lacks the local IPv6 rewrite\/cache-target changes/.test(err), err || applied.body);
    check('apply guard leaves live files untouched',
      fileSha(liveServer) === before.server && fileSha(liveUi) === before.ui);
    check('apply guard writes no backup or update journal',
      !fs.existsSync(backupDir) && !fs.existsSync(journal));
    check('apply guard does not write .new files',
      !fs.existsSync(liveServer + '.new') && !fs.existsSync(liveUi + '.new'));
    await new Promise(r => setTimeout(r, 800));
    const ver1 = await request('GET', '/api/version');
    check('apply guard does not restart the server', ver1.status === 200 && ver1.json && ver1.json.pid === pid);

    fs.mkdirSync(path.join(backupDir, 'public'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'server.js'), stockServer);
    fs.writeFileSync(path.join(backupDir, 'public', 'index.html'), stockUi);
    fs.writeFileSync(journal, JSON.stringify({ from: '26.0.0', to: '26.0.1', tag: 'v26.0.1', at: Date.now(), backup: backupDir }));

    const rolled = await request('POST', '/api/update/rollback', {});
    const rerr = String((rolled.json && rolled.json.error) || '');
    check('rollback refuses backup without local patches',
      rolled.status === 400 && /rollback blocked/.test(rerr) &&
      /server\.js lacks the local IPv6 rewrite\/cache-target changes/.test(rerr) &&
      /index\.html lacks the local IPv6 rewrite\/cache-target changes/.test(rerr), rerr || rolled.body);
    check('rollback guard leaves live files and journal untouched',
      fileSha(liveServer) === before.server && fileSha(liveUi) === before.ui && fs.existsSync(journal));
    await new Promise(r => setTimeout(r, 800));
    const ver2 = await request('GET', '/api/version');
    check('rollback guard does not restart the server', ver2.status === 200 && ver2.json && ver2.json.pid === pid);
  } catch (e) {
    fails++;
    console.error('  FAIL  ' + e.message);
    console.error(log.split('\n').slice(-8).join('\n'));
  } finally {
    await cleanup();
  }
  console.log(`\n  ${checks - fails} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
