# StellarDNS v26.0.2 — Sirius patch 2

A server-only follow-up to v26.0.1. The Windows client is unchanged and remains 26.0.0.
No config changes are required.

## Blocklist retry and last-good fallback

Remote blocklist updates now make up to three attempts (two retries with a short backoff) before
keeping the last good list. A transient timeout no longer drops the active blocklist.

## Multi-worker log rotation

Query-log rotation now runs under a lock directory and re-checks the file size before rotating.
Two workers can no longer rename the same files at once and crash with ENOENT on restart.
Rotation failures are logged instead of thrown.

## Block page validation and PTR records

- `blockPageIP` is validated as IPv4 in `POST /api/settings` and ignored in the block-answer
  path when a hand-edited or restored config contains an invalid value. A bad address can no
  longer make DNS packet encoding throw on every blocked A query.
- The shipped configs keep the local PTR record for the resolver's private address
  (`10.9.168.192.in-addr.arpa`) and now point it at the renamed AD domain
  `stellardns.ad.stellarhomelab.net`. The local record answers directly; the reverse
  forwarder is never queried.

## IPv6 rewrite UI and cache-target defaults

- The console's LANCache rewrites view restores the v24.1 IPv6 controls: per-category
  `target6` input, default IPv4/IPv6 editors for new categories, IPv6 fields on the new
  category and uklans import dialogs, and save error handling.
- `defaultCacheTarget` and `defaultCacheTarget6` set the addresses used for categories created
  later (console add, move-domain, uklans import). Whitespace is trimmed, an empty or
  whitespace-only value clears a default, and invalid addresses return HTTP 400.
  `/api/import-uklans` accepts `defaultTarget`/`defaultTarget6` with the same checks.
- The console updater and rollback now refuse any staged release or backup that lacks the
  local IPv6 rewrite and cache-target markers, so a console update cannot overwrite them.
  The console reports why the update or rollback was blocked. A rollback backup made by
  v26.0.1 (or any stock build before 26.0.2) lacks these markers, so console rollback to it is
  refused. To downgrade after updating, reinstall the v26.0.1 release.

## Verification

| Check | Result |
|---|---|
| `node --check server.js` | pass |
| `node test/smoke.js` | 34 passed, 0 failed |
| `node test/fastpath.js` | 10 passed, 0 failed |
| `node test/sinkhole.js` | 11 passed, 0 failed |
| `node test/cache-targets.js` | 16 passed, 0 failed |
| `node test/ptr-record.js` | pass |
| `node test/blocklist-retry.js` | pass |
| `node test/cache-ttl.js` | pass |
| `node test/log-rotate.js` | pass on Linux (2 workers, 150/150 queries) |
| `node test/update-guard.js` | 9 passed, 0 failed |
| `node test/simulate.js` | 5 passed, 0 failed |
| `node test/snapshot-https.js` | 6 passed, 0 failed |
| `node test/servfail-log.js` | pass |
| `node test/payload.js` | pass |

The suites ran on Node 24.10.0 on Windows; `log-rotate.js` skips there because multi-worker
shared UDP sockets need Linux, so it was also run on the resolver host with Node 18.20.4.

## Linux installer

```
stellardns-install.sh
size    403037 bytes
sha256  93337647cd3f7530cbf8cd823bff4256f78ab8c0fe382fecebe564d592652455
build   20261228-072432
payload 1a122228b3e84edbecc0795eb0f0d72f11a3fd414c5f30b6b6212d705a4cb405
```

Built with `install/build.sh` from the v26.0.2 tree. `sh stellardns-install.sh --version` reports
`stellardns 26.0.2 (build 20261228-072432)`, and `--check` verifies the payload checksum. The
extracted payload contains 88 files, with `package.json`, `package-lock.json` and `APP_VERSION`
at 26.0.2, a byte-identical `public/index.html`, and the local IPv6 rewrite markers in
`server.js` and the console. The installer was not run to completion here; only its self-check
and payload extraction were performed.

## Windows artifact

```
StellarDNS-26.0.0-x64.msi
size    85,958,545 bytes
sha256  43B936ABE4564895732808A79324FABB53413841FB827199E7522B35470D59E5
```

The Windows client did not change in this server patch, so the release bundle includes the
existing, unchanged MSI. The MSI is unsigned and still triggers the usual SmartScreen prompt.
No service is installed and the installer itself does not change DNS.
