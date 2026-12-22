/** Temporary #97 diagnostics; does not change nightly soak or budget. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { chromium, type CDPSession, type Page } from '@playwright/test';
import { serveApp } from '../lib/serve-app.ts';

const SAMPLE_PAGE = 'Welcome to Tessera';
const OUT = path.resolve('reports/memory-profile');
mkdirSync(OUT, { recursive: true });

interface Sample {
  minute: number;
  heapMB: number;
  nodes: number;
  listeners: number;
  rounds: number;
  /** Where the app was: samples are only comparable on the same screen. */
  screen: string;
}

async function measure(page: Page, cdp: CDPSession): Promise<Omit<Sample, 'minute' | 'rounds'>> {
  // Twice: objects freed by the first pass (finalizers, weak maps) go in the second.
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const heap = await cdp.send('Runtime.getHeapUsage');
  const dom = await cdp.send('Memory.getDOMCounters');
  const screen = await page.evaluate(
    () =>
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Page title"]')?.value ??
      location.pathname,
  );
  return {
    heapMB: heap.usedSize / 1024 / 1024,
    nodes: dom.nodes,
    listeners: dom.jsEventListeners,
    screen,
  };
}

const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Sidebar' });
const tree = (page: Page) => sidebar(page).getByRole('tree', { name: 'Pages' });

async function open(page: Page, title: string): Promise<void> {
  await tree(page).getByRole('treeitem', { name: title, exact: true }).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Page title"]')?.value ===
      expected,
    title,
  );
}

/** Waits until keyboard focus is in the element with this accessible name. */
async function focusIn(page: Page, label: string): Promise<void> {
  await page.waitForFunction(
    (name) => document.activeElement?.closest(`[aria-label="${name}"]`) !== null,
    label,
  );
}

/** One round of editing, about 20 seconds. */
async function round(page: Page, index: number): Promise<void> {
  // A new page, written with the slash menu and a link.
  await sidebar(page).getByRole('button', { name: 'New page', exact: true }).first().click();
  await focusIn(page, 'Page title');
  await page.keyboard.type(`Soak ${index}`, { delay: 15 });
  await page.keyboard.press('Enter');
  await focusIn(page, 'Page content');
  await page.keyboard.type('Checking the exhibit before the doors open. See ', { delay: 10 });
  await page.keyboard.type('[[saturn');
  await page.getByRole('listbox', { name: /link to a page/i }).waitFor();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/to-do');
  await page.getByRole('listbox', { name: 'Insert a block' }).waitFor();
  await page.keyboard.press('Enter');
  await page.keyboard.type('Dust the lunar module model', { delay: 10 });
  await page.keyboard.press('Enter');
  await page.keyboard.type('Charge the audio guides', { delay: 10 });
  for (let step = 0; step < 3; step += 1) await page.keyboard.press('ControlOrMeta+z');
  for (let step = 0; step < 3; step += 1) await page.keyboard.press('ControlOrMeta+Shift+z');

  // The palette.
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: /command palette/i });
  await page.keyboard.type('gagarin', { delay: 20 });
  await palette.getByRole('option').first().waitFor();
  await page.keyboard.press('Escape');

  // The board and a note with its backlinks.
  await open(page, 'Projects');
  await page.locator('section[data-group-key]').first().waitFor();
  await open(page, 'Welcome to Tessera');
  const panelToggle = page.getByRole('banner').getByRole('button', { name: /^Backlinks/ });
  await panelToggle.click();
  await page.getByRole('complementary', { name: /Backlinks/ }).waitFor();
  await panelToggle.click();

  // The page goes to the trash, and the trash is emptied every fifth round.
  await open(page, `Soak ${index}`);
  await page.getByRole('button', { name: 'Page actions' }).click();
  await page.getByRole('menuitem', { name: 'Move to trash' }).click();
  if (index % 5 === 4) {
    await sidebar(page).getByRole('button', { name: 'Trash' }).click();
    await page.getByRole('button', { name: /^Empty trash/ }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: /^(Empty trash|Delete)/ })
      .click();
    await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
  }
}


type Bucket = { count: number; bytes: number };
type Snapshot = { snapshot: { meta: { node_fields: string[]; node_types: (string[] | string)[] } }; nodes: number[]; strings: string[] };

