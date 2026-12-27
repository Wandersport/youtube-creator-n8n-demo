import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_ROOT = path.join(REPO_ROOT, 'web');
const QA_OUT_DIR = path.resolve(process.env.CREATOR_QA_OUT || path.join(__dirname, 'results'));
const WORKFLOW_CANONICAL = path.join(REPO_ROOT, 'workflows', 'youtube-creator-discovery.workflow.json');

const { chromium } = require('playwright-core');
const axeSource = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

const CHROME_PATH = process.env.CHROME_PATH;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const cleanPath = (req.url || '/').split('?')[0];
      const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
      const fullPath = path.resolve(WEB_ROOT, rel);
      if (!fullPath.startsWith(WEB_ROOT + path.sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      fs.readFile(fullPath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(fullPath);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        res.end(data);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function runAxe(page, label) {
  await page.addScriptTag({ content: axeSource });
  const results = await page.evaluate(async () => {
    return globalThis.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] }
    });
  });
  return {
    label,
    violationCount: results.violations.length,
    violations: results.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.map((n) => n.target.join(' '))
    }))
  };
}

async function checkOverflow(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    overflows: document.documentElement.scrollWidth > window.innerWidth
  }));
}

async function main() {
  fs.mkdirSync(QA_OUT_DIR, { recursive: true });
  const report = {
    checkedAt: new Date().toISOString(),
    consoleErrors: [],
    pageErrors: [],
    externalRequests: [],
    failedRequests: [],
    axe: [],
    overflows: [],
    interactions: {},
    workflowDownload: {}
  };

  let server;
  let browser;
  try {
    const started = await startStaticServer();
    server = started.server;
    const loopbackUrl = started.baseUrl;
    const offlineFileUrl = pathToFileURL(path.join(WEB_ROOT, 'index.html')).href;

    browser = await chromium.launch({
      ...(CHROME_PATH ? { executablePath: CHROME_PATH } : { channel: 'chrome' }),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu']
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        report.consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      report.pageErrors.push(String(err));
    });
    page.on('request', (req) => {
      const url = req.url();
      if (/^https?:\/\//i.test(url) && !url.startsWith('http://127.0.0.1:')) {
        report.externalRequests.push(url);
      }
    });
    page.on('requestfailed', (req) => {
      report.failedRequests.push({ url: req.url(), failure: req.failure() && req.failure().errorText });
    });

    // 1. Offline file:// verification (check console errors before axe-core, since axe XHRs file:// CSS)
    await page.goto(offlineFileUrl, { waitUntil: 'load' });
    await page.waitForSelector('#kpi-raw');
    report.interactions.offlineFile = {
      raw: await page.textContent('#kpi-raw'),
      unique: await page.textContent('#kpi-unique'),
      included: await page.textContent('#kpi-included'),
      excluded: await page.textContent('#kpi-excluded'),
      existing: await page.textContent('#kpi-existing'),
      workflowPreviewLoaded: ((await page.textContent('#workflow-json-preview')) || '').includes('Schedule Trigger (Disabled)'),
      consoleErrorsBeforeAxe: report.consoleErrors.length,
      failedRequestsBeforeAxe: report.failedRequests.length
    };
    report.overflows.push({ view: 'file-desktop-1440', ...(await checkOverflow(page)) });

    // 2. Loopback HTTP desktop 1440x900
    await page.goto(loopbackUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('#kpi-raw');
    const quotaSearchDefault = (await page.textContent('#kpi-quota-search')).trim();
    const quotaUnitsDefault = (await page.textContent('#kpi-quota-units')).trim();
    const quotaNoteDefault = (await page.textContent('#kpi-quota-note')).trim();
    if (quotaSearchDefault !== '3 search calls' || quotaUnitsDefault !== '24 other units' || !quotaNoteDefault.includes('not summed')) {
      throw new Error(`Unexpected default quota bucket readout: ${quotaSearchDefault} | ${quotaUnitsDefault} | ${quotaNoteDefault}`);
    }
    if ((await page.textContent('body')).includes('327')) {
      throw new Error('Obsolete 327 quota text detected on page');
    }
    await page.screenshot({ path: path.join(QA_OUT_DIR, 'creator-desktop-1440-workbench.png'), fullPage: true });
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-workbench'));
    report.overflows.push({ view: 'loopback-desktop-1440-workbench', ...(await checkOverflow(page)) });

    // Country dropdown interaction (channels.snippet.country only; missing/unknown excluded even under review)
    await page.selectOption('#filter-country', 'US');
    await page.waitForTimeout(120);
    const usIncluded = await page.textContent('#kpi-included');
    const usExcluded = await page.textContent('#kpi-excluded');
    const usUnits = (await page.textContent('#kpi-quota-units')).trim();
    await page.selectOption('#filter-missing', 'review');
    await page.waitForTimeout(120);
    const usExcludedReview = await page.textContent('#kpi-excluded');
    const usReviewNote = await page.textContent('#kpi-review-note');
    await page.screenshot({ path: path.join(QA_OUT_DIR, 'creator-desktop-1440-country-us.png'), fullPage: true });
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-country-us-review'));
    if (usIncluded !== '4' || usExcluded !== '18' || usExcludedReview !== '17' || usUnits !== '10 other units' || usReviewNote !== '1 flagged for review') {
      throw new Error(`Unexpected US filter+review counts: incl=${usIncluded}, excl=${usExcluded}, exclReview=${usExcludedReview}, units=${usUnits}, review=${usReviewNote}`);
    }

    // Inspect missing-country channel while country=US to verify explicit exclusion reason
    const missingCountryBtn = page.getByRole('button', { name: /Inspect Tokenboard Patterns/i });
    await missingCountryBtn.click();
    await page.waitForSelector('#inspector-dialog[open]');
    const missingInspectorText = await page.textContent('#inspector-body');
    if (!missingInspectorText.includes('Missing (UNSPEC)') || !missingInspectorText.includes('channels.snippet.country')) {
      throw new Error('Missing-country inspector did not explain channels.snippet.country exclusion');
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);

    // Zero-match country check
    await page.selectOption('#filter-country', 'JP');
    await page.waitForTimeout(120);
    const jpIncluded = await page.textContent('#kpi-included');
    const jpUnits = (await page.textContent('#kpi-quota-units')).trim();
    if (jpIncluded !== '0' || jpUnits !== '1 other unit') {
      throw new Error(`Unexpected JP zero-match readout: incl=${jpIncluded}, units=${jpUnits}`);
    }

    await page.click('[data-preset="reset"]');
    await page.waitForTimeout(120);

    // Filter interactions + missing stats toggle + dedupe toggle
    await page.fill('#filter-query', 'sheets');
    await page.waitForTimeout(150);
    const afterQuery = await page.textContent('#kpi-included');
    await page.click('[data-preset="reset"]');
    await page.waitForTimeout(120);
    await page.selectOption('#filter-missing', 'review');
    await page.waitForTimeout(120);
    const reviewNote = await page.textContent('#kpi-review-note');
    await page.selectOption('#filter-missing', 'exclude');
    await page.uncheck('#filter-dedupe');
    await page.waitForTimeout(120);
    const dupesOffText = await page.textContent('#kpi-dupes-note');
    await page.check('#filter-dedupe');
    await page.waitForTimeout(120);

    // Search Dupes segment check
    await page.click('[data-segment="duplicates"]');
    await page.waitForTimeout(80);
    const dupesRows = await page.locator('#duplicates-tbody tr').count();
    await page.click('[data-segment="all"]');
    await page.waitForTimeout(80);

    report.interactions.quotaBuckets = {
      defaultSearch: quotaSearchDefault,
      defaultUnits: quotaUnitsDefault,
      defaultNote: quotaNoteDefault,
      usUnits,
      jpUnits
    };
    report.interactions.countryFilter = {
      usIncluded,
      usExcluded,
      usExcludedWithReviewPolicy: usExcludedReview,
      usReviewNote,
      missingCountryExplained: true,
      jpIncluded
    };
    report.interactions.filters = {
      includedAfterSheetsQuery: afterQuery,
      reviewNoteWhenReviewPolicy: reviewNote,
      dupesOffNote: dupesOffText,
      searchDuplicateTableRows: dupesRows
    };

    // Inspector modal + keyboard Escape + axe + screenshot
    const formulaInspectBtn = page.getByRole('button', { name: /Inspect =HYPERLINK/i });
    await formulaInspectBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#inspector-dialog[open]');
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-inspector'));
    await page.screenshot({ path: path.join(QA_OUT_DIR, 'creator-desktop-1440-inspector.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    const inspectorClosed = !(await page.locator('#inspector-dialog').evaluate((d) => d.open));
    report.interactions.inspectorEscapeClosed = inspectorClosed;

    // Keyboard tab navigation (ArrowRight to Sheet Preview & Replay)
    await page.locator('#tab-discover').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForSelector('#panel-sheets:not([hidden])');

    // Simulate append and duplicate replay
    async function downloadCsv() {
      const [csv] = await Promise.all([page.waitForEvent('download'), page.click('#btn-download-csv')]);
      return fs.readFileSync(await csv.path(), 'utf8').trimEnd().split(/\r?\n/);
    }
    const preview = await downloadCsv();
    if (preview.length !== 14 || !preview.some(line => line.includes("'=HYPERLINK"))) throw new Error('Invalid append preview');
    await page.click('#btn-simulate-append');
    await page.waitForTimeout(120);
    const appendOutcome = await page.textContent('#sim-last-outcome');
    await page.click('#btn-replay-batch');
    await page.waitForTimeout(120);
    const replayOutcome = await page.textContent('#sim-last-outcome');
    const replayCsv = await downloadCsv();
    if (replayCsv.length !== 1 || replayCsv[0] !== preview[0] || !appendOutcome.includes('13 appended') || !replayOutcome.includes('0 appended')) {
      throw new Error('Replay did not preserve an empty append preview');
    }
    report.interactions.sheetsReplay = {
      appendOutcome,
      replayOutcome,
      totalRowsAfterReplay: await page.textContent('#sim-sheet-total'),
      historyRows: await page.locator('#run-history-tbody tr').count()
    };
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-sheets'));
    report.overflows.push({ view: 'loopback-desktop-1440-sheets', ...(await checkOverflow(page)) });
    await page.screenshot({ path: path.join(QA_OUT_DIR, 'creator-desktop-1440-sheets.png'), fullPage: true });

    // ArrowRight to Workflow & Architecture
    await page.locator('#tab-sheets').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForSelector('#panel-workflow:not([hidden])');
    await page.click('#btn-simulate-error');
    await page.waitForTimeout(80);
    const errSimText = await page.textContent('#error-sim-output');
    report.interactions.errorSimulatorRedacted = !errSimText.includes('AIzaSyDummySyntheticKey') && errSimText.includes('quotaExceeded');

    // Download workflow JSON and verify SHA-256 parity with canonical file
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#panel-download-workflow')
    ]);
    const downloadPath = await download.path();
    const downloadedHash = sha256(fs.readFileSync(downloadPath));
    const canonicalHash = sha256(fs.readFileSync(WORKFLOW_CANONICAL));
    report.workflowDownload = {
      suggestedFilename: download.suggestedFilename(),
      downloadedHash,
      canonicalHash,
      matchesCanonical: downloadedHash === canonicalHash
    };
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-workflow'));
    report.overflows.push({ view: 'loopback-desktop-1440-workflow', ...(await checkOverflow(page)) });
    await page.screenshot({ path: path.join(QA_OUT_DIR, 'creator-desktop-1440-workflow.png'), fullPage: true });

    // 3. Mobile 390x844 verification
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mPage = await mobileCtx.newPage();
    mPage.on('console', (msg) => {
      if (msg.type() === 'error') report.consoleErrors.push('mobile: ' + msg.text());
    });
    mPage.on('pageerror', (err) => report.pageErrors.push('mobile: ' + String(err)));
    mPage.on('request', (req) => {
      const url = req.url();
      if (/^https?:\/\//i.test(url) && !url.startsWith('http://127.0.0.1:')) {
        report.externalRequests.push('mobile: ' + url);
      }
    });

    await mPage.goto(loopbackUrl, { waitUntil: 'networkidle' });
    await mPage.waitForSelector('#kpi-raw');
    report.overflows.push({ view: 'mobile-390-workbench', ...(await checkOverflow(mPage)) });
    report.axe.push(await runAxe(mPage, 'mobile-390-workbench'));
    await mPage.screenshot({ path: path.join(QA_OUT_DIR, 'creator-mobile-390-workbench.png'), fullPage: true });

    // Verify country dropdown interaction works cleanly on mobile with zero overflow
    await mPage.selectOption('#filter-country', 'US');
    await mPage.waitForTimeout(120);
    const mobileUsIncl = await mPage.textContent('#kpi-included');
    const mobileUsUnits = (await mPage.textContent('#kpi-quota-units')).trim();
    if (mobileUsIncl !== '4' || mobileUsUnits !== '10 other units') {
      throw new Error(`Unexpected mobile US filter state: incl=${mobileUsIncl}, units=${mobileUsUnits}`);
    }
    report.interactions.mobileCountryFilter = { usIncluded: mobileUsIncl, usUnits: mobileUsUnits };
    report.overflows.push({ view: 'mobile-390-country-us', ...(await checkOverflow(mPage)) });
    await mPage.selectOption('#filter-country', 'All');
    await mPage.waitForTimeout(80);

    await mPage.click('#tab-sheets');
    await mPage.waitForSelector('#panel-sheets:not([hidden])');
    report.overflows.push({ view: 'mobile-390-sheets', ...(await checkOverflow(mPage)) });
    report.axe.push(await runAxe(mPage, 'mobile-390-sheets'));
    await mPage.screenshot({ path: path.join(QA_OUT_DIR, 'creator-mobile-390-sheets.png'), fullPage: true });

    await mPage.click('#tab-workflow');
    await mPage.waitForSelector('#panel-workflow:not([hidden])');
    report.overflows.push({ view: 'mobile-390-workflow', ...(await checkOverflow(mPage)) });
    report.axe.push(await runAxe(mPage, 'mobile-390-workflow'));
    await mPage.screenshot({ path: path.join(QA_OUT_DIR, 'creator-mobile-390-workflow.png'), fullPage: true });

    await mobileCtx.close();
    await context.close();
  } finally {
    if (browser) await browser.close();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const reportPath = path.join(QA_OUT_DIR, 'creator-qa-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  const totalViolations = report.axe.reduce((acc, item) => acc + item.violationCount, 0);
  const anyOverflow = report.overflows.some((o) => o.overflows);
  console.log(JSON.stringify({
    reportPath,
    consoleErrors: report.consoleErrors.length,
    pageErrors: report.pageErrors.length,
    externalRequests: report.externalRequests.length,
    failedRequests: report.failedRequests.length,
    totalAxeViolations: totalViolations,
    anyOverflow,
    workflowDownloadMatches: report.workflowDownload.matchesCanonical,
    interactions: report.interactions
  }, null, 2));

  if (
    report.consoleErrors.length > 0 ||
    report.pageErrors.length > 0 ||
    report.externalRequests.length > 0 ||
    report.failedRequests.length > 0 ||
    totalViolations > 0 ||
    anyOverflow ||
    !report.workflowDownload.matchesCanonical ||
    !report.interactions.inspectorEscapeClosed ||
    !report.interactions.errorSimulatorRedacted
  ) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
