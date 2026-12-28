#!/usr/bin/env node
/**
 * DshChromeBridge — local HTTP bridge (zero dependencies).
 *
 * Role: relay search/navigation jobs between the agent (CLI `search.mjs`)
 * and the Chrome extension. The extension polls /jobs/pending, runs the jobs in
 * real tabs of the user's browser, then posts results to /job/:id/result.
 *
 * Environment variables:
 *   BRIDGE_HOST   bind address (default 127.0.0.1 — local only)
 *   BRIDGE_PORT   port (default 7788)
 *   DSH_TOKEN     REQUIRED: 256-bit secret for DSH-only operations
 *                 (submit / status / cancel), sent as X-Dsh-Token. The
 *                 server refuses to start without a valid value (at least
 *                 32 characters). The DSH plugin generates it with
 *                 crypto.randomBytes(32) on every bridge launch and passes
 *                 it through this environment variable only.
 *   BRIDGE_TOKEN  optional shared secret for extension-only operations
 *                 (polling pending jobs / posting results), sent as
 *                 X-Bridge-Token. When set, it is mandatory for those
 *                 routes; when unset, extension routes are open.
 *
 * Run (manual launch — DSH_TOKEN is mandatory):
 *   DSH_TOKEN=$(openssl rand -hex 32) node bridge/server.mjs
 */
import http from 'node:http';
import crypto from 'node:crypto';

const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const PORT = Number(process.env.BRIDGE_PORT || 7788);
// DSH_TOKEN is mandatory: without it, anyone able to reach the port could
// submit jobs and read results. The plugin generates a fresh 256-bit token
// (crypto.randomBytes(32), hex) for every bridge instance and passes it
// through the environment only — never a file, a log, argv, or a response.
const DSH_TOKEN = process.env.DSH_TOKEN || '';
const EXTENSION_TOKEN = process.env.BRIDGE_TOKEN || '';
const MIN_DSH_TOKEN_LENGTH = 32; // hex-encoded 256-bit token is 64 chars

if (DSH_TOKEN.length < MIN_DSH_TOKEN_LENGTH) {
  console.error(
    '[dsh-chrome-bridge] refusing to start: DSH_TOKEN is missing or too short ' +
      `(minimum ${MIN_DSH_TOKEN_LENGTH} characters). Generate one with ` +
      'crypto.randomBytes(32) (hex) and pass it via the DSH_TOKEN environment variable.'
  );
  process.exit(1);
}

const VERSION = '0.1.0';
const MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB (screenshots in base64)
const JOB_TTL_MS = 10 * 60 * 1000; // purge jobs older than 10 min
const CLAIM_STALE_MS = 2 * 60 * 1000; // requeue if the extension never answers
const MAX_HTML_CHARS = 4_000_000;
const MAX_TEXT_CHARS = 1_000_000;
const MAX_SCREENSHOT_CHARS = 16_000_000;

/** @type {Map<string, object>} */
const jobs = new Map();

const now = () => Date.now();

function countBy(status) {
  let n = 0;
  for (const job of jobs.values()) if (job.status === status) n++;
  return n;
}

function createJob(spec) {
  const id = crypto.randomBytes(6).toString('hex');
  jobs.set(id, {
    id,
    spec,
    status: 'pending', // pending | claimed | done | error
    createdAt: now(),
    claimedAt: null,
    result: null,
    error: null,
    message: null,
  });
  return id;
}

function requeueStale() {
  for (const job of jobs.values()) {
    if (job.status === 'claimed' && job.claimedAt && now() - job.claimedAt > CLAIM_STALE_MS) {
      job.status = 'pending';
      job.claimedAt = null;
    }
  }
}

function cleanup() {
  for (const [id, job] of jobs) {
    if (now() - job.createdAt > JOB_TTL_MS) jobs.delete(id);
  }
}
setInterval(cleanup, 60_000);

