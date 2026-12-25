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
  activateApp?(): Promise<void>;
  cursorText?(): Promise<string>;
  act?(): Promise<void>;
  interact?(): Promise<void>;
  passKey?(key: string): Promise<void>;
};
type PhaseOutcome = {
  inputRoute: string;
  expectedSpeech?: string;
  detail?: unknown;
};

const kind = process.env.READER_KIND;
if (kind !== 'orca' && kind !== 'voiceover') throw new Error('READER_KIND must be orca or voiceover');
const dir = 'reports/' + kind + '-37-followup';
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
  const { voiceOver, macOSActivate } = await import(pathToFileURL(require.resolve('@guidepup/guidepup')).href);
  const executable = chromium.executablePath();
  const appEnd = executable.indexOf('.app/');
  if (appEnd < 0) throw new Error('Cannot identify the exact Chromium application: ' + executable);
  const application = executable.slice(0, appEnd + 4);
  const keyboardOptions = { application };
  console.log('Targeted native keyboard application: ' + application);
  return {
    async start() { await voiceOver.start(); },
    async stop() { await voiceOver.stop(); },
    version: () => String(voiceOver.version),
    async activateApp() { await macOSActivate(application); },
    async press(k) { await voiceOver.press(k === 'Mod+k' ? 'Command+k' : k, keyboardOptions); },
    async type(t) { await voiceOver.type(t, keyboardOptions); },
    async cursorText() { return await voiceOver.itemText(); },
    async act() { await voiceOver.act(); },
    async interact() { await voiceOver.interact(); },
    async passKey(k) {
      await voiceOver.perform(voiceOver.keyboardCommands.ignoreNextKeyCombination);
      await voiceOver.press(k === 'Mod+k' ? 'Command+k' : k, keyboardOptions);
    },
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
  app = await serveApp(process.env.READER_APP_URL);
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
  await page.goto(app.url);
  await page.bringToFront();
  await reader.start();
  started = true;
  // Guidepup VoiceOver startup activates the reader app itself. Restore the browser before keys.
  await reader.activateApp?.();
  await page.bringToFront();
  Object.assign(meta, { readerVersion: reader.version(), browser: browser.version(), status: 'started' });
  save();
  await pause(2500);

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
    let cursor: string | undefined;
    try { cursor = await reader!.cursorText?.(); } catch { /* diagnostic field only */ }
    const result = { name, outcome, error, before, after: await focus(page), cursor,
      events: await trace(page), speech, expectedSpeechMatch };
    results.push(result);
    console.log(JSON.stringify(result));
    save();
    return result;
  }

  const sidebar = page.getByRole('navigation', { name: 'Sidebar' });
  const tree = sidebar.getByRole('tree', { name: 'Pages' });
  const welcome = tree.getByRole('treeitem', { name: 'Welcome to Tessera', exact: true });
  const demo = page.getByRole('button', { name: /Open the demo workspace/ });
  const demoFocus = await phase('Onboarding demo button focus', async () => ({ inputRoute: await tabTo(demo), expectedSpeech: 'Open the demo workspace' }));
  if (reader.readFocused) await phase('Onboarding explicit VoiceOver focus read', async () => {
    await reader!.readFocused!();
    return { inputRoute: 'reader command: move cursor to keyboard focus', expectedSpeech: 'Open the demo workspace' };
  });
  const activation = await phase('Onboarding native VoiceOver activation', async () => {
    const route = await ensureFocus(demo);
    if (!reader!.act || !reader!.readFocused || !reader!.cursorText) throw new Error('VoiceOver native action unavailable');
    await reader!.readFocused();
    const cursor = await reader!.cursorText();
    if (!/Open the demo workspace/i.test(cursor)) throw new Error('VoiceOver cursor does not identify demo button: ' + cursor);
    await reader!.act();
    await welcome.waitFor();
    return { inputRoute: route + ', native VoiceOver default action', detail: { cursor, demoOpened: true } };
  });
  if (process.env.READER_FIRST_TAB_ONLY === '1') {
    if (demoFocus.error || demoFocus.outcome?.inputRoute.includes('programmatic') || activation.error) {
      throw new Error('Native onboarding setup did not complete; no click or focus recovery attempted');
    }
    const title = page.getByRole('textbox', { name: 'Page title' });
    await title.waitFor();
    if (await title.inputValue() !== 'Welcome to Tessera') throw new Error('Welcome title not loaded');
    await page.locator('main#main').waitFor();
    const skip = page.getByRole('link', { name: 'Skip to content' });
    await phase('First-run settled workspace before Tab', async () => ({ inputRoute: 'observe only, no click or focus', detail: { title: await title.inputValue() } }));
    const first = await phase('First-run native Tab', async () => {
      await reader!.press('Tab');
      await pause(500);
      return { inputRoute: 'targeted native Tab, no fallback', expectedSpeech: 'Skip to content', detail: { skipFocused: await active(skip) } };
    });
    if (!first.error && await active(skip)) {
      await phase('First-run skip action', async () => {
        const cursorBefore = await reader!.cursorText?.();
        if (/Skip to content/i.test(cursorBefore ?? '') && reader!.act) {
          await reader!.act();
          await pause(500);
          return { inputRoute: 'native VoiceOver default action', detail: { cursorBefore, mainFocused: await page.locator('main#main').evaluate(el => el === document.activeElement) } };
        }
        await reader!.press('Enter');
        await pause(500);
        return { inputRoute: 'targeted native Enter (cursor mismatch), no fallback', detail: { cursorBefore, mainFocused: await page.locator('main#main').evaluate(el => el === document.activeElement) } };
      });
      if (await page.locator('main#main').evaluate(el => el === document.activeElement)) {
        await phase('First-run native Tab after skip', async () => {
          await reader!.press('Tab');
          return { inputRoute: 'targeted native Tab, no fallback', expectedSpeech: 'Change icon' };
        });
      }
    }
  } else {
  // Independent scenarios still run after a broken activation. Report mouse setup separately.
  if (!await welcome.isVisible()) await phase('Recover demo setup', async () => {
    await demo.click();
    await welcome.waitFor();
    return { inputRoute: 'programmatic click; keyboard activation failed' };
  });

  await phase('Editor scratch note', async () => {
    await sidebar.getByRole('button', { name: 'New page', exact: true }).first().click();
    const title = page.getByRole('textbox', { name: 'Page title' });
    await ensureFocus(title);
    await reader!.activateApp?.();
    await reader!.type('Reader test scratch');
    if (await title.inputValue() !== 'Reader test scratch') throw new Error('Native typing did not reach page title');
    await reader!.press('Enter');
    return { inputRoute: 'click setup; reader typing and Enter' };
  });
  const editor = page.getByRole('textbox', { name: 'Page content' });
  await phase('Editor content focus', async () => ({ inputRoute: await ensureFocus(editor), expectedSpeech: 'Page content' }));
  if (reader.readFocused) await phase('Editor explicit VoiceOver focus read', async () => {
    await reader!.readFocused!();
    return { inputRoute: 'reader command: move cursor to keyboard focus', expectedSpeech: 'Page content' };
  });
  const slash = page.getByRole('listbox', { name: 'Insert a block' });
  const wiki = page.getByRole('listbox', { name: /link to a page/i });
  await phase('Slash menu', async () => {
    await ensureFocus(editor);
    await reader!.activateApp?.();
    await reader!.type('/to-do');
    await slash.waitFor();
    return { inputRoute: 'reader typing', expectedSpeech: 'Insert a block|To.do list' };
  });
  await phase('Slash menu arrow and Enter', async () => {
    await slash.waitFor();
    await reader!.press('ArrowDown'); await pause(450);
    await reader!.press('ArrowUp'); await pause(450);
    await reader!.press('Enter');
    await slash.waitFor({ state: 'hidden' });
    return { inputRoute: 'reader arrows and Enter', detail: 'Menu dismissed on selection' };
  });
  await phase('Wikilink suggestions', async () => {
    if (await slash.isVisible()) await reader!.press('Escape');
    await ensureFocus(editor);
    await reader!.type('[[saturn');
    await wiki.waitFor();
    return { inputRoute: 'reader typing', expectedSpeech: 'Saturn' };
  });
  async function tryEscape(menu: Locator) {
    await menu.waitFor();
    await reader!.press('ArrowDown'); await pause(450);
    await reader!.press('Escape');
    await pause(800);
    const readerDismissed = !await menu.isVisible();
    const readerEvents = await trace(page);
    const readerFocus = await focus(page);
    // Native pass-next-key control is distinct from unassisted reader input; never use CDP fallback.
    let passKeyDismissed: boolean | undefined;
    let passKeyEvents: unknown;
    if (!readerDismissed && reader!.passKey) {
      await reader!.passKey('Escape'); await pause(800);
      passKeyDismissed = !await menu.isVisible();
      passKeyEvents = await trace(page);
    }
    return { readerDismissed, readerEvents, readerFocus, passKeyDismissed, passKeyEvents };
  }
  await phase('Wikilink Escape routing', async () => ({
    inputRoute: 'reader arrow/Escape; separate native pass-next-key control if still visible', detail: await tryEscape(wiki),
  }));

  const projects = tree.getByRole('treeitem', { name: 'Projects', exact: true });
  await phase('Database board setup', async () => {
    await projects.click();
    await page.locator('section[data-group-key]').first().waitFor();
    return { inputRoute: 'programmatic navigation click, not a keyboard route' };
  });
  const card = page.locator('section[data-group-key] [data-card-id][role="button"]').first();
  let title = '';
  await phase('Database card focus', async () => {
    await card.waitFor();
    title = (await card.getAttribute('aria-label')) ?? '';
    if (!title) throw new Error('Board card lacks accessible label');
    // Nearby tab sequence rather than starting in unrelated browser chrome.
    const group = card.locator('xpath=ancestor::section[@data-group-key]').first();
    const headingButton = group.getByRole('button', { name: /^New:/ }).first();
    let route = 'card itself';
    if (await headingButton.count() && await headingButton.isVisible()) {
      await ensureFocus(headingButton);
      route = 'programmatic setup at group New button; then ';
    }
    return { inputRoute: route + await tabTo(card), expectedSpeech: escapePattern(title), detail: { title } };
  });
  if (reader.readFocused) await phase('Database explicit VoiceOver focus read', async () => {
    await reader!.readFocused!();
    return { inputRoute: 'reader command: move cursor to keyboard focus', expectedSpeech: title ? escapePattern(title) : undefined };
  });
  const dialog = () => page.getByRole('dialog', { name: title, exact: true });
  await phase('Database card Enter opens row', async () => {
    if (!title) throw new Error('No named card selected');
    const route = await ensureFocus(card);
    await reader!.press('Enter');
    await dialog().waitFor();
    return { inputRoute: route + ', targeted native Enter', expectedSpeech: escapePattern(title) };
  });
  await phase('Database row close and focus return', async () => {
    if (!title) throw new Error('No named card selected');
    await dialog().waitFor();
    await reader!.press('Escape');
    await pause(800);
    const readerDismissed = !await dialog().isVisible();
    const readerEvents = await trace(page);
    const readerFocus = await focus(page);
    if (!readerDismissed) await dialog().getByRole('button', { name: /close/i }).first().click();
    await dialog().waitFor({ state: 'hidden' });
    return { inputRoute: 'reader Escape; fallback click if needed', detail: {
      readerDismissed, readerEvents, readerFocus, cardFocusedAfterClose: await active(card),
    } };
  });

  const palette = page.getByRole('dialog', { name: /command palette/i });
  const paletteInput = page.getByRole('combobox', { name: 'Command palette' });
  await phase('Command palette open and focus', async () => {
    await reader!.press('Mod+k');
    await palette.waitFor();
    return { inputRoute: 'reader shortcut; ' + await ensureFocus(paletteInput), expectedSpeech: 'Command palette' };
  });
  if (reader.readFocused) await phase('Palette explicit VoiceOver focus read', async () => {
    await reader!.readFocused!();
    return { inputRoute: 'reader command: move cursor to keyboard focus', expectedSpeech: 'Command palette' };
  });
  await phase('Command palette full gagarin query', async () => {
    const route = await ensureFocus(paletteInput);
    await reader!.activateApp?.();
    await reader!.type('gagarin');
    const value = await paletteInput.inputValue();
    if (value !== 'gagarin') throw new Error('Full query did not reach input: ' + value);
    await palette.getByRole('option').first().waitFor();
    await pause(750);
    return { inputRoute: route + ', reader typing', expectedSpeech: 'Gagarin', detail: { value } };
  });
  await phase('Command palette Escape routing', async () => {
    const detail = await tryEscape(palette);
    return { inputRoute: 'reader arrow/Escape; separate native pass-next-key control if still visible', detail: { ...detail, openerRestored: await active(card) } };
  });
  }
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
