#!/usr/bin/env node
/**
 * DshChromeBridge CLI client — the agent-facing interface.
 *
 *   node bridge/search.mjs ddg  "search keywords" [options]
 *   node bridge/search.mjs url  "https://example.com/page" [options]
 *
 * Options:
 *   --host H          bridge host (default: $BRIDGE_HOST or 127.0.0.1)
 *   --port P          bridge port (default: $BRIDGE_PORT or 7788)
 *   --dsh-token T     DSH token for submit/status (default: $DSH_TOKEN; required —
 *                     the bridge refuses DSH operations without it)
 *   --screenshot      also capture a screenshot of the tab
 *   --out DIR         folder where screenshots are saved (default: /tmp/dsh-chrome-bridge)
 *   --format F        "text" (default) or "json"
 *   --selector CSS    wait for this selector to appear before extracting
 *   --extract E       "auto" (default), "text" or "html"
 *   --html-out F      save the raw HTML to this file (url mode)
 *   --timeout MS      total CLI-side wait (default 90000)
 *   --page-timeout MS browser-side load/extraction timeout (default 45000)
 *
 * Exit codes: 0 success · 1 generic error · 2 anti-bot challenge (captcha)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const USAGE = `Usage:
  node bridge/search.mjs ddg "query" [options]
  node bridge/search.mjs url "https://..." [options]

Options: --host --port --dsh-token --screenshot --out DIR --format text|json
         --selector CSS --extract auto|text|html --html-out F
         --timeout MS --page-timeout MS`;

const FLAG_OPTIONS = new Set(['screenshot']); // boolean flags: no value consumed

function parseArgs(argv) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      console.error(USAGE);
      process.exit(0);
    } else if (a.startsWith('--')) {
      const key = a.slice(2);
      if (FLAG_OPTIONS.has(key)) {
        // `--screenshot` takes no value: consume nothing, so the next
        // positional/flag is not swallowed (previously it died with
        // "missing value", or ate the following argument).
        opts[key] = true;
        continue;
      }
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) {
        console.error(`Option --${key}: missing value`);
        process.exit(1);
      }
      opts[key] = val;
      i++;
    } else {
      positional.push(a);
    }
  }
  return { opts, positional };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { opts, positional } = parseArgs(process.argv.slice(2));
  const mode = positional[0];
  const target = positional[1];

  if (!['ddg', 'url'].includes(mode) || !target) {
    console.error(USAGE);
    process.exit(1);
  }

  const host = opts.host || process.env.BRIDGE_HOST || '127.0.0.1';
  const port = Number(opts.port || process.env.BRIDGE_PORT || 7788);
  const token = opts['dsh-token'] || process.env.DSH_TOKEN || '';
  if (!token) {
    console.error(
      'DSH_TOKEN is required: pass --dsh-token or set the DSH_TOKEN environment variable ' +
        '(the bridge refuses DSH operations without it).'
    );
    process.exit(1);
  }
  const baseUrl = `http://${host}:${port}`;
  const headers = { 'content-type': 'application/json', 'x-dsh-token': token };

  const format = opts.format || 'text';
  const waitMs = Number(opts.timeout || 90000);
  const pageTimeoutMs = Number(opts['page-timeout'] || 45000);
  const outDir = opts.out || path.join(os.tmpdir(), 'dsh-chrome-bridge');

  const spec = {
    mode,
    screenshot: Boolean(opts.screenshot),
    timeoutMs: pageTimeoutMs,
  };
  if (mode === 'ddg') spec.query = target;
  else spec.url = target;
  if (opts.selector) spec.waitSelector = opts.selector;
  if (opts.extract) spec.extract = opts.extract;

  // 1. Submit the job
  let jobId;
  try {
    const res = await fetch(`${baseUrl}/job`, {
      method: 'POST',
      headers,
      body: JSON.stringify(spec),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error(`Bridge rejected the job (HTTP ${res.status}): ${body.error || res.statusText}`);
      process.exit(1);
    }
    jobId = body.id;
  } catch (e) {
    console.error(
      `Bridge unreachable at ${baseUrl} (${e.cause?.code || e.message}).\n` +
        `Start it first: DSH_TOKEN=$(openssl rand -hex 32) node bridge/server.mjs\n` +
        `And make sure the Chrome extension "DshChromeBridge" is active and configured for ${baseUrl}.`
    );
    process.exit(1);
  }

  // 2. Wait for the result (polling)
  const deadline = Date.now() + waitMs;
  for (;;) {
    let job;
    try {
      const res = await fetch(`${baseUrl}/job/${jobId}`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      job = await res.json();
    } catch (e) {
      console.error(`Lost contact with the bridge: ${e.message}`);
      process.exit(1);
    }

    if (job.status === 'done') {
      printResult(job, { format, outDir, htmlOut: opts['html-out'], mode, target });
      return;
    }
    if (job.status === 'error') {
      if (job.error === 'captcha_challenge') {
        console.error(
          `Anti-bot challenge encountered in the browser (${job.message || 'captcha'}).` +
            `\nOpen the page once in Chrome and solve the challenge manually;` +
            `\nthe unblocking cookie will then let the agent search without intervention.`
        );
        process.exit(2);
      }
      console.error(`Job failed: ${job.error}${job.message ? ' — ' + job.message : ''}`);
      process.exit(1);
    }
    if (Date.now() > deadline) {
      console.error(
        `Timeout (${waitMs} ms): job ${jobId} is still "${job.status}".` +
          `\nIs the extension active? Is the bridge reachable?`
      );
      process.exit(1);
    }
    await sleep(500);
  }
}

function printResult(job, { format, outDir, htmlOut, mode, target }) {
  const data = job.result || {};

  // Optional screenshot
  if (data.screenshot) {
    try {
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, `${job.id}.png`);
      fs.writeFileSync(file, Buffer.from(data.screenshot, 'base64'));
      console.error(`[screenshot] ${file}`);
    } catch (e) {
      console.error(`[screenshot] could not save: ${e.message}`);
    }
  }

  // Optional raw HTML
  if (htmlOut && data.html) {
    try {
      fs.writeFileSync(htmlOut, data.html);
      console.error(`[html] ${htmlOut}${data.htmlTruncated ? ' (truncated)' : ''}`);
    } catch (e) {
      console.error(`[html] could not write: ${e.message}`);
    }
  }

  if (format === 'json') {
    const out = { id: job.id, mode, target, ...data };
    if (out.screenshot) out.screenshot = `<${Buffer.byteLength(out.screenshot)} bytes base64, see file>`;
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (mode === 'ddg') {
    const results = data.results || [];
    console.log(`Query: ${target}`);
    if (!results.length) {
      console.log('No structured results (challenge page, redirect, or layout change?).');
      if (data.text) console.log('\n--- Page text ---\n' + data.text.slice(0, 20000));
      return;
    }
    console.log(`${results.length} result(s):\n`);
    results.forEach((r, i) => {
      console.log(`${i + 1}. ${r.title}`);
      console.log(`   ${r.url}`);
      if (r.snippet) console.log(`   ${r.snippet}`);
      console.log('');
    });
    return;
  }

  // url mode
  console.log(`Title: ${data.title || '(unknown)'}`);
  console.log(`URL  : ${data.finalUrl || target}`);
  if (data.description) console.log(`Desc : ${data.description}`);
  if (data.text) {
    const text = data.text;
    console.log(`\n--- Content (${text.length} characters${data.textTruncated ? ', truncated' : ''}) ---\n`);
    console.log(text.slice(0, 100000));
  } else if (data.html) {
    console.log('(no text extracted; HTML available via --extract html --html-out)');
  }
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});