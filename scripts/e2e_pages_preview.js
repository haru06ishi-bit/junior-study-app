// Check the immutable preview reported by Cloudflare for this PR commit.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {chromium} = require('playwright');

const repository = 'haru06ishi-bit/junior-study-app';

async function findPreview(sha) {
  assert.match(sha, /^[0-9a-f]{40}$/);
  const checkUrl = `https://api.github.com/repos/${repository}/commits/${sha}/check-runs`;
  const headers = {Accept: 'application/vnd.github+json'};
  if (process.env.PREVIEW_GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.PREVIEW_GITHUB_TOKEN}`;
  for (let attempt = 0; attempt < 24; attempt++) {
    const response = await fetch(checkUrl, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, 200, 'GitHub check-runs API');
    const {check_runs: checks} = await response.json();
    const pages = checks.find(check => check.name === 'Cloudflare Pages'
      && check.app?.slug === 'cloudflare-workers-and-pages' && check.head_sha === sha);
    if (pages?.status === 'completed') {
      assert.equal(pages.conclusion, 'success', 'Cloudflare Pages deployment');
      const preview = pages.output?.summary?.match(/https:\/\/[a-f0-9]{8}\.junior-study-app\.pages\.dev\b/)?.[0];
      assert(preview, 'Cloudflare reported an immutable preview URL');
      return new URL('/', preview);
    }
    await new Promise(resolve => setTimeout(resolve, 10000));
  }
  throw new Error('Cloudflare Pages did not report a completed deployment for this commit');
}

async function verifyDelivery(base, version) {
  const read = path => fetch(new URL(path, base), {redirect: 'error', signal: AbortSignal.timeout(15000)});
  const home = await read('/');
  assert.equal(home.status, 200, 'preview homepage');
  const csp = home.headers.get('content-security-policy') || '';
  assert.match(csp, /(?:^|;)\s*default-src 'self'/);
  assert.match(csp, /(?:^|;)\s*object-src 'none'/);
  assert.match(csp, /(?:^|;)\s*script-src 'self'(?: |;|$)/);
  assert.match(csp, /(?:^|;)\s*frame-ancestors 'none'/);
  assert.doesNotMatch(csp.match(/(?:^|;)\s*script-src [^;]*/)?.[0] || '', /'unsafe-inline'/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  const worker = await read('/sw.js');
  assert.equal(worker.status, 200);
  assert((await worker.text()).includes(`study-app-shell-v${version}`), 'deployed service worker version');
  for (const path of ['/README.md', '/docs/RELEASE_READINESS_V0480.md', '/functions/api/explain.js']) {
    assert.equal((await read(path)).status, 404, `internal file blocked: ${path}`);
  }
}

async function download(page, id) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator(id).click()]);
  return fs.readFile(await file.path(), 'utf8');
}

async function verifyBrowser(browser, base, version, width) {
  const context = await browser.newContext({viewport: {width, height: 780}, acceptDownloads: true});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(base.href);
    await page.waitForFunction(v => document.querySelector('#dataVersion')?.textContent.includes(`アプリ ${v} /`), version);
    await page.waitForFunction(async v => navigator.serviceWorker.controller
      && (await caches.keys()).includes(`study-app-shell-v${v}`), version);
    assert(await page.locator('#dailyStudyHero').isVisible());
    await page.getByRole('button', {name: '高校入試対策', exact: true}).click();
    assert.equal(await page.locator('#dailyStudyHero').isVisible(), false);
    await page.locator('[data-action=entranceDiagnostic]').click();
    assert.equal(await page.locator('#quizProgress').textContent(), '1 / 18');
    await page.locator('[data-nav=homeView]').click();

    const offlineShell = await page.evaluate(async () => {
      const response = await caches.match('/');
      return {controlled:!!navigator.serviceWorker.controller, status:response?.status, redirected:response?.redirected};
    });
    assert.deepEqual(offlineShell, {controlled:true, status:200, redirected:false}, 'cache has the canonical homepage');
    await context.setOffline(true);
    try {
      await page.goto(base.href);
    } catch(error) {
      throw new Error(`Offline launch with ${JSON.stringify(offlineShell)}: ${error.message}`);
    }
    assert.equal(await page.locator('[data-home-mode=entrance]').getAttribute('aria-pressed'), 'true');
    await page.locator('#entrancePracticeStart').click();
    await page.locator('#playView.active').waitFor();
    const subjects = await page.evaluate(() => state.session.map(q => q.subject));
    assert.equal(subjects.length, 20);
    assert.deepEqual(['japanese', 'english', 'math'].map(subject =>
      subjects.filter(value => value === subject).length), [8, 8, 4]);
    await page.locator('#dontKnow').click();
    await page.waitForFunction(async () => await AnswerHistory.count() === 1);

    await page.reload();
    await page.locator('#homeView [data-action=stats]').click();
    const json = JSON.parse(await download(page, '#exportAnswerJson'));
    assert.equal(json.schemaVersion, 1);
    assert.equal(json.attempts.length, 1);
    assert.equal(json.attempts[0].questionVersion, version);
    assert.equal(json.attempts[0].dontKnow, true);
    const csv = await download(page, '#exportAnswerCsv');
    assert(csv.includes('questionId') && csv.includes(json.attempts[0].questionId));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    console.log(`PASS deployed preview: CSP, offline practice, local history and exports at ${width}px`);
  } finally {
    await context.close();
  }
}

async function main() {
  const source = await fs.readFile('app.js', 'utf8');
  const version = source.match(/^const APP_VERSION='([^']+)'/)[1];
  const preview = await findPreview(process.env.PREVIEW_COMMIT || '');
  console.log(`Checking ${preview.href} for v${version}`);
  let failed = false;
  const check = async (name, run) => {
    try { await run(); }
    catch (error) {
      failed = true;
      reportFailure(name, error);
    }
  };
  await check('Preview delivery', () => verifyDelivery(preview, version));
  const browser = await chromium.launch();
  try {
    for (const width of [320, 375]) await check(`Preview browser ${width}px`, () => verifyBrowser(browser, preview, version, width));
  } finally {
    await browser.close();
  }
  if (failed) process.exitCode = 1;
}
function reportFailure(name, error) {
  const details = String(error?.message || error).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.error(`::error::${name}: ${details}`);
}
main().catch(error => {
  reportFailure('Preview setup', error);
  process.exitCode = 1;
});
