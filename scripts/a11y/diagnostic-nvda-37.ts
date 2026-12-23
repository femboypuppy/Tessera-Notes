/** One isolated actual NVDA walkthrough, no changes to application or dependency lock. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { chromium, type Locator } from '@playwright/test';
import { serveApp } from '../lib/serve-app.ts';

const toolDir=process.env.GUIDEPUP_TOOL_DIR;
if (!toolDir) throw new Error('GUIDEPUP_TOOL_DIR missing');
const require=createRequire(path.join(toolDir,'package.json'));
const {nvda}=await import(pathToFileURL(require.resolve('@guidepup/guidepup')).href);
const dir='reports/nvda-37'; mkdirSync(dir,{recursive:true});
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const app=await serveApp();
const browser=await chromium.launch({headless:false,args:['--force-renderer-accessibility']});
const page=await browser.newPage({viewport:{width:1280,height:800}});
page.setDefaultTimeout(10000);
const results: Array<{name:string;outcome?:unknown;error?:string;focus?:unknown;speech:unknown[]}>=[];
let started=false;
try {
  await page.addInitScript(() => {
    const trace: Array<Record<string, unknown>> = [];
    Object.defineProperty(window, '__readerEscapeTrace', {value:trace});
    document.addEventListener('keydown', event => {
      if(event.key!=='Escape') return;
      const target = event.target instanceof Element ? event.target : null;
      const entry = {key:event.key, target:target?.tagName, label:target?.getAttribute('aria-label'),
        role:target?.getAttribute('role'), trusted:event.isTrusted, defaultPrevented:event.defaultPrevented};
      trace.push(entry);
      queueMicrotask(() => {entry.defaultPrevented=event.defaultPrevented;});
    }, true);
  });
  await page.goto(app.url); await page.bringToFront();
  await nvda.start(); started=true;
  const meta={commit:process.env.GITHUB_SHA,os:process.platform,reader:nvda.name,readerVersion:nvda.version,browser:browser.version()};
  await pause(1200);
  const focus=()=>page.evaluate(()=>{const e=document.activeElement;return {tag:e?.tagName, label:e?.getAttribute('aria-label'),role:e?.getAttribute('role'),text:e?.textContent?.trim().slice(0,100),value:e instanceof HTMLInputElement||e instanceof HTMLTextAreaElement?e.value:undefined,active:e?.getAttribute('aria-activedescendant')}});
  async function checkFocus(target:Locator){await target.waitFor();return target.evaluate(e=>document.activeElement===e||e.contains(document.activeElement))}
  async function tabTo(target:Locator) {
    await target.waitFor();
    for(let i=0;i<30;i++){if(await checkFocus(target))return 'keyboard Tab';await nvda.press('Tab'); await pause(200)}
    await target.focus(); await pause(800);
    return 'programmatic setup focus; keyboard route not verified';
  }
  async function escapeTrace() {
    return page.evaluate(()=> (window as unknown as {__readerEscapeTrace:unknown[]}).__readerEscapeTrace.slice());
  }
  async function escapeDiagnostic(target:Locator) {
    await target.waitFor();
    const attempts: Array<{method:string;visible:boolean;events:unknown[];focus:unknown;speech:unknown}>=[];
    async function attempt(method:string,press:()=>Promise<unknown>) {
      const before=(await escapeTrace()).length;
      await nvda.clearSpokenPhraseLog();
      await press(); await pause(900);
      const visible=await target.isVisible();
      attempts.push({method,visible,events:(await escapeTrace()).slice(before),focus:await focus(),speech:await nvda.spokenPhraseLog()});
      return visible;
    }
    let open=await attempt('Actual NVDA Escape (auto mode)',()=>nvda.press('Escape'));
    if(open) open=await attempt('Actual NVDA second Escape',()=>nvda.press('Escape'));
    if(open) open=await attempt('Actual NVDA pass-next-key Escape',async()=>{
      await nvda.perform(nvda.keyboardCommands.ignoreNextKeyCombination);
      await nvda.press('Escape');
    });
    if(open) open=await attempt('Playwright Escape diagnostic control (not real-reader key)',()=>page.keyboard.press('Escape'));
    return {dismissed:!open,attempts};
  }
  async function phase(name:string,action:()=>Promise<unknown>){
    await nvda.clearSpokenPhraseLog();
    let outcome:unknown,error:string|undefined;
    try{outcome=await action()}catch(e){error=String(e)}
    await pause(1200);
    const speech=await nvda.spokenPhraseLog();
    const result={name,outcome,error,focus:await focus().catch(()=>null),speech:Array.isArray(speech)?speech.slice(0,120):[]};
    results.push(result); console.log(JSON.stringify(result));
    writeFileSync(dir+'/results.json',JSON.stringify({meta,results},null,2));
  }
  const sidebar=page.getByRole('navigation',{name:'Sidebar'});
  const tree=sidebar.getByRole('tree',{name:'Pages'});
  const demo=page.getByRole('button',{name:/Open the demo workspace/});
  await phase('Onboarding demo focus',async()=>tabTo(demo));
  await phase('Onboarding keyboard activation',async()=>{
    if(!await checkFocus(demo))throw new Error('Demo button not focused');
    await nvda.press('Enter'); await tree.getByRole('treeitem',{name:'Welcome to Tessera',exact:true}).waitFor();return 'demo opened';
  });
  await phase('Scratch note and editor',async()=>{
    await sidebar.getByRole('button',{name:'New page',exact:true}).first().click();
    const title=page.getByRole('textbox',{name:'Page title'});
    await title.waitFor(); await title.focus(); await pause(1000);
    await nvda.type('Reader test scratch'); await nvda.press('Enter');
    const box=page.getByRole('textbox',{name:'Page content'});await box.waitFor();if(!await checkFocus(box))await box.focus(); await pause(600);
    return 'setup click followed by NVDA keyboard typing';
  });
  await phase('Slash menu',async()=>{
    await nvda.type('/to-do');await page.getByRole('listbox',{name:'Insert a block'}).waitFor();await pause(600);return 'typed /to-do';
  });
  await phase('Slash menu arrows and Enter',async()=>{
    await nvda.press('ArrowDown'); await pause(500);await nvda.press('ArrowUp');await pause(500);await nvda.press('Enter');
    await page.getByRole('listbox',{name:'Insert a block'}).waitFor({state:'hidden'});return 'arrow and Enter';
  });
  await phase('Wikilink suggestions',async()=>{
    await nvda.type('[[saturn');await page.getByRole('listbox',{name:/link to a page/i}).waitFor();
    await pause(600);return 'typed [[saturn';
  });
  await phase('Wikilink arrow and Escape',async()=>{
    await nvda.press('ArrowDown');await pause(500);return escapeDiagnostic(page.getByRole('listbox',{name:/link to a page/i}));
  });
  await phase('Projects database',async()=>{
    await tree.getByRole('treeitem',{name:'Projects',exact:true}).click();
    const group=page.locator('section[data-group-key]').first();await group.waitFor();
    const control=group.getByRole('button').first();await control.waitFor();await control.focus();await pause(600);await nvda.press('Tab');return 'navigation setup click/programmatic group focus then Tab';
  });
  await phase('Database card focus',async()=>{
    const card=page.locator('[data-card-id][role=button]').first();await card.waitFor();
    const route=await tabTo(card); await pause(600);
    return {route,cardName:await card.getAttribute('aria-label'),visibleTitle:(await card.innerText()).split('\n')[0]};
  });
  await phase('Database card activation and close',async()=>{
    const card=page.locator('[data-card-id][role=button]').first();
    if(!await checkFocus(card))throw new Error('Card not focused');
    await nvda.press('Enter');const dialog=page.getByRole('dialog');await dialog.waitFor();
    const title=await dialog.getAttribute('aria-label');await pause(600);
    return {title,dialogVisible:true,escape:await escapeDiagnostic(dialog)};
  });
  const paletteOpener=page.locator('[data-card-id][role=button]').first();
  await phase('Palette label',async()=>{
    if(!await checkFocus(paletteOpener))throw new Error('Expected Projects card focused before shortcut');
    await nvda.press('Control+k');const dialog=page.getByRole('dialog',{name:/command palette/i});await dialog.waitFor();
    const input=dialog.getByRole('combobox');await input.waitFor();if(!await checkFocus(input))await input.focus();await pause(1200);return 'palette focused';
  });
  await phase('Palette search',async()=>{
    const input=page.getByRole('combobox',{name:'Command palette'});if(!await checkFocus(input))await input.focus();await pause(700);
    await nvda.type('gagarin');await page.getByRole('dialog',{name:/command palette/i}).getByRole('option').first().waitFor();
    const val=await input.inputValue();if(val!=='gagarin')throw new Error('Query did not reach input: '+val);
    return 'confirmed full gagarin query';
  });
  await phase('Palette arrows and Escape',async()=>{
    await nvda.press('ArrowDown');await pause(500);await nvda.press('ArrowUp');await pause(500);
    const escape=await escapeDiagnostic(page.getByRole('dialog',{name:/command palette/i}));
    const openerRestored=await checkFocus(paletteOpener);
    return {escape,openerRestored};

  });
  const paletteResult=results.find(r=>r.name==='Palette arrows and Escape')?.outcome as {escape?:{dismissed:boolean;attempts:Array<{method:string}>};openerRestored?:boolean}|undefined;
  if(!paletteResult?.escape?.dismissed || !paletteResult.openerRestored || !paletteResult.escape.attempts.at(-1)?.method.startsWith('Actual NVDA')) throw new Error('Actual NVDA palette cancellation did not restore Projects card focus');
  if(!results.some(r=>r.speech.some(s=>/Page content|Insert a block|Saturn|Command palette|Open the demo workspace/i.test(String(s)))))throw new Error('No matching actual NVDA phrases; real-reader verification not established');
} finally {try{if(started)await nvda.stop()}finally{await browser.close();app.stop()}}
