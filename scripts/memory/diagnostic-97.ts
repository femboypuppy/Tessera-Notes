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
type Snapshot = { snapshot: { meta: { node_fields: string[]; node_types: (string[] | string)[]; edge_fields: string[]; edge_types: (string[] | string)[] } }; nodes: number[]; edges: number[]; strings: string[] };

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
  // Find short strong paths from the synthetic demo's heap root to the growing constructor classes.
  // Do not export raw heap graphs, arbitrary string values or document contents.
  const ef=parsed.snapshot.meta.edge_fields;
  const edgeTypes=parsed.snapshot.meta.edge_types[ef.indexOf('type')];
  const countIndex=fields.indexOf('edge_count');
  const toIndex=ef.indexOf('to_node');
  const nameEdge=ef.indexOf('name_or_index');
  const typeEdge=ef.indexOf('type');
  if(!Array.isArray(edgeTypes)||[countIndex,toIndex,nameEdge,typeEdge].some(x=>x<0)) throw new Error('Unsupported edge schema');
  const count=parsed.nodes.length/fields.length;
  const startOffsets=new Uint32Array(count+1);
  for(let n=0;n<count;n++) startOffsets[n+1]=startOffsets[n]+parsed.nodes[n*fields.length+countIndex]*ef.length;
  const parents=new Int32Array(count).fill(-1), via=new Int32Array(count).fill(-1), queue=new Uint32Array(count);
  let head=0,tail=1; parents[0]=0;
  while(head<tail){
    const from=queue[head++];
    for(let e=startOffsets[from];e<startOffsets[from+1];e+=ef.length){
      if(edgeTypes[parsed.edges[e+typeEdge]]==='weak') continue;
      const to=parsed.edges[e+toIndex]/fields.length;
      if(parents[to]!==-1)continue;
      parents[to]=from; via[to]=e; queue[tail++]=to;
    }
  }
  const clean=(x:string)=>/^[A-Za-z0-9_$ .()<>/-]{1,80}$/.test(x)?x:'(other)';
  function nodeLabel(n:number){
    const offset=n*fields.length;
    const type=types[parsed.nodes[offset+typeIndex]];
    const name=type==='string'||type==='concatenated string'||type==='sliced string'?'(string)':clean(parsed.strings[parsed.nodes[offset+nameIndex]]??'');
    return type+':'+name;
  }
  function edgeLabel(e:number){
    const type=edgeTypes[parsed.edges[e+typeEdge]];
    return type+':'+(type==='element'||type==='hidden'?'#':clean(parsed.strings[parsed.edges[e+nameEdge]]??''));
  }
  const paths:Record<string,Record<string,number>>=Object.create(null);
  for(let n=1;n<count;n++){
    const offset=n*fields.length;
    const name=parsed.strings[parsed.nodes[offset+nameIndex]];
    if(types[parsed.nodes[offset+typeIndex]]!=='object'||!['e','fi','J'].includes(name)||parents[n]===-1)continue;
    let at=n; const pathParts=[nodeLabel(n)];
    for(let depth=0;depth<10&&at>0;depth++){
      const e=via[at]; const par=parents[at]; if(e<0||par<0)break;
      pathParts.unshift(nodeLabel(par)+' --'+edgeLabel(e)+'-->');at=par;
    }
    const key=pathParts.join(' ');
    const bucket=paths[name]??=Object.create(null);
    bucket[key]=(bucket[key]??0)+1;
  }
  const retainingPaths=Object.fromEntries(Object.entries(paths).map(([name,bucket])=>[name,Object.entries(bucket).sort((a,b)=>b[1]-a[1]).slice(0,20)]));
  return { byType, byClass, retainingPaths };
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

