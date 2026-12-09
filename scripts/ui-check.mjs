/**
 * Loads the dashboard in a real headless browser and reports any console
 * errors, failed requests, or missing views. This catches front-end mistakes
 * that a syntax check cannot - for example a wrong element id.
 */
import { execSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Puppeteer is not a dependency of this project - it is only needed by this one
 * script, so it is usually installed globally. Try the normal resolution first
 * and fall back to the global install, rather than hard-coding anyone's path.
 */
async function loadPuppeteer() {
  try {
    return (await import('puppeteer')).default;
  } catch { /* not installed locally - try the global root below */ }

  let root;
  try {
    root = execSync('npm root -g', { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('puppeteer not found. Install it with:  npm install -g puppeteer');
  }
  const entry = path.join(root, 'puppeteer', 'lib', 'esm', 'puppeteer', 'puppeteer.js');
  return (await import(pathToFileURL(entry).href)).default;
}

const puppeteer = await loadPuppeteer();

const BASE = process.env.UI_CHECK_URL || 'http://127.0.0.1:4318';
const errors = [];
const failed = [];

// Uses the Chrome already installed on this computer. CHROME_PATH overrides it
// when Chrome is somewhere puppeteer cannot find on its own.
const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--no-sandbox'],
  ...(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : { channel: 'chrome' }),
});
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 1000 });

page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`PAGE ERROR: ${e.message}`));
page.on('requestfailed', (r) => failed.push(`${r.url()} - ${r.failure()?.errorText}`));

await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 60000 });
await new Promise((r) => setTimeout(r, 2500));

const views = ['team', 'chain', 'manager', 'discussion', 'room', 'git', 'settings'];
for (const view of views) {
  await page.click(`.tab[data-view="${view}"]`);
  await new Promise((r) => setTimeout(r, view === 'git' || view === 'settings' ? 3500 : 700));
  const visible = await page.$eval(`.view[data-view="${view}"]`, (el) => el.classList.contains('is-active'));
  console.log(`  ${visible ? '[PASS]' : '[FAIL]'} view renders: ${view}`);
  await page.screenshot({ path: `scripts/shot-${view}.png` });
}

// Check key live data actually rendered.
await page.click('.tab[data-view="team"]');
await new Promise((r) => setTimeout(r, 600));
const cards = await page.$$eval('.emp-card', (n) => n.length);
console.log(`  ${cards > 0 ? '[PASS]' : '[FAIL]'} employee cards rendered: ${cards}`);

const wsState = await page.$eval('#connection', (el) => el.dataset.state + '/' + el.textContent.trim());
console.log(`  ${wsState.startsWith('open') ? '[PASS]' : '[FAIL]'} websocket: ${wsState}`);

const ws = await page.$eval('#workspace-name', (el) => el.textContent.trim());
console.log(`  [INFO] workspace chip: ${ws}`);

// Exercise the Add Employee modal, including live model loading.
await page.click('#btn-add-employee');
await new Promise((r) => setTimeout(r, 3000));
const modalOpen = await page.$eval('#modal-backdrop', (el) => !el.hidden);
const modelCount = await page.$$eval('#f-model option', (n) => n.length);
const modelSource = await page.$eval('#model-source', (el) => el.textContent.trim());
console.log(`  ${modalOpen ? '[PASS]' : '[FAIL]'} add-employee modal opens`);
console.log(`  ${modelCount > 1 ? '[PASS]' : '[FAIL]'} model dropdown populated: ${modelCount} options`);
console.log(`  [INFO] ${modelSource.slice(0, 120)}`);
await page.screenshot({ path: 'scripts/shot-modal.png' });

console.log('');
console.log(`  Console errors : ${errors.length}`);
for (const e of errors.slice(0, 10)) console.log(`     ! ${e.slice(0, 200)}`);
console.log(`  Failed requests: ${failed.length}`);
for (const f of failed.slice(0, 10)) console.log(`     ! ${f.slice(0, 200)}`);

await browser.close();
process.exit(errors.length === 0 && failed.length === 0 ? 0 : 1);
