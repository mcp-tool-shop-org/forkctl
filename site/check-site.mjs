import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { preview } from 'astro';
import { chromium } from 'playwright-core';
import { optimize } from 'svgo';

// Exercise selector matching through the actual SVG optimizer.
const svg = optimize('<svg xmlns="http://www.w3.org/2000/svg"><style>.test { fill: red }</style><path class="test" d="M0 0h4v4z"/></svg>');
assert.match(svg.data, /<path [^>]*(?:style="fill:|fill=")(?:red|#f00)"/);
assert.doesNotMatch(svg.data, /<style/);

const server = await preview({ server: { host: '127.0.0.1', port: 4321 } });
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', args: ['--disable-gpu'] });
  const page = await browser.newPage({ baseURL: 'http://127.0.0.1:4321/forkctl/', colorScheme: 'light' });
  page.setDefaultTimeout(10000);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('./');
  await page.waitForSelector('#usage pre[tabindex="0"]');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  const toggle = page.locator('header summary');
  await toggle.click();
  await page.locator('header details a').first().focus();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('header details').evaluate(el => el.open), false);
  assert.ok(await toggle.evaluate(el => el === document.activeElement));
  await toggle.click();
  await page.locator('header details a').first().click();
  assert.equal(await page.locator('header details').evaluate(el => el.open), false);
  await page.emulateMedia({ forcedColors: 'active' });
  await page.keyboard.press('Tab');
  await toggle.focus();
  assert.notEqual(await toggle.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
  await page.emulateMedia({ forcedColors: 'none' });

  await page.goto('handbook/reference/');
  await page.waitForFunction(() => {
    const tables = [...document.querySelectorAll('.sl-markdown-content table')];
    return tables.length && tables.every(t => t.scrollWidth <= t.clientWidth || t.tabIndex === 0);
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  const docs = (await readdir('dist/handbook', { recursive: true })).filter(p => p.endsWith('index.html'));
  assert.ok(docs.length);
  for (const doc of docs) {
    await page.goto('handbook/' + doc.replace(/index\.html$/, ''));
    const search = page.locator('site-search [data-open-modal]');
    const shortcut = await search.locator('kbd').first().textContent();
    assert.ok(shortcut && (await search.getAttribute('aria-label')).includes(shortcut.trim()), doc);
    for (const theme of ['light', 'dark']) {
      const contrast = await page.evaluate(theme => {
        const root = document.documentElement;
        root.dataset.theme = theme;
        const probe = document.createElement('span');
        document.body.append(probe);
        function luminance(token) {
          probe.style.color = 'var(' + token + ')';
          const [r, g, b] = getComputedStyle(probe).color.match(/\d+/g).map(value => {
            const v = Number(value) / 255;
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        const bg = luminance('--sl-color-bg');
        const ratio = fg => (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
        const result = [ratio(luminance('--sl-color-text-accent')), ratio(luminance('--control-edge'))];
        probe.remove();
        return result;
      }, theme);
      assert.ok(contrast[0] >= 4.5 && contrast[1] >= 3, doc + ' ' + theme + ' ratios ' + contrast);
    }
  }
  console.log('SVG, mobile reflow, menu, keyboard access and both palettes passed for', docs.length, 'handbook pages');
} finally {
  await browser?.close();
  await server.stop();
}
