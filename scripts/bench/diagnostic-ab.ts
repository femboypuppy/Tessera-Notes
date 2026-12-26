/** Diagnostic only: a common benchmark driver and Chromium on one runner, balanced order. */
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { cpus, platform, release } from 'node:os';
import { chromium } from '@playwright/test';
import { preview } from 'vite';
import { harnessSearch } from '../../packages/testkit/src/playwright/harness-server';
import { BENCHMARKS } from './benchmarks';

const variants = ['main', '181', '182'] as const;
const commits = {
  main: '72acb66298020496d1d29860d6fd518db67f87ba',
  '181': '67bdeb09b96fee4ef1ffdf57a6b1a9395ab3b8ed',
  '182': '4a79eb93b2537d039c86616d76d7088f5304316d',
};
const root = process.env.RUNNER_TEMP;
if (!root) throw new Error('RUNNER_TEMP required');
const servers = new Map<(typeof variants)[number], Awaited<ReturnType<typeof preview>>>();
const results: unknown[] = [];
const writeResults = () => writeFileSync('diagnostic-ab-results.json', JSON.stringify({
  commits,
  environment: {os: platform() + ' ' + release(), cpus: cpus().length, node: process.version},
  results,
}, null, 2));
try {
  for (const [index, variant] of variants.entries()) {
    const dir = path.join(root, 'bench-' + variant);
    servers.set(variant, await preview({
      configFile: false,
      root: dir,
      build: {outDir: dir},
      logLevel: 'warn',
      preview: {host: '127.0.0.1', port: 4191 + index, strictPort: true},
    }));
  }
  // Each variant occurs once in each ordinal position; each trial has a fresh browser.
  for (let trial = 0; trial < variants.length; trial++) {
    for (let offset = 0; offset < variants.length; offset++) {
      const variant = variants[(trial + offset) % variants.length]!;
      const origin = servers.get(variant)?.resolvedUrls?.local[0]?.replace(/\/$/, '');
      if (!origin) throw new Error('Missing local server for ' + variant);
      const browser = await chromium.launch({ headless: true });
      try {
        for (const id of ['search', 'typing']) {
          const benchmark = BENCHMARKS.find((entry) => entry.id === id);
          if (!benchmark) throw new Error('Missing benchmark ' + id);
          let outcome;
          try {
            outcome = await benchmark.run({
              browser, headless: true, runs: 1, log: console.log,
              harness: {
                origin,
                url: (options, route = '/') => origin + route + harnessSearch(options),
                close: async () => {}
              },
            });
          } catch (error) {
            outcome = { status: 'failed', reason: String(error) };
          }
          const result = {variant, trial: trial + 1, position: offset + 1, id, browser: browser.version(), ...outcome};
          console.log('CONTROLLED_RESULT ' + JSON.stringify(result));
          results.push(result);
          writeResults();
        }
      } finally {
        await browser.close();
      }
    }
  }
} finally {
  writeResults();
  for (const server of servers.values()) await server.close();
}
if (results.length !== 18 || results.some((result: any) => result.status !== 'ok')) process.exitCode = 1;
