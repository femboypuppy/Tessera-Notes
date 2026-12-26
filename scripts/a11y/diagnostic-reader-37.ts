/** Disposable real-reader diagnostic: the synthetic demo only, no product or lockfile changes. */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { chromium, type Locator, type Page } from '@playwright/test';
import { serveApp } from '../lib/serve-app.ts';

type Driver = {
  start(): Promise<void>;
  stop(): Promise<void>;
  version(): string;
  press(key: string): Promise<void>;
  type(text: string): Promise<void>;
  beginSpeech(): Promise<void>;
  speech(): Promise<string[]>;
  readFocused?(): Promise<void>;
};
type PhaseOutcome = {
  inputRoute: string;
  expectedSpeech?: string;
  detail?: unknown;
};

const kind = process.env.READER_KIND;
if (kind !== 'orca' && kind !== 'voiceover') throw new Error('READER_KIND must be orca or voiceover');
const dir = 'reports/' + kind + '-37-followup/' + (process.env.READER_RUN ?? 'single');
mkdirSync(dir, { recursive: true });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const escapePattern = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const trace = (page: Page) => page.evaluate(() => {
  const events = (window as Window & { readerTrace?: unknown[] }).readerTrace ?? [];
  return events.splice(0, events.length);
});
const focus = (page: Page) => page.evaluate(() => {
  const e = document.activeElement;
  return { tag: e?.tagName, label: e?.getAttribute('aria-label'), role: e?.getAttribute('role'),
    text: e?.textContent?.trim().slice(0, 100), active: e?.getAttribute('aria-activedescendant'),
    documentFocused: document.hasFocus() };
});

async function createDriver(): Promise<Driver> {
  if (kind === 'orca') {
    const log = process.env.ORCA_LOG;
    if (!log) throw new Error('ORCA_LOG required');
    const raw = () => readFileSync(log, 'utf8');
    let offset = 0;
    const keys: Record<string, string> = { Enter: 'Return', ArrowUp: 'Up', ArrowDown: 'Down', 'Mod+k': 'ctrl+k' };
    return {
      async start() { raw(); },
      async stop() { /* workflow owns Orca */ },
      version: () => execFileSync('orca', ['--version'], { encoding: 'utf8' }).trim(),
      async press(k) { execFileSync('xdotool', ['key', '--clearmodifiers', keys[k] ?? k]); },
      async type(t) { execFileSync('xdotool', ['type', '--clearmodifiers', '--delay', '100', t]); },
      async beginSpeech() { offset = raw().length; },
      async speech() {
        return raw().slice(offset).split('\n').filter(line =>
          /SPEECH OUTPUT|SPEECH DISPATCHER.*Speaking|SPEAKING:|SPEECH MANAGER.*Speak/i.test(line)).slice(0, 120);
      },
    };
  }
  const toolDir = process.env.GUIDEPUP_TOOL_DIR;
  if (!toolDir) throw new Error('GUIDEPUP_TOOL_DIR required');
  const require = createRequire(path.join(toolDir, 'package.json'));
  const { voiceOver } = await import(pathToFileURL(require.resolve('@guidepup/guidepup')).href);
  return {
    async start() { await voiceOver.start(); },
    async stop() { await voiceOver.stop(); },
    version: () => String(voiceOver.version),
    async press(k) { await voiceOver.press(k === 'Mod+k' ? 'Command+k' : k); },
    async type(t) { await voiceOver.type(t); },
    async beginSpeech() { await voiceOver.clearSpokenPhraseLog(); },
    async speech() { return await voiceOver.spokenPhraseLog(); },
    async readFocused() {
      await voiceOver.perform(voiceOver.keyboardCommands.moveCursorToKeyboardFocus);
    },
  };
}