/** Validates a job spec. Returns null when OK, otherwise an error message. */
function validateSpec(spec) {
  if (!spec || typeof spec !== 'object') return 'invalid job spec';
  if (spec.mode === 'ddg') {
    if (typeof spec.query !== 'string' || !spec.query.trim()) return 'mode "ddg": "query" field is required';
    if (spec.query.length > 500) return 'query: 500 characters max';
  } else if (spec.mode === 'url') {
    if (typeof spec.url !== 'string' || !spec.url.trim()) return 'mode "url": "url" field is required';
    try {
      const u = new URL(spec.url);
      if (!['http:', 'https:'].includes(u.protocol)) return 'only http/https protocols are accepted';
    } catch {
      return 'invalid url';
    }
  } else {
    return 'mode must be "ddg" or "url"';
  }
  if (spec.waitSelector != null && (typeof spec.waitSelector !== 'string' || spec.waitSelector.length > 300)) {
    return 'invalid waitSelector (string of 300 characters max)';
  }
  if (spec.extract != null && !['auto', 'text', 'html'].includes(spec.extract)) {
    return 'extract must be "auto", "text" or "html"';
  }
  if (spec.screenshot != null && typeof spec.screenshot !== 'boolean') return 'screenshot must be a boolean';
  if (spec.timeoutMs != null && (!Number.isInteger(spec.timeoutMs) || spec.timeoutMs < 1000 || spec.timeoutMs > 120000)) {
    return 'timeoutMs must be an integer between 1000 and 120000';
  }
  if (spec.settleMs != null && (!Number.isInteger(spec.settleMs) || spec.settleMs < 0 || spec.settleMs > 15000)) {
    return 'settleMs must be an integer between 0 and 15000';
  }
  return null;
}

/** Cleans and bounds the result reported by the extension. */
function sanitizeResult(data) {
  if (!data || typeof data !== 'object') return {};
  const out = {};
  if (typeof data.title === 'string') out.title = data.title.slice(0, 500);
  if (typeof data.finalUrl === 'string') out.finalUrl = data.finalUrl.slice(0, 2000);
  if (typeof data.description === 'string') out.description = data.description.slice(0, 1000);
  if (Array.isArray(data.results)) {
    out.results = data.results.slice(0, 30).map((r) => ({
      title: String(r?.title ?? '').slice(0, 500),
      url: String(r?.url ?? '').slice(0, 2000),
      snippet: String(r?.snippet ?? '').slice(0, 1000),
    }));
  }
  if (typeof data.text === 'string') {
    out.text = data.text.slice(0, MAX_TEXT_CHARS);
    out.textTruncated = data.text.length > MAX_TEXT_CHARS;
  }
  if (typeof data.html === 'string') {
    out.html = data.html.slice(0, MAX_HTML_CHARS);
    out.htmlTruncated = data.html.length > MAX_HTML_CHARS;
  }
  return out;
}

function corsHeaders(extra) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-bridge-token, x-dsh-token',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    ...extra,
  };
}

