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

    // Optional verified-contact planning panel (defaults collapsed, empty, no fabricated values)
    const econInitiallyOpen = await page.locator('#econ-details').evaluate((d) => d.open);
    if (econInitiallyOpen) throw new Error('Economics details panel should start collapsed');
    await page.click('#econ-details summary');
    await page.waitForSelector('#econ-details[open]');

    const econInitState = {
      eligible: (await page.textContent('#econ-eligible-count')).trim(),
      verifiedVal: await page.inputValue('#econ-verified-input'),
      costVal: await page.inputValue('#econ-cost-input'),
      clearDisabled: await page.isDisabled('#btn-econ-clear'),
      pilotUnit: (await page.textContent('#econ-pilot-unit')).trim(),
      incrementalUnit: (await page.textContent('#econ-incremental-unit')).trim(),
      storageEmpty: await page.evaluate(() => localStorage.length === 0 && sessionStorage.length === 0 && document.cookie === '')
    };
    if (
      econInitState.eligible !== '13' ||
      econInitState.verifiedVal !== '' ||
      econInitState.costVal !== '' ||
      !econInitState.clearDisabled ||
      econInitState.pilotUnit !== 'Not calculated' ||
      econInitState.incrementalUnit !== 'Not entered' ||
      !econInitState.storageEmpty
    ) {
      throw new Error('Unexpected initial economics panel state: ' + JSON.stringify(econInitState));
    }
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-sheets-econ-empty'));
    report.overflows.push({ view: 'loopback-desktop-1440-sheets-econ-empty', ...(await checkOverflow(page)) });

    // Pilot only (blank third-party cost does not assume $0)
    await page.fill('#econ-verified-input', '5');
    const pilotOnlyUnit = (await page.textContent('#econ-pilot-unit')).trim();
    const pilotOnlyInc = (await page.textContent('#econ-incremental-unit')).trim();
    if (pilotOnlyUnit !== '$30.00' || pilotOnlyInc !== 'Not entered') {
      throw new Error(`Unexpected pilot-only economics readout: pilot=${pilotOnlyUnit}, inc=${pilotOnlyInc}`);
    }

    // Explicit $0 cost differs from blank
    await page.fill('#econ-cost-input', '0');
    const zeroCostInc = (await page.textContent('#econ-incremental-unit')).trim();
    if (zeroCostInc !== '$0.00') {
      throw new Error(`Expected explicit $0.00 incremental cost, got ${zeroCostInc}`);
    }

    // Rounded cents calculation + credit-once disclosure
    await page.fill('#econ-verified-input', '13');
    await page.fill('#econ-cost-input', '25.50');
    const econCalcPilot = (await page.textContent('#econ-pilot-unit')).trim();
    const econCalcInc = (await page.textContent('#econ-incremental-unit')).trim();
    const econCalcNote = (await page.textContent('#econ-combined-note')).trim();
    if (
      econCalcPilot !== '$11.54' ||
      econCalcInc !== '$1.96' ||
      !econCalcNote.includes('$175.50 / 13 = $13.50') ||
      !econCalcNote.includes('credited once toward $450.00') ||
      !econCalcNote.includes('$300.00 remaining') ||
      !econCalcNote.includes('not $450.00 extra')
    ) {
      throw new Error(`Unexpected rounded economics readout: pilot=${econCalcPilot}, inc=${econCalcInc}, note=${econCalcNote}`);
    }
    await page.screenshot({ path: path.join(QA_OUT_DIR, 'creator-desktop-1440-sheets-econ.png'), fullPage: true });
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-sheets-econ'));
    report.overflows.push({ view: 'loopback-desktop-1440-sheets-econ', ...(await checkOverflow(page)) });

    // Sub-cent and half-up cents boundary
    await page.fill('#econ-verified-input', '10');
    await page.fill('#econ-cost-input', '0.01');
    const subCentInc = (await page.textContent('#econ-incremental-unit')).trim();
    if (subCentInc !== '<$0.01') throw new Error(`Expected <$0.01, got ${subCentInc}`);

    await page.fill('#econ-verified-input', '2');
    await page.fill('#econ-cost-input', '10.05');
    const halfUpInc = (await page.textContent('#econ-incremental-unit')).trim();
    if (halfUpInc !== '$5.03') throw new Error(`Expected $5.03 half-up rounding, got ${halfUpInc}`);

    // Invalid inputs (verified: zero, negative, fractional, exceeds N, scientific, unreasonably large)
    for (const badV of ['0', '-2', '1.5', '14', '1e1', '999999999999']) {
      await page.fill('#econ-verified-input', badV);
      const invalidAttr = await page.getAttribute('#econ-verified-input', 'aria-invalid');
      const errHidden = await page.locator('#econ-verified-error').isHidden();
      const pilotTxt = (await page.textContent('#econ-pilot-unit')).trim();
      const incTxt = (await page.textContent('#econ-incremental-unit')).trim();
      if (invalidAttr !== 'true' || errHidden || pilotTxt !== 'Not calculated' || incTxt !== 'Not calculated') {
        throw new Error(`Invalid verified input not rejected cleanly: ${badV} -> invalid=${invalidAttr}, hidden=${errHidden}, pilot=${pilotTxt}, inc=${incTxt}`);
      }
    }

    // Invalid third-party cost inputs (negative, >2 decimals, comma, $, scientific, too large)
    await page.fill('#econ-verified-input', '4');
    for (const badC of ['-10', '12.345', '10,50', '$25', '1e4', '1000000.01']) {
      await page.fill('#econ-cost-input', badC);
      const invalidAttr = await page.getAttribute('#econ-cost-input', 'aria-invalid');
      const errHidden = await page.locator('#econ-cost-error').isHidden();
      const pilotTxt = (await page.textContent('#econ-pilot-unit')).trim();
      const incTxt = (await page.textContent('#econ-incremental-unit')).trim();
      if (invalidAttr !== 'true' || errHidden || pilotTxt !== '$37.50' || incTxt !== 'Not calculated') {
        throw new Error(`Invalid cost input not rejected cleanly: ${badC} -> invalid=${invalidAttr}, hidden=${errHidden}, pilot=${pilotTxt}, inc=${incTxt}`);
      }
    }
    // Check axe on invalid error state contrast
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-sheets-econ-errors'));

    // Clear button restores clean empty state
    await page.click('#btn-econ-clear');
    if (
      (await page.inputValue('#econ-verified-input')) !== '' ||
      (await page.inputValue('#econ-cost-input')) !== '' ||
      !(await page.isDisabled('#btn-econ-clear'))
    ) {
      throw new Error('Clear assumptions button did not reset inputs cleanly');
    }

    // Stale assumptions cleared when Discover filter changes eligible batch
    await page.fill('#econ-verified-input', '4');
    await page.fill('#econ-cost-input', '20');
    await page.click('#tab-discover');
    await page.waitForSelector('#panel-discover:not([hidden])');
    await page.selectOption('#filter-country', 'US');
    await page.waitForTimeout(120);
    await page.click('#tab-sheets');
    await page.waitForSelector('#panel-sheets:not([hidden])');
    const filterClearedNote = (await page.textContent('#econ-status-note')).trim();
    if (
      (await page.inputValue('#econ-verified-input')) !== '' ||
      (await page.inputValue('#econ-cost-input')) !== '' ||
      (await page.textContent('#econ-eligible-count')).trim() !== '4' ||
      !filterClearedNote.includes('eligible batch changed')
    ) {
      throw new Error(`Filter change did not clear stale assumptions: note=${filterClearedNote}`);
    }

    // Verify replay also clears stale assumptions even when N stays > 0
    await page.click('#btn-simulate-append');
    await page.waitForTimeout(100);
    await page.click('#tab-discover');
    await page.selectOption('#filter-country', 'All');
    await page.waitForTimeout(120);
    await page.click('#tab-sheets');
    await page.waitForSelector('#panel-sheets:not([hidden])');
    if ((await page.textContent('#econ-eligible-count')).trim() !== '9') {
      throw new Error('Expected 9 remaining eligible channels after appending 4 US rows and resetting country to All');
    }
    await page.fill('#econ-verified-input', '3');
    await page.fill('#econ-cost-input', '15');
    await page.click('#btn-replay-batch');
    await page.waitForTimeout(100);
    const replaySameBatchNote = (await page.textContent('#econ-status-note')).trim();
    if (
      (await page.inputValue('#econ-verified-input')) !== '' ||
      (await page.inputValue('#econ-cost-input')) !== '' ||
      (await page.textContent('#econ-eligible-count')).trim() !== '9' ||
      !replaySameBatchNote.includes('replaying the batch')
    ) {
      throw new Error(`Replay with unchanged N did not clear stale assumptions: note=${replaySameBatchNote}`);
    }

    // Reset simulation back to default 3 pre-seeded rows before standard append/replay QA
    await page.click('#btn-reset-sheet');
    await page.waitForTimeout(100);
    if ((await page.textContent('#econ-eligible-count')).trim() !== '13' || !(await page.locator('#econ-status-note').isHidden())) {
      throw new Error('Reset simulation did not restore clean economics state');
    }

    // Populate assumptions right before standard append run to confirm append clears + disables inputs at N=0
    await page.fill('#econ-verified-input', '5');
    await page.fill('#econ-cost-input', '25');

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
    const appendClearedNote = (await page.textContent('#econ-status-note')).trim();
    const zeroEligibleDisabled = (await page.isDisabled('#econ-verified-input')) && (await page.isDisabled('#econ-cost-input'));
    const zeroEligibleNote = (await page.textContent('#econ-combined-note')).trim();
    if (
      !zeroEligibleDisabled ||
      (await page.inputValue('#econ-verified-input')) !== '' ||
      (await page.inputValue('#econ-cost-input')) !== '' ||
      (await page.textContent('#econ-eligible-count')).trim() !== '0' ||
      !appendClearedNote.includes('simulated append run') ||
      !zeroEligibleNote.includes('no denominator')
    ) {
      throw new Error(`Append did not invalidate and disable economics panel at N=0: disabled=${zeroEligibleDisabled}, note=${appendClearedNote}, combined=${zeroEligibleNote}`);
    }
    report.axe.push(await runAxe(page, 'loopback-desktop-1440-sheets-econ-empty-after-append'));
    await page.click('#btn-replay-batch');
    await page.waitForTimeout(120);
    const replayOutcome = await page.textContent('#sim-last-outcome');
    const replayCsv = await downloadCsv();
    if (replayCsv.length !== 1 || replayCsv[0] !== preview[0] || !appendOutcome.includes('13 appended') || !replayOutcome.includes('0 appended')) {
      throw new Error('Replay did not preserve an empty append preview');
    }
    report.interactions.economicsPanel = {
      initialCollapsed: !econInitiallyOpen,
      initialEmpty: true,
      pilotOnlyUnit,
      zeroCostInc,
      roundedPilot: econCalcPilot,
      roundedInc: econCalcInc,
      subCentInc,
      halfUpInc,
      invalidVerifiedChecked: 6,
      invalidCostChecked: 6,
      filterInvalidationCleared: true,
      replayUnchangedNCleared: true,
      appendZeroEligibleDisabled: zeroEligibleDisabled,
      storageEmpty: econInitState.storageEmpty
    };
    // Close details before standard full-page sheets screenshot, preserving previous baseline visual layout
    await page.click('#econ-details summary');
    await page.waitForTimeout(60);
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

    // Mobile 390x844 economics details panel (expanded, populated, zero overflow, zero axe violations)
    await mPage.click('#econ-details summary');
    await mPage.waitForSelector('#econ-details[open]');
    await mPage.fill('#econ-verified-input', '5');
    await mPage.fill('#econ-cost-input', '25.50');
    const mobileEconPilot = (await mPage.textContent('#econ-pilot-unit')).trim();
    const mobileEconInc = (await mPage.textContent('#econ-incremental-unit')).trim();
    if (mobileEconPilot !== '$30.00' || mobileEconInc !== '$5.10') {
      throw new Error(`Unexpected mobile economics readout: pilot=${mobileEconPilot}, inc=${mobileEconInc}`);
    }
    report.overflows.push({ view: 'mobile-390-sheets-econ', ...(await checkOverflow(mPage)) });
    report.axe.push(await runAxe(mPage, 'mobile-390-sheets-econ'));
    await mPage.screenshot({ path: path.join(QA_OUT_DIR, 'creator-mobile-390-sheets-econ.png'), fullPage: true });
    report.interactions.mobileEconomicsPanel = { pilot: mobileEconPilot, incremental: mobileEconInc };
    await mPage.click('#econ-details summary');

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
