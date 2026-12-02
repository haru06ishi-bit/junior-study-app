// Same-origin upgrade from the last main release. Requires Git history, OpenSSL,
// and Playwright Chromium. Uses the actual Service Workers and synthetic records.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash, X509Certificate} = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '..');
const legacyCommit = '96970d9ae9dd2f3a237817ac94757c743deba8c8';
const version = fs.readFileSync(path.join(root, 'app.js'), 'utf8').match(/^const APP_VERSION='([^']+)'/)[1];
const mediaTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
};
const keys = ['studyHistory', 'missedQuestions', 'schoolTextbookPreference', 'lastQuizSelection'];

async function startFixture(legacy, key, cert) {
  const routes = new Set(JSON.parse(fs.readFileSync(path.join(root, '_routes.json'), 'utf8')).exclude);
  const middlewareSource = fs.readFileSync(path.join(root, 'functions/_middleware.js'));
  const {onRequest} = await import('data:text/javascript;base64,' + middlewareSource.toString('base64'));
  const globalHeaders = Object.fromEntries(fs.readFileSync(path.join(root, '_headers'), 'utf8')
    .split('\n\n')[0].split('\n').slice(1).filter(line => line.trim()).map(line => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
    }));
  let current = false;
  const server = https.createServer({key, cert}, async (req, res) => {
    try {
      const url = new URL(req.url, 'https://127.0.0.1');
      const pathname = url.pathname;
      const home = current ? root : legacy;
      // Pages redirects the physical index filename to the canonical homepage.
      if (current && pathname === '/index.html') {
        res.writeHead(308, {Location: '/'});
        res.end();
        return;
      }
      if (current && !routes.has(pathname)) {
        const outcome = await onRequest({request: new Request(url), next: () => null});
        if (outcome) {
          res.writeHead(outcome.status, Object.fromEntries(outcome.headers));
          res.end(await outcome.text());
          return;
        }
      }
      const file = path.resolve(home, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (!file.startsWith(home + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        ...(current ? globalHeaders : {}),
        'Content-Type': mediaTypes[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(fs.readFileSync(file));
    } catch (error) {
      res.writeHead(500).end();
      console.error(error);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {server, base: `https://127.0.0.1:${server.address().port}/`, upgrade: () => {current = true;}};
}

async function waitForVersion(page, expected) {
  await page.waitForFunction(expected =>
    document.getElementById('dataVersion').textContent.includes(`アプリ ${expected}`) && state.questionBank.length > 0, expected);
}

async function waitForCache(page, expected) {
  await page.waitForFunction(async expected => {
    if (!navigator.serviceWorker.controller) return false;
    const names = await caches.keys();
    return names.length === 1 && names[0] === `study-app-shell-v${expected}`;
  }, expected);
}

function readRecords(page) {
  return page.evaluate(keys => Object.fromEntries(keys.map(key => [key, JSON.parse(localStorage.getItem(key))])), keys);
}

async function readBackup(page, temporaryPath) {
  await page.locator('#homeView [data-action=backup]').click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#exportBackup').click()]);
  await download.saveAs(temporaryPath);
  return JSON.parse(fs.readFileSync(temporaryPath, 'utf8'));
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'study-upgrade-'));
  const legacy = path.join(temp, 'legacy');
  let fixture;
  let browser;
  try {
    fs.mkdirSync(legacy);
    const archive = execFileSync('git', ['archive', legacyCommit], {cwd: root, maxBuffer: 20 * 1024 * 1024});
    execFileSync('tar', ['-xf', '-', '-C', legacy], {input: archive});
    const keyPath = path.join(temp, 'key.pem');
    const certPath = path.join(temp, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', keyPath, '-out', certPath], {stdio: 'ignore'});
    const cert = fs.readFileSync(certPath);
    const publicKey = new X509Certificate(cert).publicKey.export({type: 'spki', format: 'der'});
    const fingerprint = createHash('sha256').update(publicKey).digest('base64');
    fixture = await startFixture(legacy, fs.readFileSync(keyPath), cert);
    const channel = process.env.E2E_BROWSER_CHANNEL;
    browser = await chromium.launch({
      ...(channel ? {channel} : {}),
      args: [`--ignore-certificate-errors-spki-list=${fingerprint}`],
    });
    const context = await browser.newContext({viewport: {width: 375, height: 780}});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('dialog', dialog => dialog.accept());
    const {base} = fixture;
    await context.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    await page.goto(base);
    await waitForVersion(page, '0.44.9');
    await waitForCache(page, '0.44.9');
    const legacyCount = await page.evaluate(() => state.builtInQuestions.length);

    await page.locator('#homeView [data-action=textbooks]').click();
    const district = await page.locator('#schoolDistrict option').nth(1).getAttribute('value');
    await page.locator('#schoolDistrict').selectOption(district);
    await page.locator('[data-nav=homeView]').first().click();
    await page.locator('#homeView [data-action=quiz]').click();
    await page.locator('#gradeChoices button', {hasText: '中3'}).click();
    await page.locator('#subjectChoices button', {hasText: '数学'}).click();
    await page.locator('#unitChoices input[type=checkbox]').first().check();
    await page.locator('#startQuiz').click();
    await page.locator('#playView.active').waitFor();
    for (let i = 0; i < 5 && await page.locator('#playView.active').count(); i++) {
      await page.locator('#dontKnow').click();
      await page.locator('#nextQuestion').click();
    }
    await page.locator('#resultView.active').waitFor();
    const before = await readRecords(page);
    assert.equal(before.studyHistory.length, 1);
    assert(before.missedQuestions.length > 0);
    assert.equal(before.schoolTextbookPreference.district, district);
    assert.equal(before.lastQuizSelection.subject, 'math');

    await page.locator('#backHomeResult').click();
    const backupPath = path.join(temp, 'legacy-backup.json');
    const backup = await readBackup(page, backupPath);
    assert.equal(backup.app, '30min-study');
    for (const key of keys) assert.deepEqual(JSON.parse(backup.data[key]), before[key], key);

    fixture.upgrade();
    const response = await page.goto(base);
    assert.match(response.headers()['content-security-policy'], /default-src 'self'/);
    await waitForVersion(page, version);
    await waitForCache(page, version);
    assert.deepEqual(await readRecords(page), before, 'same-origin upgrade must retain raw records');
    assert((await page.evaluate(() => state.builtInQuestions.length)) > legacyCount);
    await page.locator('#homeView [data-action=review]').click();
    await page.locator('#reviewView.active').waitFor();
    assert.match(await page.locator('#reviewSummary').textContent(), /[1-9]問/);
    const fileStatus = await page.evaluate(async () => {
      const responses = await Promise.all(['/app.js', '/README.md', '/functions/api/explain.js']
        .map(url => fetch(url)));
      return responses.map(response => response.status);
    });
    assert.deepEqual(fileStatus, [200, 404, 404]);

    const restoreContext = await browser.newContext({viewport: {width: 375, height: 780}});
    const restore = await restoreContext.newPage();
    restore.on('pageerror', error => errors.push(String(error)));
    restore.on('dialog', dialog => dialog.accept());
    await restore.goto(base);
    await waitForVersion(restore, version);
    await restore.locator('#homeView [data-action=backup]').click();
    await restore.locator('#backupFile').setInputFiles(backupPath);
    await restore.locator('#backupPreview:not([hidden])').waitFor();
    await restore.locator('#replaceBackup').click();
    assert.match(await restore.locator('#importBackupStatus').textContent(), /置き換えました/);
    const restored = await readRecords(restore);
    for (const key of keys) assert.deepEqual(restored[key], before[key], `legacy backup restores ${key}`);
    await restoreContext.close();

    await context.setOffline(true);
    await page.goto(base);
    await waitForVersion(page, version);
    assert.deepEqual(await readRecords(page), before, 'offline reload must retain records');
    await page.locator('#homeView [data-action=entranceDiagnostic]').click();
    await page.locator('#playView.active').waitFor();
    assert.equal(await page.locator('#quizProgress').textContent(), '1 / 18');
    const legacyQuestionId = before.studyHistory[0].answerResults[0].questionId;
    assert(await page.evaluate(id=>legacyAnsweredQuestions.has(id),legacyQuestionId));
    await page.locator('#dontKnow').click();
    await page.waitForFunction(async()=>await AnswerHistory.count()===1);
    const [offlineAttempt]=await page.evaluate(()=>AnswerHistory.all());
    assert.equal(offlineAttempt.dontKnow,true);
    assert.equal(offlineAttempt.questionVersion,version);
    await page.reload();
    await waitForVersion(page,version);
    assert.equal(await page.evaluate(()=>AnswerHistory.count()),1,'offline attempt persists on offline reload');
    assert.deepEqual(errors, []);
    console.log(`PASS HTTPS same-origin v0.44.9 → v${version}: local records, backup restore, CSP/middleware fixture, PWA cache and offline diagnosis`);
  } finally {
    await browser?.close();
    fixture?.server.close();
    fs.rmSync(temp, {recursive: true, force: true});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
