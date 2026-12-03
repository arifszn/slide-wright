// Tests for slide-wright/scripts/check-deck.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDeck, emptySpace } from '../slide-wright/scripts/check-deck.mjs';
import { offlineRoute } from './lib/offline.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'sw-check-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

// Empty-space lines are covered by their own tests below; the fixtures are not composed to fill the canvas.
const EMPTY = /^(.*: )?slide \d+: (empty band|content sits (high|low)):/;
const other = (defects) => defects.filter((d) => !EMPTY.test(d));

// basic.html has one deliberately clipped sentence (slide 6); everything else is clean.
test('clean deck: only the deliberately clipped sentence is reported, contact sheet written', async () => {
  const sheet = join(tmp, 'sheet.png');
  const r = await checkDeck({ input: join(here, 'fixtures/basic.html'), sheet, route: offlineRoute() });
  assert.ok(r.slides > 0);
  assert.deepEqual(other(r.defects), ['slide 6: clipped content: p']);
  assert.ok(existsSync(sheet));
});

test('broken deck: reports off-frame and undersized text per slide', async () => {
  const html = readFileSync(join(here, 'fixtures/basic.html'), 'utf8').replace('<h2 class="action-title">', '<h2 class="action-title" style="position:relative;left:1200px;font-size:12px">');
  const input = join(tmp, 'broken.html');
  writeFileSync(input, html);
  const r = await checkDeck({ input, route: offlineRoute() });
  assert.ok(r.defects.some((d) => /^slide \d+: outside frame/.test(d)), r.defects.join('\n'));
  assert.ok(r.defects.some((d) => /below 18px/.test(d)), r.defects.join('\n'));
});

test('animated deck: entrance animations are finished and looping ones stopped before the checks run', async () => {
  const css = '<style>@keyframes sw-in { from { transform: translateX(3000px); } } .reveal .slides section.present .action-title { animation: sw-in 20s backwards; } .reveal .slides section.present .title-slide h1 { animation: sw-in 20s infinite alternate; }</style></head>';
  const input = join(tmp, 'animated.html');
  writeFileSync(input, readFileSync(join(here, 'fixtures/basic.html'), 'utf8').replace('</head>', css));
  const r = await checkDeck({ input, route: offlineRoute() });
  assert.deepEqual(other(r.defects), ['slide 6: clipped content: p']);
});

test('stepped code highlights are not reported as overlapping text', async () => {
  const r = await checkDeck({ input: join(here, 'fixtures/code.html'), route: offlineRoute() });
  assert.deepEqual(other(r.defects), []);
});

test('several decks: one sheet, defects carry the file name', async () => {
  const sheet = join(tmp, 'both.png');
  const r = await checkDeck({ input: [join(here, 'fixtures/code.html'), join(here, 'fixtures/basic.html')], sheet, route: offlineRoute() });
  assert.deepEqual(other(r.defects), ['basic.html: slide 6: clipped content: p']);
  assert.ok(existsSync(sheet));
});

// The title slide of basic.html, with its signature replaced by `sig` (markup) and `css`.
async function titleDefects(name, sig, css = '') {
  const svg = /\s*<svg class="sig"[\s\S]*?<\/svg>/;
  let html = readFileSync(join(here, 'fixtures/basic.html'), 'utf8');
  assert.match(html, svg);
  html = html.replace(svg, sig).replace('</head>', `<style>${css}</style></head>`);
  const input = join(tmp, `${name}.html`);
  writeFileSync(input, html);
  const r = await checkDeck({ input, route: offlineRoute() });
  return other(r.defects).filter((d) => d.startsWith('slide 1:'));
}

test('title slide: a headline on an empty surface is reported as a missing signature', async () => {
  const d = await titleDefects('bare', '');
  assert.equal(d.length, 1, d.join('\n'));
  assert.match(d[0], /^slide 1: no signature on the title slide: its largest visual covers 0% of the slide/);
});

test('title slide: a hairline rule, a small logo, or a full-slide plain fill is not a signature', async () => {
  for (const [name, sig, css] of [
    ['rule', '<div class="rule"></div>', '.rule { width: 1400px; height: 120px; border-top: 2px solid var(--accent); }'],
    ['logo', '<div class="logo"></div>', '.logo { width: 120px; height: 120px; background: var(--accent); border-radius: 50%; }'],
    ['surface', '<div class="wash"></div>', '.wash { position: absolute; inset: 0; background: var(--ink); z-index: -1; }'],
  ]) {
    const d = await titleDefects(name, sig, css);
    assert.equal(d.length, 1, `${name}: ${d.join('\n')}`);
  }
});

