// Use synthetic answers only. The browser exercises the real IndexedDB and
// download dialogs without placing any learner's data in the test artifacts.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');

const port = Number(process.env.E2E_PORT || 8771);
const base = `http://127.0.0.1:${port}/`;
const screenshotDir = process.env.E2E_SHOT_DIR || tmpdir();
const typedWrong = '=1+1,"練習用"';
const textWrong = '練習用の記述\n二行目 & 比較 < >';

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      if ((await fetch(base)).ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Local test server did not start');
}

async function begin(page, type, options = {}) {
  return page.evaluate(({type, options}) => {
    const id = options.id || (type === 'word' ? 'v0477_ja_kanji_write' : null);
    const q = id ? state.builtInQuestions.find(q => q.id === id)
      : state.builtInQuestions.find(q => q.type === type &&
        (options.recall
          ? q.subject === 'social' && RecallLadder.isRecallableChoice(q) && RecallLadder.hintSteps(q).length
          : q.subject === 'english'));
    if (!q) throw Error(`Missing built-in fixture for ${type}`);
    const grade = q.grades[0];
    state.session = [q];
    state.index = 0;
    state.score = 0;
    state.answers = [];
    state.grade = grade;
    state.subject = q.subject;
    state.sessionContext = {
      mode: options.mode || 'quiz',
      recall: Boolean(options.recall),
      ...(options.mode === 'mockExam' ? {
        examId: 'synthetic-mock',
        examName: '練習用の模試',
        minutes: 15,
        points: {[q.id]: 100},
        deadline: Date.now() + 15 * 60000
      } : {})
    };
    resetRecallSessionState();
    showView('playView');
    renderQuestion();
    return q;
  }, {type, options});
}

async function waitForCount(page, count) {
  await page.waitForFunction(async count => await AnswerHistory.count() === count, count);
}

function readAttempts(page) {
  return page.evaluate(() => AnswerHistory.all());
}

async function downloadFile(page, selector) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator(selector).click()]);
  assert.equal(await download.failure(), null);
  const file = await download.path();
  return {filename: download.suggestedFilename(), contents: fs.readFileSync(file, 'utf8')};
}

function assertAttempt(attempt, question) {
  assert.equal(attempt.questionId, question.id);
  assert.equal(attempt.type, question.type);
  assert.equal(attempt.subject, question.subject);
  assert.equal(attempt.unit, question.unit);
  assert.deepEqual(attempt.grades, question.grades);
  assert.equal(Number(attempt.difficulty), Number(question.difficulty) || 1);
  assert.equal(typeof attempt.id, 'string');
  assert.equal(typeof attempt.presentationId, 'string');
  assert.equal(typeof attempt.questionVersion, 'string');
  assert(Number.isFinite(Date.parse(attempt.at)));
  assert(Number.isFinite(attempt.elapsedMs) && attempt.elapsedMs >= 0);
  assert(Number.isInteger(attempt.hints) && attempt.hints >= 0);
  assert.equal(typeof attempt.answer.kind, 'string');
  assert(attempt.answer.values.every(value => typeof value === 'string'));
  assert(attempt.answer.indices.every(Number.isInteger));
  assert(attempt.correct === null || typeof attempt.correct === 'boolean');
  for (const key of ['choicesShown', 'dontKnow', 'selfJudged']) assert.equal(typeof attempt[key], 'boolean');
}

async function assertBackupRoundTrip(browser, backup, expected) {
  for (const [mode, status] of [['merge', '追加しました'], ['replace', '置き換えました']]) {
    const context = await browser.newContext({serviceWorkers: 'block'});
    try {
      const page = await context.newPage();
      page.on('dialog', dialog => dialog.accept());
      await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
      await page.goto(base);
      await page.waitForFunction(() => state.builtInQuestions.length > 0);
      await begin(page, 'choice');
      await page.locator('#dontKnow').click();
      await waitForCount(page, 1);
      const [own] = await readAttempts(page);
      await page.locator('[data-nav=homeView]').click();
      await page.locator('#homeView [data-action=backup]').click();
      await page.locator('#backupFile').setInputFiles({
        name: backup.filename,
        mimeType: 'application/json',
        buffer: Buffer.from(backup.contents),
      });
      await page.locator('#backupPreview:not([hidden])').waitFor();
      await page.locator(`#${mode}Backup`).click();
      await page.waitForFunction(status => document.getElementById('importBackupStatus').textContent.includes(status), status);
      await waitForCount(page, expected.length + 1);
      const actual = new Map((await readAttempts(page)).map(attempt => [attempt.id, attempt]));
      assert.deepEqual(actual.get(own.id), own, `${mode} preserved the current log`);
      for (const attempt of expected) assert.deepEqual(actual.get(attempt.id), attempt, mode);
    } finally {
      await context.close();
    }
  }
}