/** Constant-time comparison of a presented token against an expected one. */
function safeEqual(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Route classification for authentication. DSH-only routes always require
 * X-Dsh-Token === DSH_TOKEN. Extension-only routes require
 * X-Bridge-Token === BRIDGE_TOKEN only when BRIDGE_TOKEN is configured.
 * /health and unknown routes require neither (and disclose no secrets).
 */
function isDshRoute(method, path) {
  return (
    (method === 'POST' && path === '/job') ||
    (method === 'GET' && path === '/dsh-auth') ||
    ((method === 'GET' || method === 'DELETE') && /^\/job\/[a-f0-9]+$/.test(path))
  );
}

function isExtensionRoute(method, path) {
  return method === 'GET' && path === '/jobs/pending' || (method === 'POST' && /^\/job\/[a-f0-9]+\/result$/.test(path));
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...corsHeaders(),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      return res.end();
    }

    if (path === '/health') {
      // No authentication and no sensitive data: only counts and booleans
      // about whether extension auth is configured. Never include tokens.
      return send(res, 200, {
        ok: true,
        version: VERSION,
        pending: countBy('pending'),
        claimed: countBy('claimed'),
        done: countBy('done'),
        error: countBy('error'),
        dshAuth: true,
        extensionAuth: Boolean(EXTENSION_TOKEN),
      });
    }

    // Authenticate before reading or mutating any job state (requeueStale
    // is a mutation, so it runs only after this block passes).
    if (isDshRoute(method, path)) {
      if (!safeEqual(req.headers['x-dsh-token'], DSH_TOKEN)) {
        return send(res, 401, { error: 'unauthorized' });
      }
    } else if (isExtensionRoute(method, path)) {
      if (EXTENSION_TOKEN && !safeEqual(req.headers['x-bridge-token'], EXTENSION_TOKEN)) {
        return send(res, 401, { error: 'unauthorized' });
      }
    }

    requeueStale();

    // Authenticated DSH-only probe: lets the plugin verify it holds the
    // token of a pre-existing instance instead of trusting /health alone.
    if (method === 'GET' && path === '/dsh-auth') {
      return send(res, 200, { ok: true });
    }

    // Submit a job (agent side)
    if (method === 'POST' && path === '/job') {
      let spec;
      try {
        spec = JSON.parse(await readBody(req));
      } catch (e) {
        return send(res, 400, { error: 'invalid JSON: ' + e.message });
      }
      const err = validateSpec(spec);
      if (err) return send(res, 400, { error: err });
      spec.timeoutMs ??= 30000;
      spec.settleMs ??= 800;
      const id = createJob(spec);
      return send(res, 201, { id });
    }

    let m;

    // Job status (agent side)
    if (method === 'GET' && (m = path.match(/^\/job\/([a-f0-9]+)$/))) {
      const job = jobs.get(m[1]);
      if (!job) return send(res, 404, { error: 'unknown job' });
      return send(res, 200, {
        id: job.id,
        status: job.status,
        spec: job.spec,
        result: job.result,
        error: job.error,
        message: job.message,
        createdAt: job.createdAt,
      });
    }

    // Fetch pending jobs (extension side)
    if (method === 'GET' && path === '/jobs/pending') {
      const pending = [];
      for (const job of jobs.values()) {
        if (job.status === 'pending') {
          job.status = 'claimed';
          job.claimedAt = now();
          pending.push({ id: job.id, spec: job.spec });
        }
      }
      return send(res, 200, { jobs: pending });
    }

    // Report a result (extension side)
    if (method === 'POST' && (m = path.match(/^\/job\/([a-f0-9]+)\/result$/))) {
      const job = jobs.get(m[1]);
      if (!job) return send(res, 404, { error: 'unknown job' });
      if (job.status === 'done' || job.status === 'error') {
        return send(res, 409, { error: 'job already finished' });
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return send(res, 400, { error: 'invalid JSON: ' + e.message });
      }
      if (body.ok) {
        job.status = 'done';
        job.result = sanitizeResult(body.data);
        // The extension historically nests the screenshot in `data`
        // (`data.screenshot`, set on the extracted page object), while older
        // senders put it top-level next to `ok`/`data`. Accept both so a
        // screenshot is never silently dropped by a field-name mismatch.
        const screenshot = body.screenshot ?? body.data?.screenshot;
        if (typeof screenshot === 'string' && screenshot) {
          job.result.screenshot = screenshot.slice(0, MAX_SCREENSHOT_CHARS);
        }
      } else {
        job.status = 'error';
        job.error = typeof body.error === 'string' ? body.error.slice(0, 100) : 'unknown';
        job.message = typeof body.message === 'string' ? body.message.slice(0, 2000) : '';
      }
      return send(res, 200, { ok: true, status: job.status });
    }

    // Cancel a pending job
    if (method === 'DELETE' && (m = path.match(/^\/job\/([a-f0-9]+)$/))) {
      const job = jobs.get(m[1]);
      if (!job) return send(res, 404, { error: 'unknown job' });
      if (job.status === 'pending') {
        jobs.delete(job.id);
        return send(res, 200, { ok: true, deleted: true });
      }
      return send(res, 409, { error: 'job already claimed or finished' });
    }

    send(res, 404, { error: 'unknown route' });
  } catch (e) {
    try {
      send(res, 500, { error: String(e?.message || e) });
    } catch {
      /* response already started */
    }
  }
});

server.on('error', (e) => {
  console.error(`[dsh-chrome-bridge] server error: ${e.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.error(`[dsh-chrome-bridge] HTTP bridge on http://${HOST}:${PORT} (version ${VERSION})`);
  console.error('[dsh-chrome-bridge] DSH_TOKEN authentication required for DSH operations (X-Dsh-Token)');
  if (EXTENSION_TOKEN) {
    console.error('[dsh-chrome-bridge] extension token authentication enabled (X-Bridge-Token)');
  } else if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    console.error('[dsh-chrome-bridge] WARNING: exposed outside loopback without BRIDGE_TOKEN — set one!');
  } else {
    console.error('[dsh-chrome-bridge] no BRIDGE_TOKEN set: extension routes are open to local callers');
  }
});