async function setupScratch(page: Page) {
  await sidebar(page).getByRole('button', { name: 'New page', exact: true }).first().click();
  await focusIn(page,'Page title');
  await page.keyboard.type('Isolation scratch');
  await page.keyboard.press('Enter');
  await focusIn(page,'Page content');
}
async function editScratch(page: Page) {
  const box=page.getByRole('textbox',{name:'Page content'});
  await box.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await page.waitForFunction(()=>!document.querySelector('[aria-label="Page content"]')?.textContent?.includes('Checking the exhibit'));
  await page.keyboard.type('Checking the exhibit before the doors open. See ', {delay:10});
  await page.keyboard.type('[[saturn');
  await page.getByRole('listbox',{name:/link to a page/i}).waitFor();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/to-do');
  await page.getByRole('listbox',{name:'Insert a block'}).waitFor();
  await page.keyboard.press('Enter');
  await page.keyboard.type('Dust the lunar module model',{delay:10});
  await page.keyboard.press('Enter');
  await page.keyboard.type('Charge the audio guides',{delay:10});
  for(let n=0;n<3;n++) await page.keyboard.press('ControlOrMeta+z');
  for(let n=0;n<3;n++) await page.keyboard.press('ControlOrMeta+Shift+z');
}
async function createTrash(page:Page,index:number){
  await sidebar(page).getByRole('button',{name:'New page',exact:true}).first().click();
  await focusIn(page,'Page title');
  await page.keyboard.type('Isolation '+index,{delay:15});
  await page.keyboard.press('Enter');
  await focusIn(page,'Page content');
  await page.getByRole('button',{name:'Page actions'}).click();
  await page.getByRole('menuitem',{name:'Move to trash'}).click();
  if(index%5===4){
    await sidebar(page).getByRole('button',{name:'Trash'}).click();
    await page.getByRole('button',{name:/^Empty trash/}).click();
    await page.getByRole('alertdialog').getByRole('button',{name:/^(Empty trash|Delete)/}).click();
    await page.getByRole('alertdialog').waitFor({state:'hidden'});
  }
}
const timings: number[] = [];
const app = await serveApp();
try {
  for (const mode of ['edit-only','create-trash'] as const) {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await page.goto(app.url);
      await page.getByRole('button', { name: /Open the demo workspace/ }).click();
      await page.waitForFunction((expected) => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Page title"]')?.value === expected, SAMPLE_PAGE, { timeout: 60_000 });
      if (mode === 'edit-only') await setupScratch(page);
      const samples: Sample[] = [];
      const snapshots: Record<number, Awaited<ReturnType<typeof snapshot>>> = {};
      const start = Date.now();
      const metadata = { mode, commit: process.env.GITHUB_SHA ?? execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(), node: process.version, pnpm: execFileSync('pnpm',['--version'],{encoding:'utf8'}).trim(), browser: browser.version() };
      const save = () => writeFileSync(path.join(OUT,mode+'.json'), JSON.stringify({metadata,samples,snapshots}, null, 2));
      for (let index = 0; index < 120; index += 1) {
        const begin = Date.now();
        if (mode === 'edit-only') {
          await editScratch(page);
          timings.push(Date.now()-begin);
        } else {
          await createTrash(page,index);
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
          if ([15,60,120].includes(rounds)) snapshots[rounds] = await snapshot(cdp);
          save();
          const totals=snapshots[rounds]?.byType;
          console.log(JSON.stringify({mode,sample,codeBytes:totals?.code?.bytes,objectBytes:totals?.object?.bytes}));
          if(mode === 'edit-only' && rounds !== 120) await open(page,'Isolation scratch');
        }
      }
      const first=snapshots[15], last=snapshots[120];
      const late = samples.filter(sample => sample.rounds >= 60);
      const meanX=late.reduce((n,x)=>n+x.minute,0)/late.length;
      const meanY=late.reduce((n,x)=>n+x.heapMB,0)/late.length;
      const lateSlope=late.reduce((n,x)=>n+(x.minute-meanX)*(x.heapMB-meanY),0)/late.reduce((n,x)=>n+(x.minute-meanX)**2,0);
      console.log(JSON.stringify({mode, lateSlopeMBPerMinute:lateSlope, sampleStart:late[0], sampleEnd:late.at(-1), totalMinutes:samples.at(-1)?.minute}));
      const lateFirst=snapshots[60];
      for(const key of ['code','object','array','closure','native']) console.log(mode, key, 'late delta bytes', (last.byType[key]?.bytes??0)-(lateFirst.byType[key]?.bytes??0));
      for (const key of new Set([...Object.keys(first.byType),...Object.keys(last.byType)])) {
        console.log(mode, key, 'delta bytes', (last.byType[key]?.bytes??0)-(first.byType[key]?.bytes??0));
      }
    } finally { await browser.close(); }
  }
} finally { app.stop(); }
