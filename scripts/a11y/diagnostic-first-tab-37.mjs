import { mkdir, writeFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const output = 'reports/first-tab-37';
const observations = [];
async function record(page, label) {
  const active = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    return {
      tag: el.tagName, id: el.id, role: el.getAttribute('role'),
      ariaLabel: el.getAttribute('aria-label'), href: el.getAttribute('href'),
      text: el.tagName === 'BODY' || el.tagName === 'MAIN' ? null : el.textContent?.trim().slice(0, 100),
      tabIndex: el.tabIndex,
    };
  });
  // Avoid capturing the whole body/main tree as an accessible name.
  const snapshot = active && !['BODY', 'MAIN'].includes(active.tag)
    ? await page.locator(':focus').ariaSnapshot({ timeout: 3000 }) : null;
  const item = { label, active, snapshot };
  observations.push(item);
  console.log(JSON.stringify(item));
  return active;
}

await mkdir(output, { recursive: true });
const browser = await chromium.launch();
console.log('Chromium', browser.version());
try {
  for (const delay of [0, 750]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', serviceWorkers: 'block' });
    const page = await context.newPage();
    try {
      await page.goto('http://localhost:4173/');
      const demo = page.getByRole('button', { name: /Open the demo workspace/ });
      await demo.waitFor({ state: 'visible', timeout: 30000 });
      for (let i = 0; i < 30 && !(await demo.evaluate(el => el === document.activeElement)); i++) {
        await page.keyboard.press('Tab');
      }
      await expect(demo).toBeFocused();
      await record(page, `${delay}ms: demo before Enter`);
      await page.keyboard.press('Enter');
      await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Welcome to Tessera', { timeout: 30000 });
      await expect(page.locator('main#main')).toBeVisible();
      if (delay) await page.waitForTimeout(delay);
      await record(page, `${delay}ms: workspace ready, before Tab`);
      await page.keyboard.press('Tab');
      const first = await record(page, `${delay}ms: first Tab`);
      if (first?.tag === 'A' && first.href === '#main') {
        await page.keyboard.press('Enter');
        await record(page, `${delay}ms: skip activated`);
        await page.keyboard.press('Tab');
        await record(page, `${delay}ms: next Tab after skip`);
      }
    } finally { await context.close(); }
  }
} finally {
  await browser.close();
  await writeFile(`${output}/observations.json`, JSON.stringify(observations, null, 2));
}
