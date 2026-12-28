/**
 * DshChromeBridge DSH plugin — model-facing tools.
 *
 * Registers two tools backed by the DshChromeBridge relay (bridge bundled in
 * ../bridge, Chrome extension in the sibling DshChromeBridge project):
 *   - chrome_search: DuckDuckGo search executed in the user's real Chrome browser
 *   - chrome_fetch:  arbitrary page fetch/extraction in the user's real browser
 *
 * The plugin never touches the DOM itself: it submits a job to the local bridge
 * (see ../DshChromeBridge) and the browser extension does the navigation.
 */
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runJob, formatSearchOutput, formatPageOutput, saveScreenshot, ensureBridge } from './bridge-client.mjs';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'chrome-bridge';

/** Services required by this plugin. */
export const inject = ['tools'];

const Config = z.object({
  /** Bridge base URL (the machine running the agent). */
  bridgeUrl: z.string().default('http://127.0.0.1:7788'),
  /** Bridge token; must match BRIDGE_TOKEN when the bridge runs with one. */
  token: z.string().default(''),
  /** CLI-side wait for a job to finish (ms). */
  jobTimeoutMs: z.number().default(90000),
  /** Browser-side load/extraction timeout (ms), sent to the extension. */
  pageTimeoutMs: z.number().default(45000),
  /** Job polling interval (ms). */
  pollMs: z.number().default(500),
  /** Where screenshots are saved; empty = <tmpdir>/dsh-chrome-bridge. */
  screenshotDir: z.string().default(''),
  /** Cap on model-facing content characters per tool result. */
  maxOutputChars: z.number().default(60000),
  /** Spawn the bridge process at startup when nothing answers on bridgeUrl. */
  autoStartBridge: z.boolean().default(true),
  /** Path to bridge/server.mjs; empty = $DSH_CHROME_BRIDGE_SCRIPT, then the bundled bridge/. */
  bridgeScript: z.string().default(''),
});

/** Resolution order for the bridge script: config → env → bundled bridge. */
function resolveBridgeScript(configured) {
  if (configured) return configured;
  if (process.env.DSH_CHROME_BRIDGE_SCRIPT) return process.env.DSH_CHROME_BRIDGE_SCRIPT;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundled = path.resolve(here, '../bridge/server.mjs');
  return fs.existsSync(bundled) ? bundled : '';
}

function apply(ctx, config) {
  const cfg = config;
  const baseUrl = String(cfg.bridgeUrl).replace(/\/+$/, '');
  const wait = { timeoutMs: cfg.jobTimeoutMs, pollMs: cfg.pollMs };
  const toolTimeoutMs = cfg.jobTimeoutMs + 5000;

  // Auto-start the bridge at profile startup, unless something already
  // answers on bridgeUrl. The child is killed when the plugin is disposed.
  if (cfg.autoStartBridge) {
    const script = resolveBridgeScript(cfg.bridgeScript);
    let child = null;
    let disposed = false;
    ctx.effect(() => {
      ensureBridge({ baseUrl, script, token: cfg.token })
        .then(({ child: spawned }) => {
          if (disposed) {
            spawned?.kill();
            return;
          }
          child = spawned;
          if (child) ctx.logger.info(`[chrome-bridge] spawned the bridge (pid ${child.pid})`);
          else ctx.logger.info('[chrome-bridge] bridge already running, nothing to spawn');
        })
        .catch((e) => ctx.logger.warn(`[chrome-bridge] auto-start skipped: ${e.message}`));
      return () => {
        disposed = true;
        child?.kill();
      };
    }, 'chrome-bridge/autostart');
  }

  const outputSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      content: { type: 'string', required: true },
      screenshotPath: { type: 'string' },
    },
  };
  const render = (_args, value) => [{ type: 'text', text: value.content }];

  // Screenshots reach the model as a file path in the text (render only
  // carries text), so say explicitly how to actually see one — and never
  // let a requested-but-absent screenshot pass silently.
  const SCREENSHOT_HINT =
    'When screenshot is true and one is returned, its path is given in the result text / screenshotPath — use read_image on that path to view it.';
  const NO_SCREENSHOT_NOTE =
    '\n\n[Screenshot requested, but no screenshot was returned by the browser relay — capture may have failed, or an older extension/bridge dropped it.]';

  ctx.tools.register(
    defineTool({
      name: 'chrome_search',
      description:
        'Search DuckDuckGo through the user\'s real Chrome browser via the DshChromeBridge relay ' +
        '(residential IP, cookies, real fingerprint — no captcha for the agent). ' +
        'Prefer this over the built-in web_search when that one is unavailable, blocked, or captcha-challenged. ' +
        'Returns title/url/snippet results. ' +
        SCREENSHOT_HINT,
      parameters: {
        query: { type: 'string', required: true, description: 'The search query.' },
        screenshot: {
          type: 'boolean',
          description: 'Also capture a screenshot of the results page (saved to disk, path returned).',
        },
      },
      output: { schema: outputSchema, render },
      timeoutMs: toolTimeoutMs,
      // The bridge serializes jobs on purpose (rate limiting); keep tool calls sequential too.
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const spec = {
          mode: 'ddg',
          query: args.query,
          timeoutMs: cfg.pageTimeoutMs,
          screenshot: Boolean(args.screenshot),
        };
        const { id, result } = await runJob(baseUrl, cfg.token, spec, { ...wait, signal: exec.signal });
        const screenshotPath = result.screenshot ? saveScreenshot(result.screenshot, cfg.screenshotDir, id) : undefined;
        let content = formatSearchOutput(result, args.query, cfg.maxOutputChars, screenshotPath);
        if (args.screenshot && !screenshotPath) content += NO_SCREENSHOT_NOTE;
        return {
          content,
          ...(screenshotPath ? { screenshotPath } : {}),
        };
      },
    })
  );

  ctx.tools.register(
    defineTool({
      name: 'chrome_fetch',
      description:
        'Load and extract a web page through the user\'s real Chrome browser via the DshChromeBridge relay. ' +
        'Use for pages that block plain HTTP fetches (bot walls, captchas, heavy JS). ' +
        'Returns readable text, or raw HTML when extract is "html". ' +
        SCREENSHOT_HINT,
      parameters: {
        url: { type: 'string', required: true, description: 'The http(s) URL to load.' },
        extract: {
          type: 'string',
          description: 'Extraction mode: "auto" (default), "text" or "html".',
        },
        selector: {
          type: 'string',
          description: 'CSS selector the page must contain before extraction (wait hint for JS pages).',
        },
        screenshot: {
          type: 'boolean',
          description: 'Also capture a screenshot of the page (saved to disk, path returned).',
        },
      },
      output: { schema: outputSchema, render },
      timeoutMs: toolTimeoutMs,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const spec = {
          mode: 'url',
          url: args.url,
          timeoutMs: cfg.pageTimeoutMs,
          screenshot: Boolean(args.screenshot),
        };
        if (args.extract) spec.extract = args.extract;
        if (args.selector) spec.waitSelector = args.selector;
        const { id, result } = await runJob(baseUrl, cfg.token, spec, { ...wait, signal: exec.signal });
        const screenshotPath = result.screenshot ? saveScreenshot(result.screenshot, cfg.screenshotDir, id) : undefined;
        let content = formatPageOutput(result, args.url, cfg.maxOutputChars, screenshotPath);
        if (args.screenshot && !screenshotPath) content += NO_SCREENSHOT_NOTE;
        return {
          content,
          ...(screenshotPath ? { screenshotPath } : {}),
        };
      },
    })
  );
}

export { Config, apply };