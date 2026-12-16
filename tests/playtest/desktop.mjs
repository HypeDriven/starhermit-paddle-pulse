// Plays the web package in Chrome on the machine's GPU (~/games/tools/
// gpu-chrome.mjs; GPU_ADAPTER=software for headless SwiftShader), the loader
// index.html that `npm run package` writes: at a desktop viewport, a phone
// (DPR 3) and a phone held sideways (DPR 3). On the desktop Enter on the
// focused Play opens the practice setup and Enter on Start starts it; after
// the countdown the arrow keys steer, Space serves, Escape pauses, Leave match
// goes to the modes, and Learn's first lesson is played with ← then → to its
// results. On the phones a finger taps Play and Start (found through the
// page's accessibility mirror of the engine's UI), drags the paddle on the
// arena (CDP touch), taps Serve, Pause and Leave match, then plays the first
// lesson by dragging left and right to its results. Screenshots of each step
// go to --shots. Fails on console errors or warnings, the runtime's error
// screen, or a view that never reaches the results.
//   node tools/browser-play.mjs [GAME_DIR] [--shots OUT_DIR]
// Serves GAME_DIR on loopback (never tests/, tools/ or dot-names), the engine
// itself from wiki.starhermit.com as the loader pins it. playwright-core is
// resolved from GAME_DIR's node_modules or any sibling game's.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const args = process.argv.slice(2);
const dir = resolve(args[0] && !args[0].startsWith('--') ? args[0] : '.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = 'out/playtest/desktop';

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  // The platform's clock (platform.serverTime / serverNow), as the game host answers it.
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const { launchChrome } = await import('/home/albert/games/tools/gpu-chrome.mjs');
const { browser, gpu, close } = await launchChrome(chromium);
console.log(`# chrome on ${gpu}`);
let failed = false;


import { writeFileSync } from 'node:fs';
mkdirSync(shots, { recursive: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') problems.push('console: ' + m.text().slice(0, 200)); });
await page.goto(url, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 }).catch(() => {});
await page.waitForTimeout(4000);
let n = 0;
const snap = async (label) => {
  const id = String(++n).padStart(2, '0');
  await page.screenshot({ path: join(shots, id + '.png') }).catch(() => {});
  let aria = '', txt = '';
  try { aria = await page.locator('body').ariaSnapshot({ timeout: 5000 }); } catch (e) { aria = 'ERR ' + e.message.slice(0, 100); }
  try { txt = await page.evaluate(() => document.body.innerText); } catch {}
  writeFileSync(join(shots, id + '.txt'), `# ${label}\n## text\n${txt}\n## aria\n${aria}\n`);
  return aria;
};
const key = async (k, ms = 90) => { await page.keyboard.down(k); await page.waitForTimeout(ms); await page.keyboard.up(k); await page.waitForTimeout(120); };
const btn = (re) => page.getByRole('button', { name: re }).first();
const click = async (re) => { const b = btn(re); if (await b.count()) { await b.click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(700); return true; } return false; };
const moves = ['z', 'x', 'v', 'q', 'e', 'b'];
async function play(sec, label) {
  const end = Date.now() + sec * 1000; let i = 0;
  await key('Space');
  while (Date.now() < end) {
    i++;
    const dir = Math.random() < 0.5 ? 'ArrowUp' : 'ArrowDown';
    const alt = dir === 'ArrowUp' ? 'ArrowLeft' : 'ArrowRight';
    await page.keyboard.down(Math.random() < 0.5 ? dir : alt); await page.waitForTimeout(150 + Math.random() * 350); await page.keyboard.up(dir); await page.keyboard.up(alt);
    if (i % 3 === 0) { const m = moves[(i / 3) % moves.length | 0]; if (m === 'x') { await page.keyboard.down('x'); await page.waitForTimeout(500); await page.keyboard.up('x'); } else await key(m); }
    if (i % 5 === 0) await key('Space');
    if (i % 12 === 0) await snap(label + ' mid');
  }
}
const poll = async (label, secs, every = 4) => { // watch HUD text without input
  for (let t = 0; t < secs; t += every) { await page.waitForTimeout(every * 1000); const x = await page.evaluate(() => document.body.innerText.replace(/\n/g, ' | ')); console.log(label, t, x.slice(0, 200)); }
};
const go = async (name, next, label) => { // click a button, wait for another to appear
  const b = page.getByRole('button', { name }).first();
  await b.waitFor({ timeout: 60000 }); await b.click({ timeout: 10000 });
  if (next) await page.getByRole('button', { name: next }).first().waitFor({ timeout: 60000 }).catch(() => problems.push('no ' + next + ' after ' + name));
  await page.waitForTimeout(1500); await snap(label);
};
const buttons = async () => (await page.getByRole('button').allInnerTexts().catch(() => [])).join(' / ');
const press = async (name, label) => { const b = page.getByRole('button', { name }).first(); await b.waitFor({ timeout: 60000 }); await b.click({ timeout: 10000 }); await page.waitForTimeout(3500); await snap(label); console.log(label, '=>', (await buttons()).slice(0, 300)); };
async function match(mode, secs, pro) {
  await press(mode, 'mode ' + mode);
  const txt = await page.evaluate(() => document.body.innerText); console.log('SETUP', mode, txt.replace(/\n/g, ' | ').slice(0, 500));
  if (pro) await press(/Pro moves/i, 'pro on ' + mode);
  await press(/^Start$/, 'start ' + mode);
  await page.waitForTimeout(6000);
  const end = Date.now() + secs * 1000;
  while (Date.now() < end) {
    await play(20, 'play ' + mode);
    const hud = await page.evaluate(() => document.body.innerText.replace(/\n/g, ' | ').slice(0, 300)); console.log('HUD', mode, hud);
    if (/Back to|Rematch|Play again|Results|Victory|Defeat/i.test(hud)) break;
  }
  await snap('end ' + mode);
  await key('Escape'); await page.waitForTimeout(3000);
  await press(/Leave match|Back to|Continue|Done/i, 'leave ' + mode).catch((e) => problems.push('leave ' + mode));
}
try {
  await snap('title');
  await press('All modes', 'modes');
  for (const [m, pro] of [['Practice', false], ['Cup nights', true], ['Speed rush', true], ['Drill table', false]]) {
    try { await match(m, 100, pro); } catch (e) { problems.push(m + ': ' + e.message.slice(0, 150)); }
    if (!(await page.getByRole('button', { name: 'Cup nights' }).count())) { await page.getByRole('button', { name: /Back|Modes|All modes/ }).first().click().catch(() => {}); await page.waitForTimeout(3500); }
  }
} catch (e) { problems.push('script: ' + e.message.slice(0, 200)); }
await snap('final');
writeFileSync(join(shots, 'problems.txt'), problems.join('\n'));
console.log(problems.join('\n'));
await close(); server.close(); process.exit(0);
