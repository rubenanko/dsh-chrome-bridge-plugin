#!/usr/bin/env node
/**
 * Standalone smoke test for the plugin's bridge client (no DSH required).
 *
 *   node test/smoke.mjs                      # bridge at http://127.0.0.1:7788
 *   BRIDGE_URL=http://host:port DSH_TOKEN=… node test/smoke.mjs
 *
 * Runs one DuckDuckGo search and one page fetch through the live bridge and
 * prints the model-facing formatting exactly as the tools would. DSH_TOKEN
 * is required: the bridge refuses DSH operations without it.
 */
import { runJob, formatSearchOutput, formatPageOutput } from '../lib/bridge-client.mjs';

const baseUrl = (process.env.BRIDGE_URL || 'http://127.0.0.1:7788').replace(/\/+$/, '');
const token = process.env.DSH_TOKEN || '';
const wait = { timeoutMs: 60000, pollMs: 500 };

console.log(`# bridge: ${baseUrl}\n`);

console.log('=== chrome_search equivalent ===');
try {
  const { id, result } = await runJob(
    baseUrl,
    token,
    { mode: 'ddg', query: 'DshChromeBridge smoke test', timeoutMs: 45000 },
    wait
  );
  console.log(formatSearchOutput(result, 'DshChromeBridge smoke test', 2000));
  console.log(`(job ${id})`);
} catch (e) {
  console.error(`FAILED: ${e.message}`);
  process.exitCode = 1;
}

console.log('\n=== chrome_fetch equivalent ===');
try {
  const { id, result } = await runJob(
    baseUrl,
    token,
    { mode: 'url', url: 'https://example.com/', timeoutMs: 45000 },
    wait
  );
  console.log(formatPageOutput(result, 'https://example.com/', 2000));
  console.log(`(job ${id})`);
} catch (e) {
  console.error(`FAILED: ${e.message}`);
  process.exitCode = 1;
}