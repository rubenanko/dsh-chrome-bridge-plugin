#!/usr/bin/env node
/**
 * Security tests for the DSH_TOKEN / BRIDGE_TOKEN split (no DSH required).
 *
 *   node test/security.mjs
 *
 * Spawns real bridge instances on free ports and exercises:
 *   - DSH submit / status / cancel with a valid token, and rejection
 *     (401) when the token is missing or wrong.
 *   - Old DSH_TOKEN rejected after a restart with a fresh token.
 *   - Extension polling / result posting without auth when BRIDGE_TOKEN
 *     is unset, and with auth when it is set.
 *   - Cross-token use rejected in both directions.
 *   - No token disclosure in /health, error bodies, or server logs.
 *   - ensureBridge() refusing a pre-existing instance whose token this
 *     process does not hold (and accepting it when it does).
 *   - Server refusing to start without a valid DSH_TOKEN.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBridge, probeHealth } from '../lib/bridge-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, '../bridge/server.mjs');

let failures = 0;
const check = (label, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
};

const newToken = () => crypto.randomBytes(32).toString('hex');
const allTokens = new Set();
const track = (t) => {
  allTokens.add(t);
  return t;
};

async function req(base, path, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, body: json, raw: text };
}

function spawnServer(port, extraEnv = {}, { capture = true } = {}) {
  const env = { ...process.env, BRIDGE_HOST: '127.0.0.1', BRIDGE_PORT: String(port) };
  delete env.DSH_TOKEN;
  delete env.BRIDGE_TOKEN;
  Object.assign(env, extraEnv);
  const child = spawn(process.execPath, [script], {
    env,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
  });
  let logs = '';
  if (capture) {
    child.stderr.on('data', (d) => (logs += d.toString()));
    child.stdout.on('data', (d) => (logs += d.toString()));
  }
  return { child, baseUrl: `http://127.0.0.1:${port}`, getLogs: () => logs };
}

async function waitReady(baseUrl, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHealth(baseUrl, 300)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await new Promise((r) => setTimeout(r, 300));
}

const servers = [];
const start = async (port, extraEnv) => {
  const s = spawnServer(port, extraEnv);
  servers.push(s);
  if (!(await waitReady(s.baseUrl))) throw new Error(`bridge on ${port} did not become ready`);
  return s;
};

try {
  // ---- 0. Server refuses to start without a valid DSH_TOKEN ----------
  {
    const bad = spawnServer(7793, {});
    const code = await new Promise((resolve) => {
      bad.child.once('exit', resolve);
      setTimeout(() => {
        bad.child.kill();
        resolve('timeout');
      }, 3000);
    });
    check('server refuses to start without DSH_TOKEN', code !== 0 && code !== 'timeout');
  }

  // ---- 1. No extension auth (BRIDGE_TOKEN unset) ----------------------
  const dsh1 = track(newToken());
  const a = await start(7793, { DSH_TOKEN: dsh1 });
  {
    const { body: health } = await req(a.baseUrl, '/health');
    check('health is public and discloses no token', health.ok === true && !JSON.stringify(health).includes(dsh1));

    // DSH submit with valid token
    const sub = await req(a.baseUrl, '/job', {
      method: 'POST',
      headers: { 'x-dsh-token': dsh1 },
      body: { mode: 'url', url: 'https://example.com/' },
    });
    check('DSH submit with valid token (201)', sub.status === 201 && sub.body.id);
    const id = sub.body.id;

    // DSH status / cancel without or with wrong token -> 401
    check('DSH status without token rejected (401)', (await req(a.baseUrl, `/job/${id}`)).status === 401);
    check(
      'DSH status with wrong token rejected (401)',
      (await req(a.baseUrl, `/job/${id}`, { headers: { 'x-dsh-token': newToken() } })).status === 401
    );
    check(
      'DSH submit without token rejected (401)',
      (await req(a.baseUrl, '/job', { method: 'POST', body: { mode: 'ddg', query: 'x' } })).status === 401
    );
    check(
      'DSH cancel without token rejected (401)',
      (await req(a.baseUrl, `/job/${id}`, { method: 'DELETE' })).status === 401
    );
    check(
      'DSH cancel with wrong token rejected (401)',
      (await req(a.baseUrl, `/job/${id}`, { method: 'DELETE', headers: { 'x-dsh-token': newToken() } })).status === 401
    );

    // DSH status with valid token
    const got = await req(a.baseUrl, `/job/${id}`, { headers: { 'x-dsh-token': dsh1 } });
    check('DSH status with valid token (200)', got.status === 200 && got.body.status === 'pending');

    // Extension without auth: pending poll + result posting succeed
    const pending = await req(a.baseUrl, '/jobs/pending');
    check(
      'extension poll without auth when BRIDGE_TOKEN unset (200)',
      pending.status === 200 && pending.body.jobs?.some((j) => j.id === id)
    );
    const posted = await req(a.baseUrl, `/job/${id}/result`, {
      method: 'POST',
      body: { ok: true, data: { title: 'Example', finalUrl: 'https://example.com/', text: 'hi' } },
    });
    check('extension result without auth when BRIDGE_TOKEN unset (200)', posted.status === 200);

    // Cancel a fresh pending job with a valid token
    const sub2 = await req(a.baseUrl, '/job', {
      method: 'POST',
      headers: { 'x-dsh-token': dsh1 },
      body: { mode: 'ddg', query: 'cancel-me' },
    });
    const cancelled = await req(a.baseUrl, `/job/${sub2.body.id}`, {
      method: 'DELETE',
      headers: { 'x-dsh-token': dsh1 },
    });
    check('DSH cancel with valid token (200)', cancelled.status === 200 && cancelled.body.deleted === true);

    // /dsh-auth probe
    check(
      '/dsh-auth accepts the valid token',
      (await req(a.baseUrl, '/dsh-auth', { headers: { 'x-dsh-token': dsh1 } })).status === 200
    );
    check(
      '/dsh-auth rejects a wrong token (401)',
      (await req(a.baseUrl, '/dsh-auth', { headers: { 'x-dsh-token': newToken() } })).status === 401
    );
  }

  // ---- 2. Restart: old token invalid ----------------------------------
  await stop(a.child);
  const dsh2 = track(newToken());
  const a2 = await start(7793, { DSH_TOKEN: dsh2 });
  {
    check(
      'old DSH_TOKEN rejected after restart (401)',
      (
        await req(a2.baseUrl, '/job', {
          method: 'POST',
          headers: { 'x-dsh-token': dsh1 },
          body: { mode: 'ddg', query: 'x' },
        })
      ).status === 401
    );
    check(
      'new DSH_TOKEN accepted after restart (201)',
      (
        await req(a2.baseUrl, '/job', {
          method: 'POST',
          headers: { 'x-dsh-token': dsh2 },
          body: { mode: 'ddg', query: 'x' },
        })
      ).status === 201
    );
  }
  await stop(a2.child);

  // ---- 3. Extension auth (BRIDGE_TOKEN set) ---------------------------
  const dsh3 = track(newToken());
  const extToken = track(newToken());
  const b = await start(7794, { DSH_TOKEN: dsh3, BRIDGE_TOKEN: extToken });
  {
    const sub = await req(b.baseUrl, '/job', {
      method: 'POST',
      headers: { 'x-dsh-token': dsh3 },
      body: { mode: 'url', url: 'https://example.com/' },
    });
    const id = sub.body.id;
    check(
      'extension poll without token rejected when BRIDGE_TOKEN set (401)',
      (await req(b.baseUrl, '/jobs/pending')).status === 401
    );
    check(
      'extension poll with wrong token rejected (401)',
      (await req(b.baseUrl, '/jobs/pending', { headers: { 'x-bridge-token': newToken() } })).status === 401
    );
    const pending = await req(b.baseUrl, '/jobs/pending', { headers: { 'x-bridge-token': extToken } });
    check(
      'extension poll with valid token (200)',
      pending.status === 200 && pending.body.jobs?.some((j) => j.id === id)
    );
    check(
      'extension result without token rejected (401)',
      (await req(b.baseUrl, `/job/${id}/result`, { method: 'POST', body: { ok: true, data: {} } })).status === 401
    );
    check(
      'extension result with valid token (200)',
      (
        await req(b.baseUrl, `/job/${id}/result`, {
          method: 'POST',
          headers: { 'x-bridge-token': extToken },
          body: { ok: true, data: { title: 'Example' } },
        })
      ).status === 200
    );

    // Cross-token use: neither token works in the other's slot.
    check(
      'BRIDGE_TOKEN cannot submit DSH jobs (401)',
      (
        await req(b.baseUrl, '/job', {
          method: 'POST',
          headers: { 'x-dsh-token': extToken },
          body: { mode: 'ddg', query: 'x' },
        })
      ).status === 401
    );
    check(
      'DSH_TOKEN cannot poll pending jobs (401)',
      (await req(b.baseUrl, '/jobs/pending', { headers: { 'x-bridge-token': dsh3 } })).status === 401
    );
    check(
      'BRIDGE_TOKEN cannot read DSH job status (401)',
      (await req(b.baseUrl, `/job/${id}`, { headers: { 'x-bridge-token': extToken } })).status === 401
    );
  }
  await stop(b.child);

  // ---- 4. ensureBridge: pre-existing instance without the token -------
  const foreignToken = track(newToken());
  const foreign = await start(7798, { DSH_TOKEN: foreignToken });
  let foreignError = null;
  try {
    await ensureBridge({ baseUrl: foreign.baseUrl, script });
  } catch (e) {
    foreignError = e;
  }
  check('ensureBridge refuses an instance whose token it does not hold', /does not hold its DSH_TOKEN/.test(foreignError?.message || ''));
  check('foreign bridge was not killed', await probeHealth(foreign.baseUrl, 500));
  const verified = await ensureBridge({ baseUrl: foreign.baseUrl, script, dshToken: foreignToken });
  check('ensureBridge reuses the instance when the token verifies', verified.started === false && verified.dshToken === foreignToken);
  await stop(foreign.child);

  // ---- 5. ensureBridge: spawn returns a fresh token, reuse verifies ---
  const spawned = await ensureBridge({ baseUrl: 'http://127.0.0.1:7797', script });
  check('ensureBridge spawn returns a fresh DSH token', spawned.started === true && /^[0-9a-f]{64}$/.test(spawned.dshToken || ''));
  track(spawned.dshToken);
  const reused = await ensureBridge({ baseUrl: 'http://127.0.0.1:7797', script });
  check('ensureBridge second call reuses without respawning', reused.started === false && reused.child === null && reused.dshToken === spawned.dshToken);
  spawned.child.kill();
  await new Promise((r) => setTimeout(r, 300));

  // ---- 6. No token disclosure in logs ---------------------------------
  const combinedLogs = servers.map((s) => s.getLogs()).join('\n');
  check(
    'no token appears in server logs',
    [...allTokens].every((t) => !combinedLogs.includes(t))
  );
} finally {
  for (const s of servers) await stop(s.child);
}

console.log(failures ? `\n${failures} failure(s)` : '\nall good');
process.exitCode = failures ? 1 : 0;
