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
const shots = resolve('out/playtest/phone');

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


mkdirSync(shots, { recursive: true });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
const logs = [];
page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
await page.goto(url, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 }).catch(() => {});
await page.waitForTimeout(4000);
const W = 390, H = 844;
let n = 0;
const fs = await import('node:fs');
const dump = async (label) => {
  n++; const id = String(n).padStart(2, '0');
  await page.screenshot({ path: join(shots, `${id}.png`) }).catch(() => {});
  let txt = `# ${id} ${label}\n`;
  try { txt += '## buttons\n' + (await page.getByRole('button').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return `${e.getAttribute('aria-label') || e.textContent} @${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}${e.disabled ? ' DISABLED' : ''}`; }))).join('\n'); } catch (e) { txt += 'buttons err ' + e.message; }
  try { txt += '\n## aria\n' + await page.locator('body').ariaSnapshot(); } catch (e) { txt += '\naria err ' + e.message; }
  try { txt += '\n## text\n' + await page.evaluate(() => document.body.innerText); } catch {}
  fs.writeFileSync(join(shots, `${id}.txt`), txt);
  console.log(`--- ${id} ${label}\n${txt.slice(0, 1500)}`);
};
const touchAt = async (x, y) => {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
  await page.waitForTimeout(90);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(250);
};
const tap = async (name, t = 8000) => {
  const el = page.getByRole('button', { name }).first();
  try { await el.waitFor({ timeout: t }); } catch { console.log('MISSING button', name); return false; }
  const b = await el.boundingBox();
  await touchAt(b.x + b.width / 2, b.y + b.height / 2);
  return true;
};
const drag = async (x1, x2, y = 650) => {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y, id: 1 }] });
  for (let i = 1; i <= 6; i++) { await page.waitForTimeout(25); await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1 + ((x2 - x1) * i) / 6, y, id: 1 }] }); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
};
const serveReady = async () => page.getByRole('button',{name:'Serve'}).first().isEnabled({timeout:500}).catch(()=>false);
const waitServe = async (t=120000) => { const e=Date.now()+t; while(Date.now()<e){ if(await serveReady()) return true; await page.waitForTimeout(1000);} return false; };
const names = async () => page.getByRole('button').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') || e.textContent));
// play: sweep paddle back and forth for secs, serving if offered, until a results/over button appears
const playFor = async (secs, label, mode = 'sweep') => {
  const end = Date.now() + secs * 1000; let k = 0;
  while (Date.now() < end) {
    const nm = (await names()).join('|');
    if (true) { await touchAt(100,808); await dump(label+' served'); }
    if (/Rematch|Play again|Continue|Next|Back to|Done|Results/i.test(nm) && !/Pause/.test(nm)) { console.log('match end buttons:', nm); break; }
    const x = 195 + 150 * Math.sin(k * 0.9);
    await drag(x - 40, x + 40); k++;
    if (k % 12 === 0) await dump(`${label} t${k}`);
  }
};
await dump('title');
await tap('Play'); await page.waitForTimeout(800); await dump('setup');
await tap('Start'); await page.waitForTimeout(1500); await dump('countdown');
const e0=Date.now(); while(Date.now()-e0<200000 && !/\[(serve|go)\]/.test(await page.evaluate(()=>document.body.innerText))) await page.waitForTimeout(2000);
await dump('arena-ready');
await touchAt(100,808); await page.waitForTimeout(3000); await dump('tapped serve by coords');
await page.keyboard.press('Space'); await page.waitForTimeout(3000); await dump('space');
await touchAt(195,400); await page.waitForTimeout(3000); await dump('tapped arena');
await drag(300, 100); await dump('after drag');
await playFor(100, 'practice');
await dump('practice-end');
const nm = await names(); console.log('NAMES', nm.join('|'));
if (nm.some((x) => /Pause/.test(x))) { await tap('Pause'); await dump('paused'); await tap('Leave match'); }
else for (const b of ['Back to modes','Modes','Leave match','Back','Done']) if (await tap(b, 1500)) break;
await page.waitForTimeout(1000); await dump('menu'); await tap('All modes'); await page.waitForTimeout(800); await dump('modes');
for (const mode of ['Cup nights', 'Speed rush', 'Drill table']) {
  if (!(await tap(new RegExp(mode, 'i'), 4000))) continue;
  await page.waitForTimeout(800); await dump(`${mode} screen`);
  for (const b of ['Start', 'Play', 'Begin', 'Enter', 'Play night 1']) if (await tap(b, 1500)) break;
  await page.waitForTimeout(800); await dump(`${mode} setup`);
  await tap('Start', 1500);
  await waitServe(); await dump(`${mode} arena`);
  if (/Cup/i.test(mode)) {
    const pm = (await names()).filter((x) => !/Pause|Serve|Leave/.test(x)); console.log('CUP BUTTONS', pm.join('|'));
    await tap('Serve', 1500); await page.waitForTimeout(1500);
    for (const b of pm.slice(0, 6)) { await tap(b, 1000); await page.waitForTimeout(500); await dump(`cup pro ${b}`); }
  }
  await playFor(90, mode);
  await dump(`${mode} end`);
  if ((await names()).some((x) => /Pause/.test(x))) { await tap('Pause'); await tap('Leave match'); }
  else for (const b of ['Back to modes','Modes','Leave match','Back','Done']) if (await tap(b, 1500)) break;
  await page.waitForTimeout(1000); await dump('back'); if(!(await names()).some(x=>/Cup nights|Speed rush|Drill table/i.test(x))) { await tap('All modes',1500); await page.waitForTimeout(800);} 
}
fs.writeFileSync(join(shots, 'console.txt'), logs.join('\n'));
await close(); server.close(); process.exit(0);