const results: Array<Record<string, unknown>> = [];
const meta: Record<string, unknown> = {
  commit: process.env.GITHUB_SHA, os: process.platform, reader: kind, status: 'not started',
};
const save = () => writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ meta, results }, null, 2));
save();
let app: Awaited<ReturnType<typeof serveApp>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let reader: Driver | undefined;
let started = false;
try {
  reader = await createDriver();
  app = await serveApp(process.env.READER_APP_URL || undefined);
  browser = await chromium.launch({ headless: false, args: ['--force-renderer-accessibility'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(12000);
  await page.addInitScript(() => {
    const events: unknown[] = [];
    (window as Window & { readerTrace?: unknown[] }).readerTrace = events;
    function describe(element: EventTarget | null) {
      if (!(element instanceof Element)) return null;
      return { tag: element.tagName, role: element.getAttribute('role'),
        label: element.getAttribute('aria-label'), active: element.getAttribute('aria-activedescendant'),
        card: element.getAttribute('data-card-id') };
    }
    function record(event: Event) {
      const entry = { type: event.type, key: event instanceof KeyboardEvent ? event.key : undefined,
        target: describe(event.target), activeElement: describe(document.activeElement),
        defaultPrevented: event.defaultPrevented, trusted: event.isTrusted };
      if (events.length < 500) events.push(entry);
      queueMicrotask(() => { entry.defaultPrevented = event.defaultPrevented; });
    }
    document.addEventListener('keydown', record, true);
    document.addEventListener('focusin', record, true);
  });
  const fixture = `<!doctype html><html lang="en"><title>Calibration semantic test</title><body>
      <h1>Calibration test page</h1>
      <button id="control-button">Calibration launch control</button>
      <label for="control-input">Calibration search input</label>
      <input id="control-input" role="combobox" aria-expanded="true" aria-controls="control-list"
        aria-activedescendant="control-option-one" aria-autocomplete="list" aria-describedby="control-help"/>
      <p id="control-help">Calibration result navigation instructions</p>
      <div id="control-list" role="listbox" aria-label="Calibration results">
        <div id="control-option-one" role="option" aria-selected="true">Calibration first choice</div>
        <div id="control-option-two" role="option" aria-selected="false">Calibration second choice</div>
      </div>
      <script>
      document.getElementById('control-input').addEventListener('keydown', function(e) {
         if (e.key !== 'ArrowDown') return;
         e.preventDefault();
         const one = document.getElementById('control-option-one');
         const two = document.getElementById('control-option-two');
         one.setAttribute('aria-selected','false');
         two.setAttribute('aria-selected','true');
         this.setAttribute('aria-activedescendant','control-option-two');
      });
      </script></body></html>`;
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(fixture));
  await page.bringToFront();
  await reader.start();
  started = true;
  // Guidepup VoiceOver startup activates the reader app itself. Restore the browser before keys.
  await page.bringToFront();
  Object.assign(meta, { readerVersion: reader.version(), browser: browser.version(), status: 'started' });
  save();
  await pause(2500);

  const cdp = await page.context().newCDPSession(page);
  async function inspectAccessibility(name: string) {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const targets = nodes.filter(node => !node.ignored && (node.properties?.some(prop => prop.name === 'focused' && prop.value?.value) ||
      /calibration|tessera|demo workspace|command palette|gagarin|apollo|skip to content|change icon/i.test(node.name?.value ?? '')));
    let atspi;
    try {
      atspi = JSON.parse(execFileSync('/usr/bin/python3', ['scripts/a11y/diagnostic-atspi-37.py'], {encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024}));
    } catch (error) {
      atspi = { error: String(error) };
    }
    const snapshot = {name, utc: new Date().toISOString(), chromium: targets.slice(0,120).map(node=>({role:node.role?.value,name:node.name?.value,description:node.description?.value,
      properties:node.properties?.filter(prop=>['focused','selected','activedescendant','expanded'].includes(prop.name))})), atspi};
    writeFileSync(path.join(dir, 'snapshot-' + name + '.json'), JSON.stringify(snapshot,null,2));
    console.log(JSON.stringify(snapshot));
  }

  const active = (locator: Locator) => locator.evaluate(e => e === document.activeElement || e.contains(document.activeElement));
  async function tabTo(target: Locator): Promise<string> {
    await target.waitFor();
    for (let n = 0; n < 32; n++) {
      if (await active(target)) return n === 0 ? 'already focused' : 'reader keyboard Tab';
      await reader!.press('Tab');
      await pause(kind === 'voiceover' ? 350 : 150);
    }
    await target.focus();
    await pause(800);
    if (!await active(target)) throw new Error('Target could not acquire DOM focus');
    return 'programmatic setup focus; keyboard navigation not verified';
  }
  async function ensureFocus(target: Locator) {
    await target.waitFor();
    if (await active(target)) return 'already focused';
    await target.focus();
    await pause(800);
    if (!await active(target)) throw new Error('Target could not acquire DOM focus');
    return 'programmatic setup focus; keyboard navigation not verified';
  }
  async function phase(name: string, action: () => Promise<PhaseOutcome>) {
    await pause(350);
    const startedAt=new Date().toISOString();
    await reader!.beginSpeech();
    await trace(page);
    const before = await focus(page);
    let outcome: PhaseOutcome | undefined;
    let error: string | undefined;
    try { outcome = await action(); } catch (e) { error = String(e); }
    await pause(2300);
    const speech = await reader!.speech();
    const expectedSpeechMatch = outcome?.expectedSpeech
      ? new RegExp(outcome.expectedSpeech, 'i').test(speech.join('\n')) : undefined;
    const result = { name, startedAt, endedAt:new Date().toISOString(), outcome, error, before, after: await focus(page),
      events: await trace(page), speech, expectedSpeechMatch };
    results.push(result);
    console.log(JSON.stringify(result));
    save();
    return result;
  }

  // Positive semantic control: same real reader/browser/session, no forced focus.
  const controlButton=page.getByRole('button',{name:'Calibration launch control'});
  const controlInput=page.getByRole('combobox',{name:'Calibration search input'});
  await phase('Control native button Tab',async()=>{await reader!.press('Tab');await pause(500);
    return {inputRoute:'native Tab',expectedSpeech:'Calibration launch control',detail:{focused:await active(controlButton)}};});
  await inspectAccessibility('control-button');
  await phase('Control native combobox Tab',async()=>{await reader!.press('Tab');await pause(500);
    return {inputRoute:'native Tab',expectedSpeech:'Calibration search input',detail:{focused:await active(controlInput)}};});
  await inspectAccessibility('control-input');
  // Report explicit mode speech separately; do not infer mode from DOM focus.
  await phase('Control native Orca focus mode toggle',async()=>{await reader!.press('Insert+a');await pause(500);
    return {inputRoute:'native Insert+A',expectedSpeech:'Focus mode',detail:{focused:await active(controlInput)}};});
  await phase('Control native result selection',async()=>{await reader!.press('ArrowDown');await pause(600);
    return {inputRoute:'native ArrowDown',expectedSpeech:'Calibration second choice',detail:{focused:await active(controlInput),
      active:await controlInput.getAttribute('aria-activedescendant')}};});
  await inspectAccessibility('control-result');
  // Navigate to the application in the same browser and accessibility bus.
  await page.goto(app.url);
  await page.bringToFront();
  await pause(2500);
  const demo = page.getByRole('button', { name: /Open the demo workspace/ });
  const focusDemo = await phase('Onboarding demo native Tab', async () => ({ inputRoute: await tabTo(demo), expectedSpeech: 'Open the demo workspace' }));
  if (focusDemo.error || focusDemo.outcome?.inputRoute.includes('programmatic')) throw new Error('Demo native focus failed; do not recover with a click');
  await inspectAccessibility('app-demo');
  const title = page.getByRole('textbox', { name: 'Page title' });
  const activated = await phase('Onboarding native Enter', async () => {
    await reader!.press('Enter');
    await title.waitFor();
    if (await title.inputValue() !== 'Welcome to Tessera') throw new Error('Welcome title not loaded');
    return { inputRoute:'native reader Enter, no fallback', detail: {title:await title.inputValue()} };
  });
  if (activated.error) throw new Error('Keyboard activation failed; no recovery');
  const skip=page.getByRole('link',{name:'Skip to content'});
  await phase('First unassisted Tab', async () => {await reader!.press('Tab');return {inputRoute:'native Tab',expectedSpeech:'Skip to content',detail:{skipFocused:await active(skip)}};});
  if (await active(skip)) await phase('Skip link native Enter',async()=>{await reader!.press('Enter');return {inputRoute:'native Enter',detail:{mainFocused:await page.locator('main#main').evaluate(el=>el===document.activeElement)}};});
  if (await page.locator('main#main').evaluate(el=>el===document.activeElement)) await phase('First content Tab',async()=>{await reader!.press('Tab');return {inputRoute:'native Tab',expectedSpeech:'Change icon'};});
  const opener=await focus(page);
  const palette=page.getByRole('dialog',{name:/command palette/i});
  const input=page.getByRole('combobox',{name:'Command palette'});
  const opened=await phase('Palette native shortcut and label',async()=>{await reader!.press('Mod+k');await palette.waitFor();return {inputRoute:'native Mod+K, no forced focus',expectedSpeech:'Command palette',detail:{inputFocused:await active(input)}};});
  if (opened.error || !await active(input)) throw new Error('Palette keyboard focus unavailable; no forced recovery');
  await inspectAccessibility('app-palette');
  await phase('Palette idle announcement window',async()=>{await pause(4500);return {inputRoute:'observe only',detail:{inputFocused:await active(input)}};});
  // Orca documents Insert+A in desktop layout as the browse/focus mode toggle.
  // Never infer that DOM focus proves reader focus mode; record Orca's own utterance.
  // https://help.gnome.org/orca/commands_reading.html
  // https://help.gnome.org/orca/howto_the_orca_modifier.html
  if(kind==='orca') {
    const switchMode=async()=>phase('Orca native mode toggle on focused combobox',async()=>{
      await reader!.press('Insert+a');
      await pause(500);
      return {inputRoute:'native Orca desktop Insert+A',expectedSpeech:'Focus mode',detail:{inputFocused:await active(input)}};
    });
    let mode=await switchMode();
    const modeAnnouncement=()=>mode.speech.filter(line=>/SPEECH OUTPUT:.*(?:Focus|Browse) mode/i.test(line)).at(-1)??'';
    if(/Browse mode/i.test(modeAnnouncement())&&!/Focus mode/i.test(modeAnnouncement())&&await active(input)) {
      // Only retry if the first toggle explicitly entered browse mode.
      mode=await switchMode();
    }
    meta.explicitFocusMode=/Focus mode/i.test(modeAnnouncement());
    meta.focusModeAnnouncement=modeAnnouncement();
    save();
    if(!await active(input)) console.warn('Orca mode switch left input DOM focus; preserve observation and do not force focus.');
  }
  const selected=async()=>input.evaluate(el=>{const id=el.getAttribute('aria-activedescendant');const opt=id?document.getElementById(id):null;return {id,name:opt?.getAttribute('aria-label')??opt?.textContent?.trim()??null,selected:opt?.getAttribute('aria-selected')??null};});
  const gagarin=await phase('Palette full Gagarin query',async()=>{await reader!.type('gagarin');const actual=await input.inputValue();if(actual!=='gagarin')throw new Error('Native typing did not reach query: '+JSON.stringify(actual));await palette.getByRole('option').first().waitFor();await pause(750);return {inputRoute:'native typing',expectedSpeech:'Gagarin',detail:{query:await input.inputValue(),activeOption:await selected(),options:await palette.getByRole('option').count()}};});
  if(gagarin.error || !await active(input)) await phase('Palette user keyboard return to search',async()=>{for(let i=0;i<3&&!await active(input);i++){await reader!.press('shift+Tab');await pause(500);}return {inputRoute:'native Shift+Tab only, separate from initial route',detail:{inputFocused:await active(input)}};});
  if(await active(input)) await phase('Palette Apollo query (multiple results)',async()=>{await reader!.press('ctrl+a');await reader!.type('apollo');const actual=await input.inputValue();if(actual!=='apollo')throw new Error('Native replacement did not reach query: '+JSON.stringify(actual));await palette.getByRole('option').first().waitFor();await pause(750);return {inputRoute:'native typing',expectedSpeech:'Apollo',detail:{query:await input.inputValue(),activeOption:await selected(),options:await palette.getByRole('option').count()}};});
  if(await active(input)&&await input.inputValue()==='apollo'&&await palette.getByRole('option').count()>1)await phase('Palette next result actual speech',async()=>{const before=await selected();await reader!.press('ArrowDown');await pause(300);const after=await selected();return {inputRoute:'native ArrowDown',expectedSpeech:after.name?escapePattern(after.name.split('·')[0].trim()):'Apollo',detail:{before,after,selectionChanged:before.id!==after.id,inputFocused:await active(input)}};});
  await inspectAccessibility('app-result');
  await phase('Palette return focus',async()=>{await reader!.press('Escape');await pause(500);return {inputRoute:'native Escape; no fallback',detail:{dismissed:!await palette.isVisible(),opener,after:await focus(page)}};});
  const speechAvailable = results.some(r => Array.isArray(r.speech) && r.speech.length > 0);
  meta.status = speechAvailable ? 'diagnostic completed; interpret each phase independently' : 'no actual reader speech captured';
  meta.speechAvailable = speechAvailable;
  save();
  if (!speechAvailable) throw new Error('Actual-reader speech unavailable; do not infer verification from accessibility tree');
} catch (error) {
  meta.error = String(error);
  if (!started) meta.status = 'reader startup or environment unavailable';
  save();
  throw error;
} finally {
  try { if (started) await reader?.stop(); }
  finally { await browser?.close(); app?.stop(); }
}
