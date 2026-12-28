#!/usr/bin/env node
/**
 * DEVELOPMENT TOOL — simulates the Chrome extension to test the bridge
 * without a browser: polls /jobs/pending and answers with canned results.
 *
 *   node bridge/fake-extension.mjs            # default bridge 127.0.0.1:7788
 *   BRIDGE_URL=http://host:port BRIDGE_TOKEN=… node bridge/fake-extension.mjs
 *
 * Simulated behavior:
 *   - ddg mode: 3 fake results; if the query contains "captcha",
 *     reports a captcha_challenge error (to test the CLI).
 *   - url mode: canned title/text/HTML.
 */
const BASE = (process.env.BRIDGE_URL || 'http://127.0.0.1:7788').replace(/\/+$/, '');
const TOKEN = process.env.BRIDGE_TOKEN || '';
const POLL_MS = 700;

const headers = { 'content-type': 'application/json' };
if (TOKEN) headers['x-bridge-token'] = TOKEN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 64x64 solid-red PNG — a real, decodable screenshot payload for tests
// (large enough for read_image; a 1x1 transparent PNG is rejected there).
const FAKE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAlElEQVR4nO3QMREAMBDDsPAn/YWhoR60+7zb7mfTAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA9DiOHSbdjxEgAAAABJRU5ErkJggg==';

async function poll() {
  for (;;) {
    try {
      const res = await fetch(`${BASE}/jobs/pending`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { jobs } = await res.json();
      for (const job of jobs || []) {
        handle(job).catch((e) => console.error('[fake-ext] error:', e.message));
      }
    } catch (e) {
      console.error('[fake-ext] bridge unreachable:', e.message);
    }
    await sleep(POLL_MS);
  }
}

async function handle(job) {
  const { id, spec } = job;
  console.error(`[fake-ext] job ${id}: ${spec.mode} ${spec.query || spec.url || ''}`);
  // Mirror the real extension: screenshot goes top-level, next to `data`.
  const screenshotExtra = spec.screenshot ? { screenshot: FAKE_PNG_BASE64 } : {};

  if (spec.mode === 'ddg') {
    if (/captcha/i.test(spec.query || '')) {
      await sleep(300);
      await post(id, {
        ok: false,
        error: 'captcha_challenge',
        message: 'simulated: the query contained "captcha"',
      });
      return;
    }
    await sleep(400);
    await post(id, {
      ok: true,
      data: {
        title: 'fake search - DuckDuckGo',
        finalUrl: 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(spec.query),
        results: [
          { title: `Result 1 for "${spec.query}"`, url: 'https://example.org/one', snippet: 'First canned snippet.' },
          { title: `Result 2 for "${spec.query}"`, url: 'https://example.org/two', snippet: 'Second canned snippet.' },
          { title: `Result 3 for "${spec.query}"`, url: 'https://example.org/three', snippet: '' },
        ],
        text: 'Canned text content of the fake results page.',
      },
      ...screenshotExtra,
    });
    return;
  }

  await sleep(300);
  await post(id, {
    ok: true,
    data: {
      title: 'Fake Page',
      finalUrl: spec.url,
      description: 'Canned test page.',
      text: 'Canned text content of the requested page.\n\nLine 2.',
      html: `<html><head><title>Fake Page</title></head><body><p>Canned content.</p></body></html>`,
    },
    ...screenshotExtra,
  });
}

async function post(id, payload) {
  const res = await fetch(`${BASE}/job/${id}/result`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) console.error(`[fake-ext] result POST failed: HTTP ${res.status}`);
  else console.error(`[fake-ext] result posted for ${id} (${payload.ok ? 'ok' : 'error'})`);
}

poll();