async function assertLongHistoryAndQuota(page, template, initialCount) {
  const olderRows = 720;
  const inserted = await page.evaluate(({template, olderRows}) => {
    const rows = Array.from({length: olderRows}, (_, index) => ({
      ...template,
      id: `synthetic-older-${index}`,
      presentationId: `synthetic-presentation-${index}`,
      at: new Date(Date.UTC(2000, 0, 1, 0, 0, index)).toISOString(),
      attemptKind: 'retry',
    }));
    return AnswerHistory.merge(rows);
  }, {template, olderRows});
  assert.equal(inserted, olderRows);
  const total = initialCount + olderRows;
  await waitForCount(page, total);
  const records = await readAttempts(page);
  assert.equal(records[0].id, 'synthetic-older-0', 'records outside the analysis window are retained');

  await page.locator('[data-nav=homeView]').click();
  await page.locator('#homeView [data-action=stats]').click();
  await page.waitForFunction(total =>
    document.getElementById('answerAnalysis').textContent.includes(`保存済み　${total}件。分析は直近600件`), total);
  const exported = await downloadFile(page, '#exportAnswerJson');
  assert.deepEqual(JSON.parse(exported.contents).attempts, records, 'download includes all stored records');

  await page.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (names, mode, ...other) {
      if (this.name === 'junior-study-answer-history' && mode === 'readwrite') {
        throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
      }
      return transaction.call(this, names, mode, ...other);
    };
    window.restoreHistoryTransaction = () => {IDBDatabase.prototype.transaction = transaction;};
  });
  try {
    await begin(page, 'choice');
    await page.locator('#dontKnow').click();
    await page.locator('#appNotice:not([hidden])').waitFor();
    assert.match(await page.locator('#appNotice').textContent(), /詳細解答を端末に保存できませんでした/);
    await page.locator('#nextQuestion').click();
    await page.locator('#resultView.active').waitFor();
    assert.deepEqual(await readAttempts(page), records, 'a failed write does not erase earlier records');
    assert(await page.evaluate(() => studyHistory().length > 0), 'legacy summary remains usable');
  } finally {
    await page.evaluate(() => window.restoreHistoryTransaction());
  }
  await begin(page, 'choice');
  await page.locator('#dontKnow').click();
  await waitForCount(page, total + 1);
}