test('title slide: a large shape, a CSS-drawn pseudo-element, a drawn table, or a background image is a signature', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => `<div class="row"><span>#40${i}</span></div>`).join('');
  for (const [name, sig, css] of [
    ['shape', '<div class="bar"></div>', '.bar { position: absolute; right: 0; top: 0; width: 300px; height: 1080px; background: var(--accent); }'],
    ['pseudo', '<div class="ring"></div>', '.ring::after { content: ""; position: absolute; right: 160px; top: 260px; width: 420px; height: 420px; border: 6px solid var(--accent); border-radius: 50%; }'],
    ['table', `<div class="ledger">${rows}</div>`, '.ledger { width: 1200px; } .row { height: 56px; border-bottom: 1px solid var(--line); font-size: 24px; }'],
  ]) {
    assert.deepEqual(await titleDefects(name, sig, css), [], name);
  }
  const html = readFileSync(join(here, 'fixtures/basic.html'), 'utf8')
    .replace(/\s*<svg class="sig"[\s\S]*?<\/svg>/, '')
    .replace('<section><div class="frame title-slide">', '<section data-background-gradient="linear-gradient(135deg, #12263A, #C2410C)"><div class="frame title-slide">');
  const input = join(tmp, 'background.html');
  writeFileSync(input, html);
  const r = await checkDeck({ input, route: offlineRoute() });
  assert.deepEqual(other(r.defects).filter((d) => d.startsWith('slide 1:')), []);
});

// Rows of ink for emptySpace: [ink, gap, ink, gap, ...] in pixel rows of a 1080-row slide.
const rows = (...parts) => parts.map((n, i) => (i % 2 ? '0' : '1').repeat(n)).join('');
const slide = (top, ...parts) => { const r = '0'.repeat(top) + rows(...parts); assert.ok(r.length <= 1080); return r.padEnd(1080, '0'); };

test('empty space: a header row above content pushed to the bottom is reported', () => {
  // 64px margin, 32px logo row, 380px empty, content to 60px above the bottom edge
  const d = emptySpace(slide(64, 32, 380, 544));
  assert.equal(d.length, 1, d.join('\n'));
  assert.match(d[0], /^content sits low: the top \d+% of the space under the header is empty/);
});

test('empty space: a wide band between title and exhibit, or an exhibit in the top half, is reported', () => {
  // the title band is a heading, so it is content even though it is thin
  assert.match(emptySpace(slide(72, 70, 380, 300), [[72, 142]])[0], /^empty band: 35% of the slide is empty/);
  assert.match(emptySpace(slide(72, 70, 40, 200), [[72, 142]])[0], /^content sits high: the bottom 65% of the slide/);
  assert.equal(emptySpace(slide(72, 70, 40, 200), [[72, 142]]).length, 1); // one message per slide
});

test('empty space: centered content, a corner label with a centered heading, and filled slides pass', () => {
  assert.deepEqual(emptySpace(slide(440, 200)), []); // section break
  assert.deepEqual(emptySpace(slide(64, 24, 340, 200)), []); // corner label + centered heading
  assert.deepEqual(emptySpace(slide(72, 70, 40, 780, 30, 24), [[72, 142]]), []); // title, exhibit, footer
  assert.deepEqual(emptySpace(slide(48, 72, 330, 300), []), []); // 72px logo row, centered hero
  assert.deepEqual(emptySpace(slide(64, 40, 200, 500, 216, 30)), []); // header, body centered between header and footer
  assert.deepEqual(emptySpace('0'.repeat(1080)), []); // blank slide: nothing to judge
});

test('empty space: reported on real slides from their pixels, with full-size PNGs written', async () => {
  const full = join(tmp, 'full');
  const r = await checkDeck({ input: join(here, 'fixtures/basic.html'), full, route: offlineRoute() });
  const empty = r.defects.filter((d) => EMPTY.test(d));
  assert.ok(empty.some((d) => /^slide 4: /.test(d)), empty.join('\n')); // small table floating under the title
  assert.ok(empty.some((d) => /^slide 8: content sits high/.test(d)), empty.join('\n')); // three bullets at the top
  assert.ok(!empty.some((d) => /^slide [123]:/.test(d)), empty.join('\n')); // title, full flow, centered section
  for (let i = 1; i <= r.slides; i++) assert.ok(existsSync(join(full, `basic-${String(i).padStart(2, '0')}.png`)));
});
