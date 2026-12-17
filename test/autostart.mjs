#!/usr/bin/env node
/**
 * Standalone test of ensureBridge() (no DSH required).
 *
 *   node test/autostart.mjs
 *
 * Spawns the real bridge server on a free port, checks idempotence (second
 * call must not spawn again), then kills the child and checks the port frees.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBridge, probeHealth, parseBridgeUrl } from '../lib/bridge-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, '../bridge/server.mjs');
const port = 7792;
const baseUrl = `http://127.0.0.1:${port}`;

let failures = 0;
const check = (label, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
};

console.log(`script: ${script}`);
console.log(`baseUrl: ${baseUrl}\n`);

// 1. cold start
const first = await ensureBridge({ baseUrl, script });
check('cold start spawns a child', first.started && first.child && first.child.pid > 0);
check('bridge answers /health after spawn', await probeHealth(baseUrl));

// 2. idempotence: already up → no second process
const second = await ensureBridge({ baseUrl, script });
check('second call does not spawn', second.started === false && second.child === null);

// 3. remote hosts are refused
try {
  await ensureBridge({ baseUrl: 'http://10.9.8.7:9999', script });
  check('remote bridge refused', false);
} catch (e) {
  check('remote bridge refused', /remote/.test(e.message));
}

// 4. dispose: killing the child frees the port
first.child.kill();
await new Promise((r) => setTimeout(r, 500));
check('port freed after child kill', !(await probeHealth(baseUrl, 500)));

// 5. url parsing sanity
const p = parseBridgeUrl('http://127.0.0.1:7788');
check('parseBridgeUrl', p.host === '127.0.0.1' && p.port === 7788);

console.log(failures ? `\n${failures} failure(s)` : '\nall good');
process.exitCode = failures ? 1 : 0;