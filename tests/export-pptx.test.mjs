// Tests for slide-wright/scripts/export-pptx.mjs
//   node --test tests/
// Needs Chrome (or Chromium) and, for the render tests, LibreOffice (soffice) + pdftoppm.
// reveal.js is served from a local copy, so no network is needed after the first dependency install.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportDeck, skipSummary } from '../slide-wright/scripts/export-pptx.mjs';
import { isPortableFont } from '../slide-wright/scripts/lib/fonts.mjs';
import { ensureDeps } from '../slide-wright/scripts/lib/deps.mjs';
import { offlineRoute, TEST_DEPS } from './lib/offline.mjs';
import { decode, ink } from './lib/pixels.mjs';
import { validatePptx } from './lib/validate-ooxml.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const JSZip = ensureDeps(TEST_DEPS)('jszip');
const SOFFICE = ['/Applications/LibreOffice.app/Contents/MacOS/soffice', '/usr/bin/soffice', '/usr/local/bin/soffice'].find(existsSync) || 'soffice';
const hasBin = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const canRender = hasBin(SOFFICE, ['--version']) && hasBin('pdftoppm', ['-v']);

const tmp = mkdtempSync(join(tmpdir(), 'sw-pptx-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

// ---- helpers -------------------------------------------------------------------------
async function openPptx(file) {
  const zip = await JSZip.loadAsync(readFileSync(file));
  const text = (p) => zip.file(p).async('string');
  const slideNames = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
  const slides = [], relsAll = [];
  for (const name of slideNames) {
    const n = name.match(/slide(\d+)\.xml/)[1];
    const xml = await text(name);
    const rels = await text(`ppt/slides/_rels/slide${n}.xml.rels`);
    const notesTarget = rels.match(/Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/);
    const notesXml = notesTarget ? await text(`ppt/notesSlides/${notesTarget[1]}`) : null;
    const bg = xml.match(/<p:bg>[\s\S]*?<a:blip r:embed="(rId\d+)"/);
    let bgPng = null;
    if (bg) {
      const target = rels.match(new RegExp(`Id="${bg[1]}"[^>]*Target="\\.\\./media/([^"]+)"|Target="\\.\\./media/([^"]+)"[^>]*Id="${bg[1]}"`));
      bgPng = target && (await zip.file(`ppt/media/${target[1] || target[2]}`).async('nodebuffer'));
    }
    const runs = [...xml.matchAll(/<a:t(?: [^>]*)?>([^<]*)<\/a:t>/g)].map((m) => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    // pptxgenjs writes a notes page for every slide (with only a slide-number field when empty), so "has notes" means non-empty text
    const noteText = notesXml ? [...notesXml.replace(/<a:fld[\s\S]*?<\/a:fld>/g, '').matchAll(/<a:t(?: [^>]*)?>([^<]*)<\/a:t>/g)].map((m) => m[1]).join('\n') : '';
    const notes = noteText.trim() ? noteText : null;
    slides.push({ xml, runs, text: runs.join(' '), notes, bgPng });
    relsAll.push(rels);
  }
  return { zip, slides, rels: relsAll };
}


// Converts the pptx with LibreOffice and checks that, for every extracted box, the rendered
// text sits where the HTML put it (ink centroid) and is neither missing nor duplicated (ink amount).
function renderCheck(m, dbg, name, maxDrift = 14) {
  const out = join(tmp, `lo-${name}`);
  execFileSync(SOFFICE, ['--headless', '--convert-to', 'pdf', '--outdir', out, m.output], { stdio: 'ignore', timeout: 120000 });
  execFileSync('pdftoppm', ['-r', '144', '-png', join(out, `${name}.pdf`), join(out, 'p')]);
  const pages = readdirSync(out).filter((f) => f.endsWith('.png')).sort();
  assert.equal(pages.length, m.slides.length);
  let worst = 0;
  for (const [i, s] of m.slides.entries()) {
    const lo = decode(join(out, pages[i]));
    assert.deepEqual([lo.width, lo.height], [1920, 1080]);
    const ref = decode(join(dbg, `slide-${i + 1}.ref.png`));
    for (const b of s.blocks) {
      const rect = { x: b.x, y: b.y - 12, w: b.w - 12, h: b.h + 24 }; // right edge trimmed: boxes carry width slack
      const a = ink(ref, rect), c = ink(lo, rect);
      const label = `slide ${i + 1} "${b.runs.find((r) => r.text).text.slice(0, 30)}"`;
      const dx = Math.abs(a.cx - c.cx), dy = Math.abs(a.cy - c.cy), ratio = c.count / a.count;
      worst = Math.max(worst, dx, dy);
      assert.ok(dx <= maxDrift, `${label}: horizontal drift ${dx.toFixed(1)}px`);
      assert.ok(dy <= maxDrift, `${label}: vertical drift ${dy.toFixed(1)}px`);
      assert.ok(ratio > 0.6 && ratio < 1.6, `${label}: ink ratio ${ratio.toFixed(2)} (missing or duplicated text?)`);
    }
  }
  console.log(`    ${name}: worst drift ${worst.toFixed(1)}px`);
}

// ---- basic deck ----------------------------------------------------------------------
describe('basic deck', () => {
  let m, pptx, dbg;
  before(async () => {
    dbg = join(tmp, 'dbg');
    m = await exportDeck({ input: join(here, 'fixtures/basic.html'), output: join(tmp, 'basic.pptx'), debugDir: dbg, route: offlineRoute() });
    pptx = await openPptx(m.output);
  });

  test('package is structurally valid (relationships, content types, colours, ids)', async () => {
    assert.deepEqual(await validatePptx(readFileSync(m.output)), []);
  });

  test('one pptx slide per deck slide, 16:9', async () => {
    assert.equal(pptx.slides.length, 8);
    const pres = await pptx.zip.file('ppt/presentation.xml').async('string');
    const sz = pres.match(/<p:sldSz cx="(\d+)" cy="(\d+)"/);
    assert.ok(Math.abs(sz[1] / sz[2] - 16 / 9) < 0.002);
  });

  test('every slide has exactly one full-bleed background picture at deck resolution', () => {
    for (const [i, s] of pptx.slides.entries()) {
      assert.ok(s.bgPng, `slide ${i + 1} has no background picture`);
      const png = decode(s.bgPng);
      assert.deepEqual([png.width, png.height], [1920, 1080], `slide ${i + 1} picture size`);
      assert.equal((s.xml.match(/<p:pic>/g) || []).length, 0, `slide ${i + 1} should not use floating pictures`);
    }
  });

  test('text is present as native runs', () => {
    const must = [
      [0, ['Q3 BOARD UPDATE', 'Revenue grew 42% while burn fell', 'Corvid Labs · October 2026']],
      [1, ['Self-serve pays for itself in', 'nine', '01 · TRIAL', 'First alert', 'real data', 'Source: internal billing export', '02 / 08']],
      [2, ['What changes next quarter']],
      [3, ['SEGMENT', 'Enterprise', '$9.8M', '78%']],
      [4, ['Growth is compounding', 'Bookings up 42%', 'Burn multiple down to 1.1']],
      [6, ['One query answers it', 'SELECT account, count() AS alerts', 'GROUP BY account']],
    ];
    for (const [i, strs] of must) for (const s of strs) assert.ok(pptx.slides[i].text.includes(s), `slide ${i + 1} missing "${s}"; has: ${pptx.slides[i].text}`);
  });

  test('all fragments are exported (final state)', () => {
    for (const s of ['Approve the hiring plan', 'Endorse the pricing change', 'Intro two enterprise buyers']) assert.ok(pptx.slides[7].text.includes(s), s);
  });

  test('animated deck: entrance animations finished, looping ones stopped, same result as the static deck', async () => {
    const css = '<style>@keyframes sw-in { from { transform: translateX(600px); opacity: 0; } } .reveal .slides section.present .action-title { animation: sw-in 20s backwards; } .reveal .slides section.present .title-slide h1 { animation: sw-in 20s infinite alternate; } .reveal .slides section.present .step { animation: sw-in 20s infinite alternate; }</style></head>';
    const input = join(tmp, 'animated.html');
    writeFileSync(input, readFileSync(join(here, 'fixtures/basic.html'), 'utf8').replace('</head>', css));
    const a = await exportDeck({ input, output: join(tmp, 'animated.pptx'), route: offlineRoute() });
    const boxes = (x) => x.slides.map((sl) => sl.blocks.map((b) => [b.x, b.y, b.w, b.h, b.runs.map((r) => r.text).join('')]));
    assert.deepEqual(boxes(a), boxes(m));
    // the flow cards are drawn in the picture: they must be where the static deck has them
    const bg = (await openPptx(a.output)).slides[1].bgPng;
    assert.ok(bg.equals(pptx.slides[1].bgPng), 'slide 2 picture differs from the static deck');
  });

  test('plain code block: exported once', () => {
    const n = (pptx.slides[6].text.match(/SELECT account/g) || []).length;
    assert.equal(n, 1);
  });

  test('text that cannot be placed faithfully stays in the image, never duplicated or lost', () => {
    const s5 = pptx.slides[4].text, s6 = pptx.slides[5].text;
    assert.ok(!/Q1|Q2|Q3/.test(s5), 'SVG text must not become a text box');
    for (const s of ['Gradient headline', 'Rotated text', 'This sentence is far too long', 'Shadowed line', 'pill']) assert.ok(!s6.includes(s), `"${s}" should stay in the raster`);
    // the pill inherits the paragraph's text-shadow, which a text box cannot reproduce
    assert.equal(m.slides[5].skippedText.filter((t) => t.startsWith('text-shadow:')).length, 2);
    // ...and it really is in the raster: the slide-6 background must still contain ink where those lines are
    const bg = decode(pptx.slides[5].bgPng);
    assert.ok(ink(bg, { x: 100, y: 60, w: 900, h: 120 }).count > 5000, 'gradient headline missing from raster');
    assert.ok(ink(bg, { x: 100, y: 280, w: 700, h: 110 }).count > 1000, 'rotated text missing from raster');
  });

  test('transformations: uppercase applied, letter-spacing, sizes in points, no # in colours', () => {
    assert.ok(pptx.slides[0].runs.includes('Q3 BOARD UPDATE'));
    assert.match(pptx.slides[0].xml, /spc="200"/); // 4px at 1920px = 2pt
    assert.match(pptx.slides[1].xml, /sz="3400"/); // 68px title -> 34pt
    for (const s of pptx.slides) assert.doesNotMatch(s.xml, /srgbClr val="#/);
  });

  test('colour on dark section variant is the light text colour', () => {
    assert.match(pptx.slides[2].xml, /srgbClr val="F4EFE6"/);
  });

  test('speaker notes exist exactly where the deck has them', () => {
    const has = pptx.slides.map((s) => s.notes !== null);
    assert.deepEqual(has, [true, false, true, false, false, false, true, true]);
    assert.match(pptx.slides[0].notes, /Open with the headline number\.\s*Pause for questions\./);
    assert.equal(pptx.slides[2].notes.trim(), 'Transition to the plan.');
  });

  test('presentation title comes from the deck <title>', async () => {
    const core = await pptx.zip.file('docProps/core.xml').async('string');
    assert.match(core, /<dc:title>Fixture Deck<\/dc:title>/);
  });

  test('no ghost text: the raster is text-free inside every extracted box', () => {
    for (const [i, s] of m.slides.entries()) {
      const bg = decode(join(dbg, `slide-${i + 1}.png`));
      for (const b of s.blocks) {
        const r = ink(bg, { x: b.x + 10, y: b.y + 10, w: b.w - 20, h: b.h - 20 }); // inset: boxes can overhang their container by the width slack
        assert.ok(r.count / r.total < 0.002, `slide ${i + 1} "${b.runs[0].text}" still has ${r.count} ink pixels in the raster`);
      }
    }
  });

  test('control: the same check does catch text when it is NOT hidden', () => {
    const ref = decode(join(dbg, 'slide-1.ref.png'));
    const b = m.slides[0].blocks[1]; // the h1
    const r = ink(ref, { x: b.x, y: b.y, w: b.w, h: b.h });
    assert.ok(r.count / r.total > 0.02);
  });

  test('the raster embedded in the pptx equals the debug raster', () => {
    assert.ok(decode(pptx.slides[1].bgPng).data.equals(decode(join(dbg, 'slide-2.png')).data));
  });

  test('reports the fonts it used', () => {
    assert.ok(m.fonts.includes('Times New Roman') && m.fonts.includes('Arial'));
  });

  test('renders in LibreOffice and text lands where the HTML put it', { skip: !canRender && 'soffice/pdftoppm not available' }, () => {
    renderCheck(m, dbg, 'basic');
  });
});


// ---- stepped code ----------------------------------------------------------------------
describe('stepped code slide', () => {
  let m, pptx, dbg;
  before(async () => {
    dbg = join(tmp, 'dbg-code');
    m = await exportDeck({ input: join(here, 'fixtures/code.html'), output: join(tmp, 'code.pptx'), debugDir: dbg, route: offlineRoute() });
    pptx = await openPptx(m.output);
  });

  test('package is structurally valid', async () => {
    assert.deepEqual(await validatePptx(readFileSync(m.output)), []);
  });

  test('each code line is exported once: the stacked step clones are skipped as covered', () => {
    for (const line of ['SELECT', 'FROM', 'WHERE', 'GROUP']) {
      const n = pptx.slides[0].runs.filter((r) => r.startsWith(line)).length;
      assert.equal(n, 1, `${line} appears ${n} times`);
    }
    assert.ok(m.slides[0].skippedText.some((t) => t.startsWith('covered:')), 'test is vacuous if no clones were covered');
  });

  test('indented code line: the box starts where the indentation starts (no doubled indent)', () => {
    const joined = (x) => x.runs.map((r) => r.text || '').join('');
    const b = m.slides[0].blocks.find((x) => joined(x).includes("account != 'internal'"));
    const plain = m.slides[0].blocks.find((x) => x.runs.some((r) => r.text && r.text.startsWith('GROUP')));
    assert.ok(Math.abs(b.x - plain.x) < 3, `indented box at ${b.x}, plain line at ${plain.x}`);
    assert.match(b.runs[0].text, /^ {6}/);
  });

  test('final step: the highlighted lines are opaque, the dimmed lines carry transparency', () => {
    const alphas = [...pptx.slides[0].xml.matchAll(/<a:alpha val="(\d+)"\/>/g)].map((x) => +x[1]);
    assert.ok(alphas.length >= 2 && alphas.every((a) => a === 40000), `alphas: ${alphas}`);
  });

  test('no ghost text', () => {
    const bg = decode(join(dbg, 'slide-1.png'));
    for (const b of m.slides[0].blocks) {
      const r = ink(bg, { x: b.x + 10, y: b.y + 10, w: b.w - 20, h: b.h - 20 });
      assert.ok(r.count / r.total < 0.002, `"${b.runs[0].text}" has ${r.count} ink pixels left`);
    }
  });

  test('renders in LibreOffice with text in place', { skip: !canRender && 'soffice/pdftoppm not available' }, () => {
    renderCheck(m, dbg, 'code');
  });
});


// ---- font portability ----------------------------------------------------------------
describe('font stacks', () => {
  let m, pptx;
  before(async () => {
    m = await exportDeck({ input: join(here, 'fixtures/fontstack.html'), output: join(tmp, 'fontstack.pptx'), route: offlineRoute() });
    pptx = await openPptx(m.output);
  });

  test('picks a portable font from the stack or maps a system-only one', () => {
    const face = (text) => {
      const i = pptx.slides[0].xml.indexOf(text);
      return pptx.slides[0].xml.slice(Math.max(0, i - 600), i).match(/typeface="([^"]+)"/g).pop().slice(10, -1);
    };
    assert.equal(face('Mono stack'), 'Menlo'); // "SF Mono", Menlo, ...
    assert.equal(face('System sans stack'), 'Arial'); // "Segoe UI" -> Arial
    assert.equal(face('Web sans then portable serif'), 'Georgia'); // Inter is not portable, Georgia is
    assert.equal(face('Unknown custom font'), 'Zzz Custom'); // no portable choice: keep the first family
  });

  test('isPortableFont flags non-standard fonts', () => {
    assert.ok(isPortableFont('menlo') && isPortableFont('Georgia'));
    assert.ok(!isPortableFont('SF Mono') && !isPortableFont('Zzz Custom'));
  });
});

// ---- real web fonts (needs network; skipped offline) -------------------------------------
const online = await fetch('https://api.fontshare.com/v2/css?f[]=satoshi@400&display=swap', { signal: AbortSignal.timeout(8000) }).then((r) => r.ok, () => false);

describe('web fonts and template chrome', { skip: !online && 'Fontshare not reachable' }, () => {
  let m, pptx, dbg;
  before(async () => {
    dbg = join(tmp, 'dbg-fonts');
    m = await exportDeck({ input: join(here, 'fixtures/webfonts.html'), output: join(tmp, 'webfonts.pptx'), debugDir: dbg, route: offlineRoute({ allowFonts: true }) });
    pptx = await openPptx(m.output);
  });

  test('package is structurally valid', async () => {
    assert.deepEqual(await validatePptx(readFileSync(m.output)), []);
  });

  test('web fonts were loaded before the screenshot, and the text boxes name them', () => {
    assert.ok(m.loadedFonts.includes('General Sans') && m.loadedFonts.includes('Satoshi'), `loaded: ${m.loadedFonts}; faces: ${JSON.stringify(m.fontStatus)}`);
    assert.ok(m.fonts.includes('General Sans') && m.fonts.includes('Satoshi'), `used: ${m.fonts}`);
    assert.match(pptx.slides[0].xml, /typeface="General Sans"/);
    assert.match(pptx.slides[0].xml, /typeface="Satoshi"/);
  });

  test('title, labels, footer, and the data-page counter are extracted', () => {
    const t = pptx.slides[0].runs;
    for (const s of ['02 · Customer journey', 'Activation happens inside the first day', 'First alert fires', 'Day-one activation predicts expansion.', '01 / 01']) assert.ok(t.includes(s), `missing "${s}"; have ${JSON.stringify(t)}`);
  });

  test('arrow labels (pure translateY) are extracted; the CSS arrow itself stays in the raster', () => {
    assert.ok(pptx.slides[0].runs.includes('HANDOFF') && pptx.slides[0].runs.includes('INVITE'));
    const bg = decode(pptx.slides[0].bgPng);
    assert.ok(ink(bg, { x: 700, y: 540, w: 100, h: 30 }, 40).count > 50, 'arrow line missing from the raster');
  });

  test('no ghost text with web fonts', () => {
    const bg = decode(join(dbg, 'slide-1.png'));
    for (const b of m.slides[0].blocks) {
      const r = ink(bg, { x: b.x + 10, y: b.y + 10, w: b.w - 20, h: b.h - 20 });
      assert.ok(r.count / r.total < 0.002, `"${b.runs[0].text}" has ${r.count} ink pixels left`);
    }
  });
});

// ---- edge cases ----------------------------------------------------------------------
describe('edge cases', () => {
  let m, pptx, dbg;
  before(async () => {
    dbg = join(tmp, 'dbg-edge');
    m = await exportDeck({ input: join(here, 'fixtures/edge.html'), output: join(tmp, 'edge.pptx'), debugDir: dbg, route: offlineRoute() });
    pptx = await openPptx(m.output);
  });

  test('package is structurally valid, including runs with leading/trailing spaces', async () => {
    assert.deepEqual(await validatePptx(readFileSync(m.output)), []);
    assert.match(pptx.slides[0].xml, /<a:t xml:space="preserve">\s+preserved/);
  });

  test('data-visibility="hidden" slides are skipped, like in the PDF export', () => {
    assert.equal(pptx.slides.length, 2);
    assert.ok(!pptx.slides.some((s) => s.text.includes('HIDDEN SLIDE')));
  });

  test('mixed font sizes on one line (inline code) stay one line; wrapped ones get a sane pitch', () => {
    const blocks = m.slides[0].blocks;
    const one = blocks.find((b) => b.runs.some((r) => r.text && r.text.startsWith('Each class')));
    assert.equal(one.wrap, false);
    assert.equal(one.lineSpacingPx, null, 'a single visual line must not get exact line spacing');
    const two = blocks.find((b) => b.runs.some((r) => r.text && r.text.startsWith('A longer sentence')));
    assert.equal(two.wrap, true);
    assert.ok(two.lineSpacingPx > 44 && two.lineSpacingPx < 100, `pitch ${two.lineSpacingPx}px for 44px text`);
    const spcs = [...pptx.slides[0].xml.matchAll(/<a:spcPts val="(\d+)"/g)].map((x) => +x[1]);
    assert.ok(spcs.every((v) => v >= 1500), `implausibly small line spacing in XML: ${spcs}`);
  });

  test('a flat inline chip becomes a highlighted run, padded to keep its width', () => {
    const b = m.slides[0].blocks.find((x) => x.runs.some((r) => r.text === 'pill-chip'));
    assert.ok(b, 'chip paragraph was not extracted');
    assert.deepEqual(b.runs.map((r) => r.text), ['A padded ', '\u00a0', 'pill-chip', '\u00a0', ' stays in the image with its text']);
    assert.deepEqual(b.runs.map((r) => r.style.highlight), [undefined, 'E8E8E8', 'E8E8E8', 'E8E8E8', undefined]);
    assert.match(pptx.slides[0].xml, /<a:highlight><a:srgbClr val="E8E8E8"\/><\/a:highlight>/);
    assert.ok(!m.slides[0].skippedText.length, `left in the picture: ${m.slides[0].skippedText}`);
  });

  test('one <a:pPr> per paragraph', () => {
    for (const para of pptx.slides[0].xml.match(/<a:p>[\s\S]*?<\/a:p>/g)) assert.ok((para.match(/<a:pPr[\s>\/]/g) || []).length <= 1);
  });

  test('renders in LibreOffice with all text visible and in place', { skip: !canRender && 'soffice/pdftoppm not available' }, () => {
    renderCheck(m, dbg, 'edge');
  });

  test('data-notes attribute becomes speaker notes', () => {
    assert.equal(pptx.slides[0].notes.trim(), 'Notes from the attribute.');
    assert.equal(pptx.slides[1].notes, null);
  });

  test('<br> splits paragraphs; capitalize, whitespace and entities are handled', () => {
    const t = pptx.slides[0].runs;
    assert.ok(t.includes('Line one') && t.includes('Line two after a break'));
    assert.ok(t.includes('Capitalize Every Word Here'));
    assert.ok(t.some((r) => r.includes('an ampersand')) || pptx.slides[0].text.includes('& an ampersand'));
    assert.ok(t.some((r) => r.startsWith('  preserved   spacing') || r.includes('preserved   spacing')));
  });

  test('alignment, opacity, bold/italic/underline map to run properties', () => {
    const x = pptx.slides[0].xml;
    assert.match(x, /algn="r"/);
    assert.match(x, /alpha val="40000"/); // opacity .4
    assert.match(x, /b="1"/);
    assert.match(x, /i="1"/);
    assert.match(x, /u="sng"/);
  });
});


// ---- inline content, engine defaults, video ------------------------------------------------
describe('inline content and video', () => {
  let m, pptx, dbg;
  const block = (i, start) => m.slides[i].blocks.find((b) => b.runs.some((r) => r.text && r.text.startsWith(start)));
  before(async () => {
    dbg = join(tmp, 'dbg-inline');
    m = await exportDeck({ input: join(here, 'fixtures/inline.html'), output: join(tmp, 'inline.pptx'), debugDir: dbg, route: offlineRoute() });
    pptx = await openPptx(m.output);
  });

  test('package is structurally valid with highlights, links and media', async () => {
    assert.deepEqual(await validatePptx(readFileSync(m.output)), []);
  });

  test('a deck on the engine defaults (margin, centring) exports 1:1', () => {
    assert.deepEqual([m.width, m.height], [1920, 1080]);
    const png = decode(pptx.slides[0].bgPng);
    assert.deepEqual([png.width, png.height], [1920, 1080]);
  });

  test('a title with a code chip is editable; the chip is a highlighted, non-breaking run', () => {
    const b = block(0, 'Run ');
    assert.ok(b, `title left in the picture: ${m.slides[0].skippedText}`);
    assert.equal(b.runs.find((r) => r.text === 'npm\u00a0test').style.highlight, 'E8E8E8');
    // translucent chip: the tint is flattened onto the white slide
    assert.match(block(0, 'A tinted').runs.find((r) => r.text === 'soft\u00a0chip').style.highlight, /^E[56]E[56]E[56]$/);
  });

  test('the chip background leaves the raster with its text (no doubled box)', () => {
    const bg = decode(join(dbg, 'slide-1.png'));
    const b = block(0, 'Run ');
    const r = ink(bg, { x: b.x, y: b.y, w: b.w, h: b.h }, 30); // 30: the chip is only a light grey
    assert.ok(r.count / r.total < 0.002, `${r.count} chip pixels left in the raster`);
  });

  test('text a text box cannot reproduce stays in the picture, with the reason logged', () => {
    const reasons = m.slides[0].skippedText.map((t) => t.split(':')[0]).sort();
    assert.deepEqual(reasons, ['hidden-inline', 'inline-box', 'svg', 'text-shadow', 'vertical-text']);
    for (const s of ['SECRETHIDDEN', 'Visible start', 'Shadowed only', 'Vertical', 'ring-chip', 'Diagram label']) assert.ok(!pptx.slides[0].text.includes(s), `"${s}" must not be a text box`);
    assert.equal(skipSummary(m.slides[0].skippedText), '1 inline-box, 1 hidden-inline, 1 text-shadow, 1 vertical-text, 1 svg');
  });

  test('inline opacity, links and superscript map to run properties', () => {
    const x = pptx.slides[0].xml;
    assert.equal(block(0, 'Opaque start').runs.find((r) => r.text === 'faded span').style.alpha, 0.3);
    assert.match(x, /<a:alpha val="30000"\/>/);
    assert.match(x, /<a:rPr[^>]* u="none"[^>]*>(?:(?!<\/a:rPr>).)*<a:hlinkClick /);
    assert.match(pptx.rels[0], /Target="https:\/\/example\.com\/docs\?a=1&amp;b=2" TargetMode="External"/);
    const sup = block(0, 'Revenue grew').runs.find((r) => r.text === '1');
    assert.equal(sup.style.script, 'super');
    assert.equal(sup.style.px, 40, 'superscript keeps the base size: PowerPoint shrinks it itself');
    assert.match(x, /baseline="30000"/);
  });

  test('author comes from the deck, and the library does not sign the file', async () => {
    const core = await pptx.zip.file('docProps/core.xml').async('string');
    const app = await pptx.zip.file('docProps/app.xml').async('string');
    assert.match(core, /<dc:creator>Fixture Author<\/dc:creator>/);
    assert.doesNotMatch(core + app, /PptxGenJS/);
  });

  test('a local video is embedded where it sits; a remote one stays a still', () => {
    assert.deepEqual(m.slides[1].videos.map((v) => [v.embedded, v.reason]), [[true, ''], [false, 'not a local file']]);
    const media = Object.keys(pptx.zip.files).filter((n) => /^ppt\/media\/.*\.mp4$/.test(n));
    assert.equal(media.length, 1);
    const x = pptx.slides[1].xml;
    assert.equal((x.match(/<a:videoFile /g) || []).length, 1);
    const [, offX, offY, cx, cy] = x.match(/<p:pic>[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"/).map(Number);
    const emu = 12192000 / 1920; // EMU per deck px
    const v = { x: offX / emu, y: offY / emu, w: cx / emu, h: cy / emu };
    assert.ok(Math.abs(v.x - 120) < 1 && Math.abs(v.w - 640) < 1 && Math.abs(v.h - 360) < 1, JSON.stringify(v));
  });

  test('the still frame has no player controls', () => {
    // the remote video never loads, so its box is flat black: any ink there is player chrome
    const v = m.slides[1].videos[1];
    for (const png of [decode(join(dbg, 'slide-2.ref.png')), decode(pptx.slides[1].bgPng)]) {
      assert.equal(ink(png, { x: v.x + 2, y: v.y + 2, w: v.w - 4, h: v.h - 4 }, 30).count, 0, 'player controls in the picture');
    }
  });

  test('renders in LibreOffice with text in place', { skip: !canRender && 'soffice/pdftoppm not available' }, () => {
    renderCheck(m, dbg, 'inline');
  });
});

// ---- a video stored as a data: URL, and the play button on every embedded video's cover ------
describe('data URL video', () => {
  let m, pptx, dbg;
  before(async () => {
    dbg = join(tmp, 'dbg-datavideo');
    const clip = readFileSync(join(here, 'fixtures/clip.mp4')).toString('base64');
    const html = readFileSync(join(here, 'fixtures/inline.html'), 'utf8').replace('src="clip.mp4"', `src="data:video/mp4;codecs=avc1;base64,${clip}"`);
    const input = join(tmp, 'datavideo.html');
    writeFileSync(input, html);
    m = await exportDeck({ input, output: join(tmp, 'datavideo.pptx'), debugDir: dbg, route: offlineRoute() });
    pptx = await openPptx(m.output);
  });

  test('is embedded like a local file', async () => {
    assert.deepEqual(m.slides[1].videos.map((v) => [v.embedded, v.reason]), [[true, ''], [false, 'not a local file']]);
    assert.equal(m.slides[1].videos[0].src, 'data:video/mp4;codecs=avc1;base64,…', 'the manifest should not carry the whole video');
    const media = Object.keys(pptx.zip.files).filter((n) => /^ppt\/media\/.*\.mp4$/.test(n));
    assert.equal(media.length, 1);
    const embedded = await pptx.zip.file(media[0]).async('nodebuffer');
    assert.ok(embedded.equals(readFileSync(join(here, 'fixtures/clip.mp4'))), 'embedded bytes differ from the source clip');
    assert.deepEqual(await validatePptx(readFileSync(m.output)), []);
  });

  test('its cover shows a play button; the slide picture does not', async () => {
    const x = pptx.slides[1].xml;
    const pic = x.match(/<p:pic>[\s\S]*?<a:blip r:embed="(rId\d+)"/);
    assert.ok(pic, 'no picture shape for the video');
    const target = pptx.rels[1].match(new RegExp(`Id="${pic[1]}"[^>]*Target="\\.\\./media/([^"]+)"`));
    const cover = decode(await pptx.zip.file(`ppt/media/${target[1]}`).async('nodebuffer'));
    const ref = decode(join(dbg, 'slide-2.ref.png'));
    const v = m.slides[1].videos[0];
    const diff = (cx, cy, r) => {
      let d = 0, n = 0;
      for (let y = cy - r; y < cy + r; y++) for (let x2 = cx - r; x2 < cx + r; x2++) {
        const i = (y * cover.width + x2) * 4, j = ((Math.round(v.y) + y) * ref.width + Math.round(v.x) + x2) * 4;
        d += Math.abs(cover.data[i] - ref.data[j]) + Math.abs(cover.data[i + 1] - ref.data[j + 1]) + Math.abs(cover.data[i + 2] - ref.data[j + 2]);
        n++;
      }
      return d / n;
    };
    assert.deepEqual([cover.width, cover.height], [Math.round(v.w), Math.round(v.h)]);
    assert.ok(diff(cover.width / 2, cover.height / 2, 30) > 60, 'no play button in the middle of the cover');
    assert.ok(diff(20, 20, 10) < 8, 'the cover corner should match the video frame');
    // the background picture under the video keeps the plain frame
    const bg = decode(pptx.slides[1].bgPng);
    let same = 0;
    for (const [dx, dy] of [[0, 0], [10, 10], [-10, -10]]) {
      const i = ((Math.round(v.y + v.h / 2) + dy) * bg.width + Math.round(v.x + v.w / 2) + dx) * 4;
      if (Math.abs(bg.data[i] - ref.data[i]) + Math.abs(bg.data[i + 1] - ref.data[i + 1]) + Math.abs(bg.data[i + 2] - ref.data[i + 2]) < 10) same++;
    }
    assert.equal(same, 3, 'play button leaked into the slide picture');
  });
});

// ---- text after a ::before counter (numbered list drawn with CSS) -------------------------------
describe('text after a ::before counter', () => {
  let m, dbg;
  before(async () => {
    dbg = join(tmp, 'dbg-pseudo');
    m = await exportDeck({ input: join(here, 'fixtures/pseudo.html'), output: join(tmp, 'pseudo.pptx'), debugDir: dbg, route: offlineRoute() });
  });

  test('the wrapped text box starts where the text starts, right of the counter', () => {
    const b = m.slides[0].blocks.find((x) => x.runs.some((r) => r.text && r.text.startsWith('The merchant creates')));
    assert.ok(b, 'list text was not extracted');
    assert.equal(b.wrap, true, 'fixture text should wrap onto two lines');
    // ol at x=120, counter column 40px + 24px gap: the text starts at 184
    assert.ok(Math.abs(b.x - 184) < 3, `text box starts at x=${b.x.toFixed(1)}, expected about 184`);
    // the counters stay in the picture
    const bg = decode(join(dbg, 'slide-1.png'));
    assert.ok(ink(bg, { x: 120, y: b.y, w: 40, h: 40 }, 60).count > 20, 'counter missing from the picture');
  });

  test('an inline marker in front of the first line becomes a first-line indent', async () => {
    const pptx = await openPptx(m.output);
    const cases = [[1, 'left', 48], [2, 'center', 48], [3, 'left', 96]];
    for (const [i, align, indent] of cases) {
      const b = m.slides[i].blocks.find((x) => x.runs.some((r) => r.text && r.text.startsWith('Every merchant')));
      assert.ok(b, `slide ${i + 1}: text was not extracted`);
      assert.equal(b.align, align);
      assert.equal(b.wrap, true, `slide ${i + 1}: fixture text should wrap`);
      assert.ok(Math.abs(b.indentPx - indent) < 3, `slide ${i + 1}: indent ${b.indentPx}, expected about ${indent}`);
      if (align === 'left') assert.ok(Math.abs(b.x - 120) < 3, `slide ${i + 1}: box starts at ${b.x}, expected 120`);
      const x = pptx.slides[i].xml;
      assert.doesNotMatch(x, /sw-indent/, 'the tag must not reach the file');
      assert.match(x, new RegExp(`indent="${Math.round(b.indentPx * (13.333 / 1920) * 914400)}"`));
    }
    // a hanging or indented list stays as it was where the text lines up (slide 1)
    assert.ok(m.slides[0].blocks.every((b) => !b.indentPx && !b.marginPx));
    assert.deepEqual(await validatePptx(readFileSync(m.output)), []);
  });

  test('renders in LibreOffice with the text clear of the counters', { skip: !canRender && 'soffice/pdftoppm not available' }, () => {
    renderCheck(m, dbg, 'pseudo');
  });
});

describe('command line through a symlinked folder', () => {
  // a plugin cache reached through a symlink: the scripts must still run, not exit silently
  let link;
  before(() => {
    link = join(tmp, 'linked-scripts');
    symlinkSync(join(here, '../slide-wright/scripts'), link, 'dir');
  });
  for (const script of ['export-pptx.mjs', 'check-deck.mjs']) {
    test(`${script} prints its usage`, () => {
      const r = spawnSync(process.execPath, [join(link, script)], { encoding: 'utf8' });
      assert.equal(r.status, 2, `exit ${r.status}, stderr: ${r.stderr}`);
      assert.match(r.stderr, /usage/);
    });
  }
});

describe('command line', () => {
  const cli = join(here, '../slide-wright/scripts/export-pptx.mjs');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  for (const [name, args, expected] of [
    ['no input', [], /^usage:/],
    ['non-numeric scale', ['deck.html', '--scale', 'abc'], /invalid --scale: abc/],
    ['unknown option', ['deck.html', '--bogus'], /unknown option: --bogus/],
    ['option without a value', ['deck.html', '-o'], /-o needs a value/],
  ]) {
    test(`rejects: ${name}`, () => {
      const r = run(...args);
      assert.equal(r.status, 2);
      assert.match(r.stderr, expected);
    });
  }
});

// ---- the validator itself: it must flag each defect it claims to catch ---------------------
describe('ooxml validator', () => {
  let good;
  before(async () => {
    const m = await exportDeck({ input: join(here, 'fixtures/edge.html'), output: join(tmp, 'val-src.pptx'), route: offlineRoute() });
    good = readFileSync(m.output);
  });

  // apply `edit` to the package, return the validator's verdict
  async function broken(edit) {
    const zip = await JSZip.loadAsync(good);
    await edit(zip);
    return validatePptx(await zip.generateAsync({ type: 'nodebuffer' }));
  }
  const patch = (name, fn) => async (zip) => zip.file(name, fn(await zip.file(name).async('string')));

  test('control: the untouched export is valid', async () => {
    assert.deepEqual(await validatePptx(good), []);
  });

  const cases = [
    ['colour with #', patch('ppt/slides/slide1.xml', (x) => x.replace(/srgbClr val="([0-9A-F]{6})"/, 'srgbClr val="#$1"')), /invalid colour/],
    ['8-digit colour (alpha baked into hex)', patch('ppt/slides/slide1.xml', (x) => x.replace(/srgbClr val="([0-9A-F]{6})"/, 'srgbClr val="$100"')), /invalid colour/],
    ['alpha out of range', patch('ppt/slides/slide1.xml', (x) => x.replace(/<a:alpha val="\d+"\/>/, '<a:alpha val="250000"/>')), /alpha/],
    ['font size out of range', patch('ppt/slides/slide1.xml', (x) => x.replace(/ sz="\d+"/, ' sz="5"')), /font size/],
    ['unknown alignment', patch('ppt/slides/slide1.xml', (x) => x.replace(/algn="l"/, 'algn="left"')), /alignment/],
    ['duplicate shape ids', patch('ppt/slides/slide1.xml', (x) => x.replace(/<p:cNvPr id="3"/, '<p:cNvPr id="2"')), /duplicate shape ids/],
    ['dangling relationship id in a slide', patch('ppt/slides/slide1.xml', (x) => x.replace(/r:embed="rId\d+"/, 'r:embed="rId99"')), /not declared/],
    ['truncated XML', patch('ppt/slides/slide2.xml', (x) => x.slice(0, x.length - 40)), /not well-formed/],
    ['missing leading-space preserve flag', patch('ppt/slides/slide1.xml', (x) => x.replace('<a:t xml:space="preserve">', '<a:t>')), /xml:space/],
    ['shape completely off-slide', patch('ppt/slides/slide1.xml', (x) => x.replace(/<a:off x="\d+" y="\d+"\/>(<a:ext cx="[1-9])/, '<a:off x="99999999" y="0"/>$1')), /outside the slide/],
    ['part without a content type', patch('[Content_Types].xml', (x) => x.replace(/<Override[^>]*PartName="\/ppt\/slides\/slide2.xml"[^>]*\/>/, '')), /no content type/],
    ['content-type override for a missing part', patch('[Content_Types].xml', (x) => x.replace('</Types>', '<Override PartName="/ppt/slideMasters/slideMaster9.xml" ContentType="x"/></Types>')), /not in the package/],
    ['relationship to a missing part', async (zip) => { const f = Object.keys(zip.files).find((n) => /ppt\/media\/.*\.png$/.test(n)); zip.remove(f); }, /not in the package/],
    ['slide not listed in sldIdLst', patch('ppt/presentation.xml', (x) => x.replace(/<p:sldId [^>]*\/>/, '')), /not in <p:sldIdLst>/],
    ['duplicate slide ids', patch('ppt/presentation.xml', (x) => x.replace(/(<p:sldId id=")257"/, '$1256"')), /duplicate slide ids/],
    ['notes page without notes master link', patch('ppt/notesSlides/_rels/notesSlide1.xml.rels', (x) => x.replace(/<Relationship [^>]*notesMaster[^>]*\/>/, '')), /notes master/],
    ['corrupt image', async (zip) => { const f = Object.keys(zip.files).find((n) => /ppt\/media\/.*\.png$/.test(n)); zip.file(f, Buffer.from('not a png at all')); }, /not a PNG/],
  ];
  for (const [name, edit, expected] of cases) {
    test(`flags: ${name}`, async () => {
      const errs = await broken(edit);
      assert.ok(errs.some((e) => expected.test(e)), `expected ${expected}, got ${JSON.stringify(errs)}`);
    });
  }

  test('does not flag pptxgenjs\'s unusual child order in <p:presentation> (PowerPoint needs it as written)', async () => {
    const pres = (await JSZip.loadAsync(good)).file('ppt/presentation.xml');
    const xml = await pres.async('string');
    assert.ok(xml.indexOf('<p:sldIdLst>') < xml.indexOf('<p:notesMasterIdLst>'), 'premise: pptxgenjs order changed; revisit finalizePackage');
  });
});

// ---- failure modes -------------------------------------------------------------------
describe('failure modes', () => {
  test('a non-deck HTML file fails with a clear message', async () => {
    const f = join(tmp, 'plain.html');
    (await import('node:fs')).writeFileSync(f, '<html><body><h1>hi</h1></body></html>');
    await assert.rejects(exportDeck({ input: f, output: join(tmp, 'plain.pptx'), timeout: 1500 }), /No ready reveal\.js instance/);
  });
});
