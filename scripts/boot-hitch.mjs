// Loading-screen probe: clicks through the gate and reports how long the page was blocked while the city built.
//   node scripts/boot-hitch.mjs [query] [timeoutSeconds]   e.g. node scripts/boot-hitch.mjs "q=med" 120
// Run it against a build (`pnpm build && pnpm preview`). URL and CHROME override the target and the browser;
// ARGS replaces the GPU flags; OUT saves a screenshot of the arrival.
import { chromium } from 'playwright-core';
const [,, q = '', secs = '120'] = process.argv;
const exe = process.env.CHROME || `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const args = process.env.ARGS?.split(' ') ?? ['--enable-unsafe-webgpu', '--use-angle=metal', '--ignore-gpu-blocklist'];
const browser = await chromium.launch({ executablePath: exe, headless: true, args });
const page = await browser.newPage({ viewport: { width: Number(process.env.W) || 1600, height: Number(process.env.H) || 900 } });
page.on('console', (m) => { if (/\[night\] (pre-warm|async|falling)/.test(m.text()) || m.type() === 'error') console.log('  ', m.text().slice(0, 240)); });
page.on('pageerror', (e) => console.log('  [pageerror]', e.message.slice(0, 240)));
await page.addInitScript(() => {
  const w = window; w.__tasks = []; w.__gaps = [];
  new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__tasks.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true });
  let last = 0;
  const f = (t) => { if (last) w.__gaps.push([last, t - last]); last = t; requestAnimationFrame(f); };
  requestAnimationFrame(f);
});
await page.goto(`${process.env.URL || 'http://localhost:4321/'}?prof&${q}`);
await page.waitForTimeout(3000); // the landing car loads and the gate prefetches
await page.click('.gate-enter');
const enter = await page.evaluate(() => performance.now());
const wait = (c) => page.waitForFunction((c) => document.documentElement.classList.contains(c), c, { timeout: Number(secs) * 1000 }).then(() => page.evaluate(() => performance.now()));
const booted = await wait('is-booted'), landed = await wait('is-landed');
await page.waitForTimeout(3000);
const { tasks, gaps, backend, tier } = await page.evaluate(() => ({ tasks: window.__tasks, gaps: window.__gaps, backend: document.documentElement.dataset.backend, tier: document.documentElement.dataset.tier }));
const span = (list, a, b) => { const d = list.filter(([t]) => t >= a && t < b).map(([, x]) => x); return { max: Math.round(Math.max(0, ...d)), over100: d.filter((x) => x > 100).length, sumOver100: Math.round(d.filter((x) => x > 100).reduce((x, y) => x + y, 0)) }; };
console.log(backend, tier, q, 'enter → booted', Math.round(booted - enter), 'ms, → landed', Math.round(landed - enter), 'ms');
console.log('  loading  blocked', JSON.stringify(span(tasks, enter, booted)), 'frame gaps', JSON.stringify(span(gaps, enter, booted)));
console.log('  arrival  blocked', JSON.stringify(span(tasks, booted, 1e9)), 'frame gaps', JSON.stringify(span(gaps, booted, 1e9)));
if (process.env.OUT) await page.screenshot({ path: process.env.OUT, timeout: 60000 });
await browser.close();
