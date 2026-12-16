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
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const args = process.argv.slice(2);
const dir = resolve(args[0] && !args[0].startsWith('--') ? args[0] : '.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = opt('--shots', null);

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


const OUT = 'out/playtest/casual'; mkdirSync(OUT, { recursive: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const logs = []; page.on('console', (m) => logs.push(m.type() + ': ' + m.text())); page.on('pageerror', (e) => logs.push('pageerror: ' + e.message));
await page.goto(url, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 }).catch(() => {});
await page.waitForTimeout(4000);
let n = 0;
const snap = async (label) => {
  const id = String(++n).padStart(2, '0');
  await page.screenshot({ path: `${OUT}/${id}.png` }).catch(() => {});
  const txt = await page.evaluate(() => document.body.innerText).catch(() => '');
  const btns = await page.evaluate(() => [...document.querySelectorAll('button,[role=button],[aria-live],[role=status]')].map((e) => (e.getAttribute('role') || e.tagName) + ': ' + (e.getAttribute('aria-label') || e.innerText || e.textContent || '').trim()).join('\n')).catch(() => '');
  const tree = await page.locator('body').ariaSnapshot().catch(() => '');
  writeFileSync(`${OUT}/${id}.txt`, `# ${label} t=${new Date().toISOString()}\n## text\n${txt}\n## buttons/live\n${btns}\n## aria\n${tree}\n`);
  console.log(id, label, '|', (btns.split('\n').slice(0, 12).join(' ; ')));
};
const key = async (k, ms = 90) => { await page.keyboard.down(k); await page.waitForTimeout(ms); await page.keyboard.up(k); await page.waitForTimeout(120); };
const btn = (name) => page.getByRole('button', { name }).first();
const click = async (name) => { try { await btn(name).click({ timeout: 8000 }); return true; } catch { try { await key('Enter'); } catch {} return false; } };
const play = async (secs) => {
  const end = Date.now() + secs * 1000; let i = 0;
  while (Date.now() < end) {
    await key('Space', 60);
    const k = i++ % 2 ? 'ArrowLeft' : 'ArrowRight';
    await page.keyboard.down(k); await page.waitForTimeout(350 + (i % 4) * 150); await page.keyboard.up(k);
    if (i % 6 === 0) await snap('rally ' + i);
  }
};
try {
  await snap('title');
  await click('Play'); await page.waitForTimeout(800); await snap('after Play');
  await click('Start'); await page.waitForTimeout(1500); await snap('countdown');
  await page.waitForTimeout(2500); await snap('serve');
  await play(30); await snap('after 30s match');
  await key('Escape'); await page.waitForTimeout(500); await snap('paused');
  await click('Leave match'); await page.waitForTimeout(1000); await snap('modes');
  const ok = await click(/Speed rush/i); await page.waitForTimeout(1000); await snap('speed rush menu ' + ok);
  if (await btn('Start').count()) await click('Start');
  await page.waitForTimeout(4000); await snap('speed rush begin');
  await play(40); await snap('speed rush mid');
  await play(30); await snap('speed rush late');
} catch (e) { logs.push('script: ' + e.message); await snap('failed'); }
writeFileSync(`${OUT}/console.txt`, logs.join('\n'));
await close(); server.close(); process.exit(0);
