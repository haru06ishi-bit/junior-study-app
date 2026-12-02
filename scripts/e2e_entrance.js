const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const port = Number(process.env.E2E_PORT || 8768);
const base = `http://127.0.0.1:${port}/`;
const screenshotDir = process.env.E2E_SHOT_DIR || tmpdir();

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      if ((await fetch(base)).ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Local test server did not start');
}

async function assertNoOverflow(page, stage) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), stage);
}

async function run(browser, width) {
  const page = await browser.newPage({viewport: {width, height: 780}, serviceWorkers: 'block'});
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
  try {
    await page.goto(base);
    await page.waitForFunction(() => state.builtInQuestions.length > 0);
    if (width === 320) await page.evaluate(() => saveSchoolTextbookPreference({district: 'shizuoka'}));
    assert(await page.locator('#dailyStudyHero').isVisible(), 'regular study remains the default');
    await page.locator('#dailyStudyHero').click();
    assert.equal(await page.evaluate(() => state.sessionContext.mode), 'daily');
    await page.locator('[data-nav=homeView]').click();
    await page.getByRole('button', {name: '高校入試対策', exact: true}).click();
    assert.equal(await page.locator('[data-home-mode=entrance]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#entranceCard').evaluate(card => card.previousElementSibling.className), 'home-study-mode');
    assert.equal(await page.locator('#dailyStudyHero').isVisible(), false);
    assert.equal(await page.locator('#dailyPlanCard').isVisible(), false);
    await page.getByRole('button', {name: '入試3教科で今日の30分'}).click();
    await page.locator('#playView.active').waitFor();
    const initialSubjects = await page.evaluate(() => state.session.map(q => q.subject));
    for(const [subject,count] of [['japanese',8],['english',8],['math',4]]){
      assert.equal(initialSubjects.filter(x=>x===subject).length,count);
    }
    await page.reload();
    await page.waitForFunction(() => state.builtInQuestions.length > 0);
    assert.equal(await page.locator('[data-home-mode=entrance]').getAttribute('aria-pressed'), 'true');
    assert(await page.locator('[data-action=entranceDiagnostic]').isEnabled());
    await assertNoOverflow(page, `entrance home at ${width}px`);
    await page.screenshot({path: path.join(screenshotDir, `entrance-mode-${width}.png`)});

    await page.locator('#entranceHeading').locator('..').screenshot({
      path: path.join(screenshotDir, `entrance-home-${width}.png`),
    });
    await page.click('[data-action=entranceDiagnostic]');
    const questions = await page.evaluate(() => state.session);
    assert.equal(questions.length, 18);
    assert.equal(new Set(questions.map(q => q.id)).size, 18);
    for (const [index, subject] of ['japanese', 'english', 'math'].entries()) {
      for (let grade = 1; grade <= 3; grade++) {
        const offset = index * 6 + (grade - 1) * 2;
        assert(questions.slice(offset, offset + 2).every(q => q.subject === subject && q.grades.includes(grade)));
      }
    }
    assert(questions[5].passage && questions[11].passage);
    for (const [index, question] of questions.entries()) {
      if (index === 5) {
        await page.locator('#questionStimulus').scrollIntoViewIfNeeded();
        await page.screenshot({path: path.join(screenshotDir, `entrance-reading-${width}.png`)});
      }
      if (index === 0) {
        await page.click('#dontKnow');
      } else if (question.type === 'choice') {
        await page.click(`[data-original-index="${question.answer}"]`);
      } else {
        const values = question.type === 'word' ? [question.answers?.[0] || question.answerText]
          : question.blanks.map(answers => Array.isArray(answers) ? answers[0] : answers);
        for (const [i, value] of values.entries()) await page.locator('#answerArea input').nth(i).fill(value);
        await page.locator('#answerArea button', {hasText: '答える'}).click();
      }
      await assertNoOverflow(page, `question ${index + 1} at ${width}px`);
      assert.equal(await page.getByRole('button', {name: 'AIで詳しく解説'}).count(), 0);
      await page.click('#nextQuestion');
    }
    assert.equal(await page.locator('#resultScore').textContent(), '17 / 18');
    assert.match(await page.locator('#entranceResult').textContent(), /国語 5\/6.*英語 6\/6.*数学 6\/6/s);
    await assertNoOverflow(page, `result at ${width}px`);
    await page.screenshot({path: path.join(screenshotDir, `entrance-result-${width}.png`)});
    await page.waitForFunction(async()=>await AnswerHistory.count()===18);
    const grades = await page.evaluate(async()=>Object.fromEntries((await AnswerHistory.all()).map(row=>[row.questionId,row.grade])));
    for(const [index,question] of questions.entries())assert.equal(grades[question.id],Math.floor(index%6/2)+1,'diagnostic grade cohort');
    await page.click('#retryQuiz');
    await page.locator('#playView.active').waitFor();
    const practice = await page.evaluate(() => state.session.map(q => ({id: q.id, subject: q.subject})));
    assert.equal(practice[0].id, questions[0].id);
    for (const [subject, total] of [['japanese', 8], ['english', 8], ['math', 4]]) {
      assert.equal(practice.filter(q => q.subject === subject).length, total);
    }

    await page.reload();
    assert.equal(await page.evaluate(() => studyHistory().at(-1).mode), 'entranceDiagnostic');
    assert(Number.isInteger(await page.evaluate(() => studyHistory().at(-1).durationSeconds)));
    await page.evaluate(questionId => {
      const history = studyHistory();
      history.push({at: '2020-01-01T00:00:00.000Z', answerResults: [{questionId, correct: true}]});
      history.push({at: new Date().toISOString(), answerResults: {broken: true}});
      storeWrite('studyHistory', JSON.stringify(history));
    }, questions[0].id);
    await page.click('[data-action=entrancePractice]');
    await page.locator('#playView.active').waitFor();
    assert.equal(await page.locator('#quizProgress').textContent(), '1 / 20');
    assert.equal(await page.evaluate(() => state.session[0].id), questions[0].id);
    await page.evaluate(() => {
      const at = new Date().toISOString();
      const questionIds = state.builtInQuestions.filter(q => q.subject === 'math').slice(0,6).map(q => q.id);
      const history = studyHistory();
      history.push({at,questionIds,answerResults:questionIds.map(questionId=>({questionId,correct:false,answeredAt:at}))});
      storeWrite('studyHistory',JSON.stringify(history));
      goHome();
    });
    await page.click('[data-action=entrancePractice]');
    await page.locator('#playView.active').waitFor();
    const adaptive = await page.evaluate(() => state.session.reduce((totals,q)=>{
      totals[q.subject]=(totals[q.subject]||0)+1;
      return totals;
    },{}));
    assert.deepEqual(adaptive,{japanese:8,english:5,math:7});
    await page.locator('[data-nav=homeView]').click();
    await page.getByRole('button', {name: '通常学習', exact: true}).click();
    assert(await page.locator('#dailyStudyHero').isVisible());
    assert(await page.locator('#dailyPlanCard').isVisible());
    assert.equal(await page.locator('#entranceCard').evaluate(card=>card.nextElementSibling.id),'homeTools');
    await page.reload();
    assert(await page.locator('#dailyStudyHero').isVisible());


    assert.deepEqual(errors, []);
    console.log(`PASS entrance diagnosis, practice, persistence and layout at ${width}px`);
  } finally {
    await page.close();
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
