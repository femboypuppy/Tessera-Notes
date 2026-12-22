/** Temporary real-reader verification of the released synthetic demo. Not a product change. */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chromium, type Locator, type Page } from '@playwright/test';
import { serveApp } from '../lib/serve-app.ts';

const dir = 'reports/orca-37';
const log = process.env.ORCA_LOG;
if (!log) throw new Error('ORCA_LOG required');
mkdirSync(dir, { recursive: true });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const raw = () => { try { return readFileSync(log, 'utf8'); } catch { return ''; } };
const speech = (s: string) => s.split('\n').filter(line => /SPEECH OUTPUT|SPEECH DISPATCHER.*Speaking|SPEAKING:|SPEECH MANAGER.*Speak/i.test(line)).slice(0, 100);
const key = (k: string) => execFileSync('xdotool', ['key', '--clearmodifiers', k]);
const type = (t: string) => execFileSync('xdotool', ['type', '--clearmodifiers', '--delay', '100', t]);
const results: unknown[] = [];
const app = await serveApp();
const browser = await chromium.launch({headless:false, args:['--force-renderer-accessibility']});
let page: Page | undefined;
try {
  page = await browser.newPage({ viewport: {width:1280,height:800} });
  page.setDefaultTimeout(10000);
  await page.goto(app.url);
  await page.bringToFront();
  await pause(2500);
  const initial = raw();
  const focus = async () => page!.evaluate(() => {
    const e = document.activeElement;
    return { tag:e?.tagName, label:e?.getAttribute('aria-label'), role:e?.getAttribute('role'),
      text:e?.textContent?.trim().slice(0,100), active:e?.getAttribute('aria-activedescendant') };
  });
  async function tabTo(target: Locator) {
    for(let n=0;n<45;n++) {
      if(await target.evaluate(e => document.activeElement===e || e.contains(document.activeElement))) return 'keyboard Tab';
      key('Tab'); await pause(100);
    }
    await target.focus();
    await pause(500);
    return 'programmatic setup focus (keyboard path not verified)';
  }
  async function phase(name: string, action: () => Promise<unknown>) {
    const start = raw().length;
    let outcome: unknown, error: string | undefined;
    try { outcome = await action(); } catch (e) { error=String(e); }
    await pause(2200);
    const lines=speech(raw().slice(start));
    const result={name, outcome, error, focus:await focus().catch(()=>null), speechRequests:lines};
    results.push(result);
    console.log(JSON.stringify(result));
    writeFileSync(dir+'/results.json',JSON.stringify({commit:process.env.GITHUB_SHA, browser:browser.version(),
      initialSpeech:speech(initial), results},null,2));
  }
  const sidebar = page.getByRole('navigation',{name:'Sidebar'});
  const tree = sidebar.getByRole('tree',{name:'Pages'});
  await phase('Onboarding demo button focus', async()=>{
    const button=page!.getByRole('button',{name:/Open the demo workspace/});
    await button.waitFor(); return await tabTo(button);
  });
  await phase('Activate demo', async()=>{
    key('Return'); await tree.getByRole('treeitem',{name:'Welcome to Tessera',exact:true}).waitFor();
    return 'keyboard activate';
  });
  await phase('Scratch note setup', async()=>{
    // Use click solely to select the test location; announcement interactions below use OS keyboard.
    await sidebar.getByRole('button',{name:'New page',exact:true}).first().click();
    await page!.getByRole('textbox',{name:'Page title'}).waitFor();
    type('Reader test scratch'); key('Return'); await pause(500);
    return 'navigation setup, not keyboard verified';
  });
  await phase('Editor Page content', async()=>{
    const box=page!.getByRole('textbox',{name:'Page content'});
    await box.waitFor(); return await tabTo(box);
  });
  await phase('Slash menu listbox', async()=>{
    type('/to-do'); await page!.getByRole('listbox',{name:'Insert a block'}).waitFor();
    return 'typed /to-do';
  });
  await phase('Slash menu arrows and Enter', async()=>{
    key('Down'); await pause(500); key('Up'); await pause(500); key('Return');
    await page!.getByRole('listbox',{name:'Insert a block'}).waitFor({state:'hidden'});
    return 'ArrowDown / ArrowUp / Enter';
  });
  await phase('Wikilink autocomplete', async()=>{
    type('[[saturn'); await page!.getByRole('listbox',{name:/link to a page/i}).waitFor();
    return 'typed [[saturn';
  });
  await phase('Wikilink arrows and Escape', async()=>{
    key('Down'); await pause(500); key('Escape');
    await page!.getByRole('listbox',{name:/link to a page/i}).waitFor({state:'hidden'}); return 'ArrowDown / Escape';
  });
  await phase('Projects database', async()=>{
    await tree.getByRole('treeitem',{name:'Projects',exact:true}).click();
    await page!.locator('section[data-group-key]').first().waitFor();
    key('Tab'); await pause(400); key('Tab');
    return 'navigation setup click followed by two Tabs';
  });
  await phase('Command palette and query', async()=>{
    key('ctrl+k'); const palette=page!.getByRole('dialog',{name:/command palette/i}); await palette.waitFor();
    type('gagarin'); await palette.getByRole('option').first().waitFor();
    return 'Ctrl+K / gagarin';
  });
  await phase('Palette arrows and Escape', async()=>{
    key('Down'); await pause(500); key('Up'); await pause(500); key('Escape');
    await page!.getByRole('dialog',{name:/command palette/i}).waitFor({state:'hidden'});
    return 'ArrowDown / ArrowUp / Escape';
  });
  if(!results.some(r => (r as {speechRequests:string[]}).speechRequests.length > 0)) throw new Error('No Orca speech requests captured during test phases; reader verification not established');
} finally { await browser.close(); app.stop(); }