async function snapshot(cdp: CDPSession) {
  const chunks: string[] = [];
  const onChunk = ({ chunk }: { chunk: string }) => chunks.push(chunk);
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
  try {
    await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  } finally {
    cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
  }
  const parsed = JSON.parse(chunks.join('')) as Snapshot;
  const fields = parsed.snapshot.meta.node_fields;
  const typeIndex = fields.indexOf('type');
  const nameIndex = fields.indexOf('name');
  const sizeIndex = fields.indexOf('self_size');
  const types = parsed.snapshot.meta.node_types[typeIndex];
  if (!Array.isArray(types) || nameIndex < 0 || sizeIndex < 0) throw new Error('Unsupported snapshot schema');
  const byType: Record<string, Bucket> = Object.create(null);
  const byClass: Record<string, Bucket> = Object.create(null);
  function add(map: Record<string, Bucket>, key: string, bytes: number) {
    const row = map[key] ??= { count: 0, bytes: 0 };
    row.count += 1;
    row.bytes += bytes;
  }
  for (let i = 0; i < parsed.nodes.length; i += fields.length) {
    const type = types[parsed.nodes[i + typeIndex]] ?? 'unknown';
    const name = parsed.strings[parsed.nodes[i + nameIndex]] ?? 'unknown';
    const size = parsed.nodes[i + sizeIndex] ?? 0;
    add(byType, type, size);
    // Do not export arbitrary string contents or code names. Group object constructors only.
    if (type === 'object' && /^[A-Za-z_$][A-Za-z0-9_$ .<>/-]{0,80}$/.test(name)) add(byClass, name, size);
    else if (type === 'code') add(byClass, '(compiled code)', size);
  }
  return { byType, byClass };
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function control(page: Page) {
  // Shared UI actions from the editing round, omitting creation, editing and trash.
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: /command palette/i });
  await page.keyboard.type('gagarin', { delay: 20 });
  await palette.getByRole('option').first().waitFor();
  await page.keyboard.press('Escape');
  await open(page, 'Projects');
  await page.locator('section[data-group-key]').first().waitFor();
  await open(page, SAMPLE_PAGE);
  const panelToggle = page.getByRole('banner').getByRole('button', { name: /^Backlinks/ });
  await panelToggle.click();
  await page.getByRole('complementary', { name: /Backlinks/ }).waitFor();
  await panelToggle.click();
}

const timings: number[] = [];
const app = await serveApp();
try {
  for (const mode of ['editing','control'] as const) {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await page.goto(app.url);
      await page.getByRole('button', { name: /Open the demo workspace/ }).click();
      await page.waitForFunction((expected) => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Page title"]')?.value === expected, SAMPLE_PAGE, { timeout: 60_000 });
      const samples: Sample[] = [];
      const snapshots: Record<number, Awaited<ReturnType<typeof snapshot>>> = {};
      const start = Date.now();
      const metadata = { mode, commit: process.env.GITHUB_SHA ?? execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(), node: process.version, pnpm: execFileSync('pnpm',['--version'],{encoding:'utf8'}).trim(), browser: browser.version() };
      const save = () => writeFileSync(path.join(OUT,mode+'.json'), JSON.stringify({metadata,samples,snapshots}, null, 2));
      for (let index = 0; index < 240; index += 1) {
        const begin = Date.now();
        if (mode === 'editing') {
          await round(page,index);
          timings.push(Date.now()-begin);
        } else {
          await control(page);
          await pause(Math.max(0,(timings[index] ?? 0)-(Date.now()-begin)));
        }
        const rounds = index+1;
        if (rounds === 15 || rounds % 30 === 0) {
          await open(page,SAMPLE_PAGE);
          const sample = {minute:(Date.now()-start)/60_000,rounds,...await measure(page,cdp)};
          if (sample.screen !== SAMPLE_PAGE) throw new Error('Unexpected sample screen');
          samples.push(sample);
          save();
          console.log(JSON.stringify({mode,sample}));
          if ([15,60,120,180,240].includes(rounds)) snapshots[rounds] = await snapshot(cdp);
          save();
          const totals=snapshots[rounds]?.byType;
          console.log(JSON.stringify({mode,sample,codeBytes:totals?.code?.bytes,objectBytes:totals?.object?.bytes}));
        }
      }
      const first=snapshots[15], last=snapshots[240];
      const late = samples.filter(sample => sample.rounds >= 120);
      const meanX=late.reduce((n,x)=>n+x.minute,0)/late.length;
      const meanY=late.reduce((n,x)=>n+x.heapMB,0)/late.length;
      const lateSlope=late.reduce((n,x)=>n+(x.minute-meanX)*(x.heapMB-meanY),0)/late.reduce((n,x)=>n+(x.minute-meanX)**2,0);
      console.log(JSON.stringify({mode, lateSlopeMBPerMinute:lateSlope, sampleStart:late[0], sampleEnd:late.at(-1), totalMinutes:samples.at(-1)?.minute}));
      const lateFirst=snapshots[120];
      for(const key of ['code','object','array','closure','native']) console.log(mode, key, 'late delta bytes', (last.byType[key]?.bytes??0)-(lateFirst.byType[key]?.bytes??0));
      for (const key of new Set([...Object.keys(first.byType),...Object.keys(last.byType)])) {
        console.log(mode, key, 'delta bytes', (last.byType[key]?.bytes??0)-(first.byType[key]?.bytes??0));
      }
    } finally { await browser.close(); }
  }
} finally { app.stop(); }