async function run(browser, width) {
  const context = await browser.newContext({viewport: {width, height: 780}, serviceWorkers: 'block'});
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => requests.push({url: request.url(), body: request.postData() || ''}));
  await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
  await page.route('**/api/explain', route => route.fulfill({json: {explanation: '練習用の説明'}}));
  try {
    await page.goto(base);
    await page.waitForFunction(() => state.builtInQuestions.length > 0);
    await waitForCount(page, 0);
    let count = 0;
    for (const type of ['choice', 'multi', 'reorder', 'fill', 'word', 'text']) {
      const q = await begin(page, type);
      if (type === 'choice') {
        await page.locator(`[data-original-index="${(q.answer + 1) % q.choices.length}"]`).click();
      } else if (type === 'multi') {
        const incorrect = q.choices.find((_, index) => !q.answers.includes(index));
        assert(incorrect, 'fixture has an incorrect option');
        await page.locator('#answerArea').getByRole('checkbox', {name: incorrect, exact: true}).check();
        await page.getByRole('button', {name: '答える', exact: true}).click();
      } else if (type === 'reorder') {
        await page.locator('#answerArea .reorder-pool button').first().click();
        await page.getByRole('button', {name: '答える', exact: true}).click();
      } else if (type === 'fill' || type === 'word') {
        await page.locator('#answerArea input').first().fill(typedWrong);
        await page.getByRole('button', {name: '答える', exact: true}).click();
      } else {
        await page.locator('#answerArea textarea').fill(textWrong);
        await page.getByRole('button', {name: '模範解答を確認', exact: true}).click();
        await waitForCount(page, ++count);
        const draft = (await readAttempts(page)).find(attempt => attempt.questionId === q.id);
        assertAttempt(draft, q);
        assert.equal(draft.phase, 'intermediate');
        assert.equal(draft.correct, null);
        assert.deepEqual(draft.answer.values, [textWrong]);
        await page.locator('#selfNg').click();
      }
      await waitForCount(page, ++count);
      const matching = (await readAttempts(page)).filter(attempt => attempt.questionId === q.id && attempt.phase === 'final');
      assert.equal(matching.length, 1, type);
      const [attempt] = matching;
      assertAttempt(attempt, q);
      assert.equal(attempt.phase, 'final');
      assert.equal(attempt.attemptKind, 'initial');
      assert.equal(attempt.mode, 'quiz');
      assert.equal(attempt.correct, false);
      assert.equal(attempt.dontKnow, false);
      if (type === 'choice') assert.deepEqual(attempt.answer.indices, [(q.answer + 1) % q.choices.length]);
      if (type === 'multi') assert.equal(attempt.answer.indices.length, 1);
      if (type === 'reorder') assert.equal(attempt.answer.indices.length, 1);
      if (type === 'word' || type === 'fill') assert.equal(attempt.answer.values[0], typedWrong);
      if (type === 'word') {
        const [request] = await Promise.all([
          page.waitForRequest(request => request.url() === new URL('api/explain', base).href),
          page.getByRole('button', {name: /AIで詳しく解説/}).click(),
        ]);
        const payload = request.postDataJSON();
        assert.deepEqual(Object.keys(payload).sort(), ['answer', 'choices', 'grade', 'question', 'subject']);
        assert.equal(payload.question, q.question);
        assert.notEqual(payload.answer, typedWrong);
      }
      if (type === 'text') {
        assert.deepEqual(attempt.answer.values, [textWrong]);
        assert.equal(attempt.selfJudged, true);
      }
      assert.equal(await page.locator('#playView.active').count(), 1, 'persist before finishing the session');
      if (type === 'choice') {
        page.once('dialog', dialog => dialog.accept());
        await page.click('#quitQuiz');
        await page.reload();
        await waitForCount(page, count);
      }
    }

    const recall = await begin(page, 'fill', {id: 'v032_so_ms_fill_02', recall: true});
    const answer = recall.blanks[0][0];
    const input = page.locator('#answerArea input').first();
    await input.fill('まだ思い出せない');
    await page.getByRole('button', {name: '答える', exact: true}).click();
    await page.locator('.recall-hint').waitFor();
    await waitForCount(page, ++count);
    await input.fill(answer);
    await page.getByRole('button', {name: '答える', exact: true}).click();
    await waitForCount(page, ++count);
    await page.locator('#nextQuestion').click();
    assert.match(await page.locator('#quizProgress').textContent(), /再挑戦/);
    await input.fill(answer);
    await page.getByRole('button', {name: '答える', exact: true}).click();
    await waitForCount(page, ++count);

    const recallRows = (await readAttempts(page)).filter(attempt => attempt.questionId === recall.id);
    assert.equal(recallRows.length, 3);
    for (const attempt of recallRows) assertAttempt(attempt, recall);
    const intermediate = recallRows.find(attempt => attempt.phase === 'intermediate');
    const first = recallRows.find(attempt => attempt.phase === 'final' && attempt.presentationId === intermediate.presentationId);
    const retry = recallRows.find(attempt => attempt.presentationId !== intermediate.presentationId);
    assert.equal(intermediate.attemptKind, 'initial');
    assert.equal(retry.attemptKind, 'retry');
    assert.equal(intermediate.correct, false);
    assert.deepEqual(intermediate.answer.values, ['まだ思い出せない']);
    assert.equal(first.correct, true);
    assert.equal(first.hints, 1);
    assert.equal(first.presentationId, intermediate.presentationId);
    assert.equal(retry.correct, true);
    assert.equal(retry.hints, 0);
    assert.notEqual(retry.presentationId, first.presentationId);

    const prompted = await begin(page, 'choice', {recall: true});
    await page.getByRole('button', {name: '選択肢を見る', exact: true}).click();
    await page.locator(`.recall-choices [data-original-index="${prompted.answer}"]`).click();
    await waitForCount(page, ++count);
    const choiceAfterHint = (await readAttempts(page)).find(attempt => attempt.questionId === prompted.id);
    assertAttempt(choiceAfterHint, prompted);
    assert.equal(choiceAfterHint.choicesShown, true);
    assert.equal(choiceAfterHint.correct, true);
    assert.deepEqual(choiceAfterHint.answer.indices, [prompted.answer]);

    await begin(page, 'choice');
    await page.locator('#dontKnow').click();
    await waitForCount(page, ++count);
    const unknown = (await readAttempts(page)).find(attempt => attempt.dontKnow);
    assert.equal(unknown.correct, false);
    assert.deepEqual(unknown.answer.values, []);
    const mock = await begin(page, 'word', {mode: 'mockExam'});
    await page.locator('#answerArea input').fill('模試の練習用解答');
    await page.getByRole('button', {name: '解答して次へ', exact: true}).click();
    await page.locator('#resultView.active').waitFor();
    await waitForCount(page, ++count);

    const before = await readAttempts(page);
    assert.equal(before.length, count);
    const mockAttempt = before.find(attempt => attempt.mode === 'mockExam');
    assertAttempt(mockAttempt, mock);
    assert.deepEqual(mockAttempt.answer.values, ['模試の練習用解答']);
    await page.reload();
    await waitForCount(page, count);
    assert.deepEqual(await readAttempts(page), before, 'IndexedDB reload preserves the attempts');
    const recent = await page.evaluate(() => AnswerHistory.recent(3));
    assert.equal(recent.length, 3);
    await page.locator('#homeView [data-action=stats]').click();
    const stats = page.locator('#statsView.active');
    await stats.waitFor();
    await page.waitForFunction(count => document.getElementById('answerAnalysis').textContent.includes(`${count}件`), count);
    await stats.locator('#answerAnalysisSubject').selectOption('social');
    await page.waitForFunction(() => document.getElementById('answerAnalysis').textContent.includes('社会'));
    const analysis = await stats.locator('#answerAnalysis').textContent();
    assert.match(analysis, /社会.*初回 1\/2問/);
    assert.match(analysis, /再挑戦 1回/);
    assert.match(analysis, /別の出題で自力正解に回復 1回/);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'no horizontal overflow');
    await stats.locator('#exportAnswerCsv').scrollIntoViewIfNeeded();
    await page.screenshot({path: path.join(screenshotDir, `answer-history-stats-${width}.png`)});
    await stats.locator('#answerAnalysis p').nth(1).evaluate(element => element.scrollIntoView({block: 'center'}));
    await page.screenshot({path: path.join(screenshotDir, `answer-history-analysis-${width}.png`)});

    const json = await downloadFile(page, '#exportAnswerJson');
    assert.match(json.filename, /\.json$/);
    const exported = JSON.parse(json.contents);
    assert.equal(exported.schemaVersion, 1);
    assert.deepEqual(exported.attempts, before);
    assert(json.contents.includes(JSON.stringify(typedWrong).slice(1, -1)));
    assert(json.contents.includes(JSON.stringify(textWrong).slice(1, -1)));
    const csv = await downloadFile(page, '#exportAnswerCsv');
    assert.match(csv.filename, /\.csv$/);
    for (const value of [typedWrong, textWrong]) {
      assert(csv.contents.includes(JSON.stringify([value]).replace(/"/g, '""')), 'CSV preserves the serialized answer');
    }
    assert(!/(?:^|,)"?=1\+1/m.test(csv.contents), 'spreadsheet formula prefix is escaped');
    await page.locator('[data-nav=homeView]').click();
    await page.locator('#homeView [data-action=backup]').click();
    const backup = await downloadFile(page, '#exportBackup');
    assert.deepEqual(JSON.parse(backup.contents).answerAttempts, before);
    if (width === 375) {
      await assertBackupRoundTrip(browser, backup, before);
      await assertLongHistoryAndQuota(page, before[0], count);
      console.log('PASS backup merge and replacement, 720 older records, and quota-failure recovery');
    }
    assert(!requests.some(request =>
      request.body.includes('練習用') || request.url.includes(encodeURIComponent('練習用'))),
    'the recorded answer should never reach a request');
    assert.deepEqual(errors, []);
    console.log(`PASS answer history, reload, CSV/JSON downloads and mobile layout at ${width}px`);
  } finally {
    await context.close();
  }
}

async function main() {
  const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const server = spawn(python, ['-m', 'http.server', String(port), '--bind', '127.0.0.1'], {
    cwd: path.resolve(__dirname, '..'),
    stdio: 'ignore',
  });
  let browser;
  try {
    await waitForServer();
    const channel = process.env.E2E_BROWSER_CHANNEL;
    browser = await chromium.launch(channel ? {channel} : {});
    fs.mkdirSync(screenshotDir, {recursive: true});
    for (const width of [320, 375]) await run(browser, width);
  } finally {
    await browser?.close();
    server.kill();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
