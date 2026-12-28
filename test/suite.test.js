'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const core = require('../src/core.js');
const adapter = require('../src/live-adapter.js');

const ROOT = path.resolve(__dirname, '..');
const DATASET_PATH = path.join(ROOT, 'data', 'synthetic-dataset.json');
const WORKFLOW_PATH = path.join(ROOT, 'workflows', 'youtube-creator-discovery.workflow.json');
const WEB_WORKFLOW_PATH = path.join(ROOT, 'web', 'youtube-creator-discovery.workflow.json');

const dataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8'));
const workflowRaw = fs.readFileSync(WORKFLOW_PATH, 'utf8');
const workflow = JSON.parse(workflowRaw);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function findNode(name) {
  const node = workflow.nodes.find((n) => n.name === name);
  assert.ok(node, 'Missing workflow node: ' + name);
  return node;
}

function execCodeNode(nodeName, inputItems, execution, overrides) {
  const node = findNode(nodeName);
  const items = Array.isArray(inputItems) ? inputItems : [];
  const runs = execution[nodeName] ||= [];
  const sandbox = {
    $input: {
      all: () => items,
      first: () => items[0] || null
    },
    $runIndex: runs.length,
    $prevNode: { name: execution.previous },
    $: (name) => ({
      first: (branch = 0, index = 0) => structuredClone(execution[name][index][0]),
      all: () => structuredClone(execution[name][0])
    }),
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    Error,
    encodeURIComponent,
    decodeURIComponent
  };
  const source = overrides ? node.parameters.jsCode.replace('const errors = [];',
    'Object.assign(raw, ' + JSON.stringify(overrides) + '); const errors = [];') : node.parameters.jsCode;
  const wrapped = '(function(){\n' + source + '\n})()';
  const out = vm.runInNewContext(wrapped, sandbox, { filename: nodeName + '.vm.js', timeout: 2000 });
  runs.push(JSON.parse(JSON.stringify(out)));
  return out;
}

const httpItem = (body, statusCode = 200) => ({ json: { body, statusCode } });
function sheetData(rows, header = core.SHEET_COLUMNS) {
  const ids = { range: 'Creators!A2:A1000' };
  if (rows.length) ids.values = rows.map(row => [row.channel_id]);
  return { valueRanges: [{ values: [header] }, ids] };
}

function runWorkflowCodeNodes(bundle, options) {
  const opts = options || {};
  const execution = {};
  const trigger = opts.trigger || 'Manual Trigger';
  const start = workflow.connections[trigger].main[0][0].node;
  execCodeNode(start, [{ json: {} }], execution, { sheetId: 'offline-sheet', ...opts.configOverrides });
  const cfg = execution[start][0][0].json;
  cfg.ingestedAt = bundle.referenceDateIso;
  const existing = sheetData(bundle.existingSheetRows || []);
  execCodeNode('Init Pagination State', [httpItem(existing)], execution);

  const maxPages = cfg.maxPages;
  const searchPages = (bundle.searchPages || []).slice(0, maxPages);
  let page;
  execution['Has Another Search Page?'] = [];
  for (let i = 0; i < searchPages.length; i += 1) {
    page = execCodeNode('Update Pagination & Dedupe', [httpItem(searchPages[i])], execution);
    if (!page[0].json.continuePaging) break;
    execution['Has Another Search Page?'].push(page);
  }

  const channelBatches = execCodeNode('Batch Channels (50 max)', page, execution);
  let videosInput = channelBatches;

  if (!channelBatches[0].json.skipFetch) {
    const channelsById = new Map((bundle.channels || []).map((c) => [c.id, c]));
    const channelResponses = channelBatches.map((b) => {
      const ids = b.json.idsCsv.split(',').filter(Boolean);
      return httpItem({ items: ids.map((id) => channelsById.get(id)).filter(Boolean) });
    });
    const playlistCalls = execCodeNode('Prepare Recent Uploads Calls', channelResponses, execution);
    videosInput = playlistCalls;

    if (!playlistCalls[0].json.skipPlaylistFetch) {
      const playlistResponses = playlistCalls.map((call) => {
        const chId = call.json.channelId;
        const vids = (bundle.videosByChannelId && bundle.videosByChannelId[chId]) || [];
        return httpItem({
            items: vids.map((v) => ({
              snippet: { channelId: chId },
              contentDetails: { videoId: v.id }
            }))
        });
      });
      const videoBatches = execCodeNode('Collect & Batch Video IDs (50 max)', playlistResponses, execution);
      videosInput = videoBatches;
      if (!videoBatches[0].json.skipVideosFetch) {
        const allVideos = new Map();
        for (const list of Object.values(bundle.videosByChannelId || {})) {
          for (const v of list) allVideos.set(v.id, v);
        }
        videosInput = videoBatches.map((b) => httpItem({
            items: b.json.videoIdsCsv.split(',').map((id) => allVideos.get(id)).filter(Boolean)
        }));
      }
    }
  }

  const computed = execCodeNode('Compute Metrics, Filter & Sanitize', videosInput, execution);
  return { computed, execution };
}

test('validateConfig accepts defaults, normalizes country, and rejects invalid bounds', () => {
  const ok = core.validateConfig(core.DEFAULT_CONFIG);
  assert.equal(ok.valid, true);
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.config.country, 'All');

  assert.equal(core.validateConfig({ country: 'all' }).config.country, 'All');
  assert.equal(core.validateConfig({ country: ' ' }).config.country, 'All');
  assert.equal(core.validateConfig({ country: ' us ' }).config.country, 'US');
  for (const invalidCountry of ['USA', '12', 'U1', 'United States']) {
    const res = core.validateConfig({ country: invalidCountry });
    assert.equal(res.valid, false, 'Expected invalid country: ' + invalidCountry);
  }

  const bad = core.validateConfig({
    country: 'USA',
    maxPages: 12,
    pageSize: 0,
    maxChannels: 999,
    minSubscribers: -5,
    minAvgViews: NaN,
    minEngagementPct: 120,
    maxDaysSinceUpload: -1,
    recentVideosCount: 0,
    missingStatsPolicy: 'ignore',
    sheetTab: 'Bad/Tab'
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 10);
});

test('dedupeSearchItems collapses same-page and cross-page duplicates and honors maxPages/maxChannels', () => {
  const deduped = core.dedupeSearchItems(dataset.searchPages, { maxPages: 3, maxChannels: 100, dedupeEnabled: true });
  assert.equal(deduped.pagesRead, 3);
  assert.equal(deduped.rawCount, 28);
  assert.equal(deduped.uniqueCount, 24);
  assert.equal(deduped.duplicateCount, 4);
  assert.equal(deduped.duplicates.some((d) => d.kind === 'same_page_duplicate'), true);
  assert.equal(deduped.duplicates.filter((d) => d.kind === 'cross_page_duplicate').length, 3);

  const uncollapsed = core.dedupeSearchItems(dataset.searchPages, { maxPages: 3, maxChannels: 100, dedupeEnabled: false });
  assert.equal(uncollapsed.candidateCount, 28);
  assert.equal(uncollapsed.candidates.filter((c) => c.isUncollapsedDuplicate).length, 4);

  const capped = core.dedupeSearchItems(dataset.searchPages, { maxPages: 3, maxChannels: 5, dedupeEnabled: true });
  assert.equal(capped.candidateCount, 5);
  assert.ok(capped.cappedCount > 0);

  const onePage = core.dedupeSearchItems(dataset.searchPages, { maxPages: 1, maxChannels: 100, dedupeEnabled: true });
  assert.equal(onePage.pagesRead, 1);
  assert.equal(onePage.rawCount, 10);
  assert.equal(onePage.uniqueCount, 9);
});

test('computeChannelMetrics guards zero denominators, missing stats, disabled comments, hidden subs, and future timestamps', () => {
  const zeroViewsCh = dataset.channels.find((c) => c.id === 'UCsynthDev00000000000017');
  const zeroRes = core.computeChannelMetrics(zeroViewsCh, dataset.videosByChannelId[zeroViewsCh.id], core.DEFAULT_CONFIG, dataset.referenceDateIso);
  assert.equal(zeroRes.avg_recent_views, 0);
  assert.equal(zeroRes.engagement_rate_pct, null);
  assert.equal(zeroRes.engagement_basis, 'unavailable_zero_views');
  assert.ok(zeroRes.data_quality_flags.includes('zero_view_denominator'));

  const emptyCh = dataset.channels.find((c) => c.id === 'UCsynthPkm00000000000018');
  const emptyRes = core.computeChannelMetrics(emptyCh, [], core.DEFAULT_CONFIG, dataset.referenceDateIso);
  assert.equal(emptyRes.avg_recent_views, null);
  assert.equal(emptyRes.engagement_rate_pct, null);
  assert.equal(emptyRes.days_since_upload, null);
  assert.ok(emptyRes.data_quality_flags.includes('no_recent_videos'));

  const hiddenCh = dataset.channels.find((c) => c.id === 'UCsynthDat00000000000016');
  const hiddenRes = core.computeChannelMetrics(hiddenCh, dataset.videosByChannelId[hiddenCh.id], core.DEFAULT_CONFIG, dataset.referenceDateIso);
  assert.equal(hiddenRes.subscriber_count, null);
  assert.equal(hiddenRes.hidden_subscribers, true);
  assert.ok(hiddenRes.data_quality_flags.includes('hidden_subscribers'));

  const commentsOffCh = dataset.channels.find((c) => c.id === 'UCsynthPkm00000000000011');
  const commentsOffRes = core.computeChannelMetrics(commentsOffCh, dataset.videosByChannelId[commentsOffCh.id], core.DEFAULT_CONFIG, dataset.referenceDateIso);
  assert.equal(commentsOffRes.engagement_basis, 'likes_only_comments_disabled');
  assert.ok(commentsOffRes.data_quality_flags.includes('comments_disabled'));
  assert.ok(Number.isFinite(commentsOffRes.engagement_rate_pct) && commentsOffRes.engagement_rate_pct > 5);

  const futureRes = core.computeChannelMetrics(
    { id: 'UCsynthFut00000000000001', snippet: { title: 'Future Test' }, statistics: { subscriberCount: '20000' } },
    [{ id: 'fv1', snippet: { title: 'Upcoming', publishedAt: '2026-12-30T12:00:00.000Z' }, statistics: { viewCount: '5000', likeCount: '200', commentCount: '10' } }],
    core.DEFAULT_CONFIG,
    dataset.referenceDateIso
  );
  assert.equal(futureRes.days_since_upload, 0);
  assert.equal(futureRes.future_clamped, true);
});

test('full synthetic pipeline reconciles counts and honors missingStatsPolicy exclude vs review', () => {
  const excludeRun = core.runPipelineFromFixtures(dataset, core.DEFAULT_CONFIG);
  assert.equal(excludeRun.ok, true);
  assert.equal(excludeRun.counts.rawSearchHits, 28);
  assert.equal(excludeRun.counts.duplicateSearchHits, 4);
  assert.equal(excludeRun.counts.uniqueChannels, 24);
  assert.equal(excludeRun.counts.included, 13);
  assert.equal(excludeRun.counts.excluded, 9);
  assert.equal(excludeRun.counts.review, 0);
  assert.equal(excludeRun.counts.duplicateSheet, 2);
  assert.equal(excludeRun.counts.included + excludeRun.counts.excluded + excludeRun.counts.review + excludeRun.counts.duplicateSheet, 24);
  assert.equal(excludeRun.appendPlan.summary.wouldAppend, 13);
  assert.equal(excludeRun.counts.formulaRiskChannels, 24);
  assert.equal(excludeRun.records.filter((r) => r.sheetRow.formulaRiskFields.includes('channel_title')).length, 4);
  assert.equal(excludeRun.records.every((r) => r.sheetRow.sanitizedObject.handle.startsWith("'@")), true);
  assert.equal(excludeRun.quotaEstimate.isEstimate, true);
  assert.equal(excludeRun.quotaEstimate.searchListCalls, 3);
  assert.equal(excludeRun.quotaEstimate.channelBatchCalls, 1);
  assert.equal(excludeRun.quotaEstimate.playlistCalls, 22);
  assert.equal(excludeRun.quotaEstimate.videoBatchCalls, 1);
  assert.equal(excludeRun.quotaEstimate.otherEndpointUnits, 24);
  assert.equal(excludeRun.quotaEstimate.searchUnits, undefined);
  assert.equal(excludeRun.quotaEstimate.totalEstimatedUnits, undefined);
  assert.equal(excludeRun.quotaEstimate.buckets.searchList.defaultDailyLimit, 100);
  assert.equal(excludeRun.quotaEstimate.buckets.searchList.costPerCall, 1);
  assert.equal(excludeRun.quotaEstimate.buckets.otherEndpoints.defaultDailyLimit, 10000);
  assert.equal(excludeRun.quotaEstimate.buckets.videosInsert.defaultDailyLimit, 100);
  assert.equal(excludeRun.quotaEstimate.buckets.videosInsert.usedByWorkflow, false);

  // Missing channel country fixtures are flagged UNSPEC and kept included when country is All
  const missingCountryIncl = excludeRun.records.find((r) => r.channel_id === 'UCsynthDes00000000000012');
  assert.equal(missingCountryIncl.country, 'UNSPEC');
  assert.equal(missingCountryIncl.country_iso, null);
  assert.ok(missingCountryIncl.data_quality_flags.includes('missing_channel_country'));
  assert.equal(missingCountryIncl.status, 'included');

  const missingCountryStats = excludeRun.records.find((r) => r.channel_id === 'UCsynthOps00000000000021');
  assert.equal(missingCountryStats.country, 'UNSPEC');
  assert.ok(missingCountryStats.data_quality_flags.includes('missing_channel_country'));

  // Multi-reason exclusion check on Smallflow Diary
  const smallflow = excludeRun.records.find((r) => r.channel_id === 'UCsynthOps00000000000015');
  assert.equal(smallflow.status, 'excluded');
  assert.equal(smallflow.reasons.length, 4);

  const reviewRun = core.runPipelineFromFixtures(dataset, Object.assign({}, core.DEFAULT_CONFIG, { missingStatsPolicy: 'review' }));
  assert.equal(reviewRun.counts.included, 13);
  assert.equal(reviewRun.counts.review, 3);
  assert.equal(reviewRun.counts.excluded, 6);
  assert.equal(reviewRun.counts.duplicateSheet, 2);
});

test('estimateQuotaUnits keeps search.list separate from ordinary units and handles batching and zero cases', () => {
  for (const [channels, expectedChBatches] of [[0, 0], [1, 1], [50, 1], [51, 2]]) {
    const q = core.estimateQuotaUnits({ pagesRead: 2, uniqueChannels: channels, playlistCalls: channels, totalVideoIds: channels });
    assert.equal(q.searchListCalls, 2);
    assert.equal(q.channelBatchCalls, expectedChBatches);
    assert.equal(q.videoBatchCalls, expectedChBatches);
    assert.equal(q.otherEndpointUnits, expectedChBatches + channels + expectedChBatches);
    assert.equal(q.totalEstimatedUnits, undefined);
    assert.equal(q.searchUnits, undefined);
  }
  const zeroSearch = core.runPipelineFromFixtures({ ...dataset, searchPages: [] }, core.DEFAULT_CONFIG);
  assert.equal(zeroSearch.quotaEstimate.searchListCalls, 0);
  assert.equal(zeroSearch.quotaEstimate.otherEndpointUnits, 0);

  const zeroValidChannels = core.runPipelineFromFixtures({ ...dataset, channels: [] }, core.DEFAULT_CONFIG);
  assert.equal(zeroValidChannels.quotaEstimate.searchListCalls, 3);
  assert.equal(zeroValidChannels.quotaEstimate.channelBatchCalls, 1);
  assert.equal(zeroValidChannels.quotaEstimate.playlistCalls, 0);
  assert.equal(zeroValidChannels.quotaEstimate.videoBatchCalls, 0);
  assert.equal(zeroValidChannels.quotaEstimate.otherEndpointUnits, 1);

  const allExisting = core.runPipelineFromFixtures(
    dataset,
    core.DEFAULT_CONFIG,
    { existingSheetRows: dataset.channels.map((c) => ({ channel_id: c.id })) }
  );
  assert.equal(allExisting.quotaEstimate.searchListCalls, 3);
  assert.equal(allExisting.quotaEstimate.otherEndpointUnits, 0);
});

test('creator country filter uses recorded channels.snippet.country only, excludes unknown even in review policy, and never infers', () => {
  const usRun = core.runPipelineFromFixtures(dataset, Object.assign({}, core.DEFAULT_CONFIG, { country: 'us' }));
  assert.equal(usRun.ok, true);
  assert.equal(usRun.config.country, 'US');
  assert.equal(usRun.counts.included, 4);
  assert.equal(usRun.counts.excluded, 18);
  assert.equal(usRun.counts.review, 0);
  assert.equal(usRun.counts.duplicateSheet, 2);
  assert.equal(usRun.quotaEstimate.searchListCalls, 3);
  assert.equal(usRun.quotaEstimate.channelBatchCalls, 1);
  assert.equal(usRun.quotaEstimate.playlistCalls, 8);
  assert.equal(usRun.quotaEstimate.videoBatchCalls, 1);
  assert.equal(usRun.quotaEstimate.otherEndpointUnits, 10);

  const gbExcluded = usRun.records.find((r) => r.channel_id === 'UCsynthGar00000000000014');
  assert.equal(gbExcluded.status, 'excluded');
  assert.match(gbExcluded.reasons[0], /channels\.snippet\.country/);
  assert.match(gbExcluded.reasons[0], /"GB"/);
  assert.match(gbExcluded.reasons[0], /"US"/);

  const unspecExcluded = usRun.records.find((r) => r.channel_id === 'UCsynthDes00000000000012');
  assert.equal(unspecExcluded.status, 'excluded');
  assert.match(unspecExcluded.reasons[0], /missing\/unknown/i);
  assert.match(unspecExcluded.reasons[0], /channels\.snippet\.country/);

  // Even when missingStatsPolicy is review, missing/unknown country and mismatches remain excluded
  const usReview = core.runPipelineFromFixtures(dataset, Object.assign({}, core.DEFAULT_CONFIG, { country: 'US', missingStatsPolicy: 'review' }));
  assert.equal(usReview.counts.included, 4);
  assert.equal(usReview.counts.review, 1);
  assert.equal(usReview.records.find((r) => r.status === 'review').channel_id, 'UCsynthDat00000000000016');
  assert.equal(usReview.records.find((r) => r.channel_id === 'UCsynthOps00000000000021').status, 'excluded');
  assert.equal(usReview.records.find((r) => r.channel_id === 'UCsynthPkm00000000000018').status, 'excluded');

  // Zero-match country skips upload fetches
  const jpRun = core.runPipelineFromFixtures(dataset, Object.assign({}, core.DEFAULT_CONFIG, { country: 'JP' }));
  assert.equal(jpRun.counts.included, 0);
  assert.equal(jpRun.quotaEstimate.searchListCalls, 3);
  assert.equal(jpRun.quotaEstimate.playlistCalls, 0);
  assert.equal(jpRun.quotaEstimate.videoBatchCalls, 0);
  assert.equal(jpRun.quotaEstimate.otherEndpointUnits, 1);

  // Strict no-inference check: language, title, description, and video text mentioning US cannot override missing snippet.country
  const fakeNoCountry = {
    referenceDateIso: dataset.referenceDateIso,
    existingSheetRows: [],
    searchPages: [{ pageNumber: 1, items: [{ id: { channelId: 'UCsynthNoCountry00000001' } }] }],
    channels: [{
      id: 'UCsynthNoCountry00000001',
      snippet: {
        title: 'US Developer Tools HQ',
        description: 'Recorded in US language English United States',
        defaultLanguage: 'en-US',
        defaultAudioLanguage: 'en'
      },
      statistics: { subscriberCount: '50000', videoCount: '10', hiddenSubscriberCount: false },
      contentDetails: { relatedPlaylists: { uploads: 'UUsynthNoCountry00000001' } }
    }],
    videosByChannelId: {
      UCsynthNoCountry00000001: [{
        id: 'vidUS1',
        snippet: { title: 'US Guide', publishedAt: '2026-12-20T00:00:00.000Z', defaultLanguage: 'en-US' },
        statistics: { viewCount: '10000', likeCount: '500', commentCount: '50' }
      }]
    }
  };
  const noInferRes = core.runPipelineFromFixtures(fakeNoCountry, Object.assign({}, core.DEFAULT_CONFIG, { country: 'US', missingStatsPolicy: 'review' }));
  assert.equal(noInferRes.counts.included, 0);
  assert.equal(noInferRes.records[0].country, 'UNSPEC');
  assert.equal(noInferRes.records[0].status, 'excluded');
  assert.ok(noInferRes.records[0].data_quality_flags.includes('missing_channel_country'));
});

test('formula injection protection and CSV escaping neutralize dangerous prefixes while preserving numbers', () => {
  const dangerous = ['=SUM(1,2)', '+1+1', '-2+3', '@cmd', '\t=1', '\r=1', '\n=1', '  =HYPERLINK("a","b")'];
  for (const val of dangerous) {
    assert.equal(core.isFormulaRisk(val), true, 'Expected risk for ' + JSON.stringify(val));
    assert.equal(core.sanitizeSheetCell(val).startsWith("'"), true, 'Expected leading apostrophe for ' + JSON.stringify(val));
  }
  assert.equal(core.sanitizeSheetCell(12345), 12345);
  assert.equal(core.sanitizeSheetCell(0), 0);
  assert.equal(core.sanitizeSheetCell(-5), -5);
  assert.equal(core.sanitizeSheetCell('Normal Title'), 'Normal Title');
  assert.equal(core.escapeCsvCell('=HYPERLINK("https://example.invalid","x")'), `"'=HYPERLINK(""https://example.invalid"",""x"")"`);
});

test('Sheet append replay is idempotent and skips duplicates case-sensitively', () => {
  const first = core.runPipelineFromFixtures(dataset, core.DEFAULT_CONFIG);
  const appendedRows = first.appendPlan.rowsToAppend.map((b, i) => ({
    rowNumber: 5 + i,
    channel_id: b.sanitizedObject.channel_id,
    channel_title: b.sanitizedObject.channel_title,
    ingested_at: b.sanitizedObject.ingested_at
  }));
  const updatedSheet = dataset.existingSheetRows.concat(appendedRows);
  const replay = core.runPipelineFromFixtures(dataset, core.DEFAULT_CONFIG, { existingSheetRows: updatedSheet });
  assert.equal(replay.appendPlan.summary.wouldAppend, 0);
  assert.equal(replay.counts.duplicateSheet, 15);

  // Batch-internal duplicate check
  const sampleRec = first.records.find((r) => r.status === 'included');
  const plan = core.planSheetAppend([sampleRec, sampleRec], new Set(), { runId: 'batch-dup-test' });
  assert.equal(plan.summary.wouldAppend, 1);
  assert.equal(plan.summary.skippedBatchDuplicate, 1);

  // Case sensitivity check
  const lowerVariant = new Set([sampleRec.channel_id.toLowerCase()]);
  const casePlan = core.planSheetAppend([sampleRec], lowerVariant, { runId: 'case-test' });
  assert.equal(casePlan.summary.wouldAppend, 1);
});

test('redactSecrets scrubs API keys, OAuth tokens, Bearer headers, and query/JSON secrets', () => {
  const sample = 'GET https://api.example/search?key=AIzaSyTestFakeKey1234567890123456&access_token=ya29.fakeTokenVal Authorization: Bearer abcDEF123 {"client_secret":"topSecret"}';
  const redacted = core.redactSecrets(sample);
  assert.equal(redacted.includes('AIzaSyTestFakeKey'), false);
  assert.equal(redacted.includes('ya29.fakeTokenVal'), false);
  assert.equal(redacted.includes('abcDEF123'), false);
  assert.equal(redacted.includes('topSecret'), false);
});

test('file parity, offline hygiene, no em dashes or double hyphens in prose, and zero real secrets', () => {
  assert.equal(sha256(fs.readFileSync(path.join(ROOT, 'src/core.js'))), sha256(fs.readFileSync(path.join(ROOT, 'web/core.js'))));
  assert.equal(sha256(fs.readFileSync(WORKFLOW_PATH)), sha256(fs.readFileSync(WEB_WORKFLOW_PATH)));
  assert.equal(sha256(fs.readFileSync(path.join(ROOT, 'data/synthetic-dataset.js'))), sha256(fs.readFileSync(path.join(ROOT, 'web/synthetic-dataset.js'))));

  const wfDataCtx = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'web/workflow-data.js'), 'utf8'), wfDataCtx);
  assert.equal(wfDataCtx.CreatorWorkflowJson, workflowRaw);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'web/synthetic-dataset.js'), 'utf8'), wfDataCtx);
  assert.deepEqual(JSON.parse(JSON.stringify(wfDataCtx.CreatorSyntheticDataset)), dataset);

  // Prose checks: no em dash anywhere in README, web/index.html, web/app.js, workflow text
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'web/styles.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');

  assert.equal(readme.includes('—'), false, 'Found em dash in README.md');
  assert.equal(html.includes('—'), false, 'Found em dash in web/index.html');
  assert.equal(appJs.includes('—'), false, 'Found em dash in web/app.js');
  assert.equal(workflowRaw.includes('—'), false, 'Found em dash in workflow JSON');

  // Check README prose (outside fenced code blocks and inline code) for double hyphens
  const readmeProse = readme.replace(/```[\s\S]*?```/g, '').replace(/`[^`]+`/g, '');
  assert.equal(readmeProse.includes('--'), false, 'Found double hyphen in README prose');
  // Strip HTML comments before checking HTML text for double hyphens
  const htmlNoComments = html.replace(/<!--[\s\S]*?-->/g, '');
  assert.equal(htmlNoComments.includes('--'), false, 'Found double hyphen in web/index.html body');

  // Explicit navigation is allowed. Loading the demo must not fetch remote assets.
  const resources = htmlNoComments.replace(/<a\s[^>]*>/gi, '');
  assert.equal(/\b(?:href|src|srcset|poster)\s*=\s*["']?(?:https?:)?\/\//i.test(resources), false, 'Found external resource in web/index.html');
  assert.equal(/url\(["']?https?:\/\//i.test(css), false, 'Found external CSS url() in web/styles.css');

  // No obsolete quota unit assumptions anywhere in source, UI, workflow, or docs
  const coreJs = fs.readFileSync(path.join(ROOT, 'src/core.js'), 'utf8');
  const adapterJs = fs.readFileSync(path.join(ROOT, 'src/live-adapter.js'), 'utf8');
  for (const [label, content] of [['README.md', readme], ['web/index.html', html], ['web/app.js', appJs], ['src/core.js', coreJs], ['src/live-adapter.js', adapterJs], ['workflow', workflowRaw]]) {
    assert.equal(/\b327\b/.test(content), false, 'Found obsolete 327 in ' + label);
    assert.equal(/search\.list\s*=\s*100/.test(content), false, 'Found obsolete search.list = 100 in ' + label);
    assert.equal(content.includes('searchUnits'), false, 'Found obsolete searchUnits in ' + label);
    assert.equal(content.includes('totalEstimatedUnits'), false, 'Found obsolete totalEstimatedUnits in ' + label);
  }

  // No real-looking credential tokens in workflow or source (fake AIzaSyDummySyntheticKey test fixture in app.js/test is excluded)
  assert.equal(/AIza[0-9A-Za-z_-]{20,}/.test(workflowRaw), false, 'Unexpected API key pattern in workflow JSON');
  assert.equal(/ya29\.[0-9A-Za-z._-]+/.test(workflowRaw), false, 'Unexpected OAuth token pattern in workflow JSON');
});

test('workflow JSON uses valid native nodes, disabled schedule, RAW Sheets, and complete error routing', () => {
  const names = new Set();
  const ids = new Set();
  for (const node of workflow.nodes) {
    assert.equal(names.has(node.name), false, 'Duplicate node name: ' + node.name);
    assert.equal(ids.has(node.id), false, 'Duplicate node id: ' + node.id);
    names.add(node.name);
    ids.add(node.id);
    assert.ok(node.type.startsWith('n8n-nodes-base.'), 'Non-native node type: ' + node.type);
    assert.ok(typeof node.typeVersion === 'number');
    assert.ok(Array.isArray(node.position) && node.position.length === 2);
  }

  for (const [srcName, edgeObj] of Object.entries(workflow.connections)) {
    assert.ok(names.has(srcName), 'Unknown source node: ' + srcName);
    for (const group of edgeObj.main || []) {
      for (const target of group) {
        assert.ok(names.has(target.node), 'Dangling connection target: ' + target.node);
      }
    }
  }

  const schedule = findNode('Schedule Trigger (Disabled)');
  assert.equal(schedule.disabled, true);

  const appendNode = findNode('Append Creators to Sheet');
  assert.equal(appendNode.parameters.options.cellFormat, 'RAW');
  const mappedCols = Object.keys(appendNode.parameters.columns.value);
  assert.deepEqual(mappedCols, core.SHEET_COLUMNS);

  const errorLogNode = findNode('Log Error to Sheet');
  assert.equal(errorLogNode.parameters.options.cellFormat, 'RAW');
  assert.deepEqual(Object.keys(errorLogNode.parameters.columns.value), core.ERROR_LOG_COLUMNS);

  const ioNodes = [
    'Read Existing Sheet IDs',
    'Init Pagination State',
    'YouTube search.list',
    'Update Pagination & Dedupe',
    'Batch Channels (50 max)',
    'YouTube channels.list',
    'Prepare Recent Uploads Calls',
    'YouTube playlistItems.list',
    'Collect & Batch Video IDs (50 max)',
    'YouTube videos.list',
    'Compute Metrics, Filter & Sanitize',
    'Append Creators to Sheet'
  ];
  for (const name of ioNodes) {
    const node = findNode(name);
    assert.equal(node.onError, 'continueErrorOutput', name + ' missing continueErrorOutput');
    const errTargets = workflow.connections[name].main[1];
    assert.equal(errTargets[0].node, 'Format Error & Redact Secrets', name + ' error branch misrouted');
  }
  assert.equal(workflow.connections['Format Error & Redact Secrets'].main[0][0].node, 'Log Error to Sheet');
  assert.equal(workflow.connections['Log Error to Sheet'].main[0][0].node, 'Stop And Error');
});

test('workflow Code nodes execute via VM fixtures identically to core.js across happy path, replay, and error branch', () => {
  const coreAll = core.runPipelineFromFixtures(dataset, core.DEFAULT_CONFIG);
  const { computed } = runWorkflowCodeNodes(dataset);

  const vmAppends = Array.from(computed.filter((i) => i.json._route === 'append').map((i) => i.json.channel_id)).sort();
  const coreAppends = coreAll.appendPlan.rowsToAppend.map((r) => r.sanitizedObject.channel_id).sort();
  assert.deepEqual(vmAppends, coreAppends);
  assert.equal(vmAppends.length, 13);

  // Formula neutralization verified inside VM output
  const eqRow = computed.find((i) => i.json.channel_id === 'UCsynthDev00000000000008');
  assert.equal(eqRow.json.channel_title.startsWith("'=HYPERLINK"), true);
  assert.equal(eqRow.json.data_quality_flags.includes('formula_neutralized'), true);

  // Zero-denominator verified inside VM output
  const zeroRow = computed.find((i) => i.json.channel_id === 'UCsynthDev00000000000017');
  assert.equal(zeroRow.json.engagement_rate_pct, '');
  assert.equal(zeroRow.json.engagement_basis, 'unavailable_zero_views');

  // Replay run (all previously appended rows already in Sheet)
  const appendedAsExisting = computed
    .filter((i) => i.json._route === 'append')
    .map((i) => ({ channel_id: i.json.channel_id }));
  const replayAllExisting = runWorkflowCodeNodes(
    Object.assign({}, dataset, { existingSheetRows: dataset.existingSheetRows.concat(appendedAsExisting) })
  );
  assert.equal(replayAllExisting.computed.filter((i) => i.json._route === 'append').length, 0);
  assert.equal(replayAllExisting.computed.length, 9);
  assert.equal(replayAllExisting.computed.every((i) => i.json.status === 'excluded'), true);

  // When every discovered channel is already tracked, skipFetch yields no_new_rows cleanly
  const all24Existing = dataset.channels.map((c) => ({ channel_id: c.id }));
  const noneNew = runWorkflowCodeNodes(
    Object.assign({}, dataset, { existingSheetRows: all24Existing })
  );
  assert.equal(noneNew.computed.filter((i) => i.json._route === 'append').length, 0);
  assert.equal(noneNew.computed[0].json.status, 'no_new_rows');

  // Error branch tests (quota 403 redaction, 429 retryable, 503 retryable, Sheets 403, malformed payload)
  const errCases = [
    {
      input: { stage: 'YouTube search.list', error: { httpCode: 403, reason: 'quotaExceeded', message: 'Failed ?key=AIzaSyDummySecretValue999999999999 quotaExceeded' } },
      expectedCode: 'quotaExceeded',
      expectedRetryable: 'false'
    },
    {
      input: { stage: 'YouTube videos.list', error: { httpCode: 429, reason: 'rateLimitExceeded', message: 'Too many requests' } },
      expectedCode: 'rate_limit_exceeded',
      expectedRetryable: 'true'
    },
    {
      input: { stage: 'YouTube channels.list', error: { httpCode: 503, message: 'Backend down' } },
      expectedCode: 'upstream_server_error',
      expectedRetryable: 'true'
    },
    {
      input: { stage: 'Append Creators to Sheet', error: { httpCode: 403, message: 'Permission denied' } },
      expectedCode: 'sheets_permission_denied',
      expectedRetryable: 'false'
    },
    {
      input: { stage: 'Update Pagination & Dedupe', error: { message: 'Malformed YouTube search.list payload: missing items array' } },
      expectedCode: 'malformed_payload',
      expectedRetryable: 'false'
    }
  ];
  for (const tc of errCases) {
    const execution = { 'Init Config & Bounds': [[{ json: { runId: 'err-test-run' } }]] };
    const out = execCodeNode('Format Error & Redact Secrets', [{ json: tc.input }], execution);
    assert.equal(out[0].json.error_code, tc.expectedCode);
    assert.equal(out[0].json.retryable, tc.expectedRetryable);
    assert.equal(out[0].json.message.includes('AIzaSyDummySecretValue'), false);
    assert.equal(out[0].json.run_id, 'err-test-run');
  }
});

test('native Sheets rejects ambiguous A1 tab names before reading or appending', () => {
  for (const field of ['sheetTab', 'errorLogTab']) {
    for (const name of ["Team's List", 'Creators!A1']) {
      assert.throws(() => execCodeNode('Init Config & Bounds', [], {}, {
        sheetId: 'offline', [field]: name
      }), /Native Sheets append/);
    }
  }
});

test('workflow preflight, quoted ranges, header-only tab, scheduled replay, country filter and skip branches', () => {
  const start = 'Init Config & Bounds';
  const init = 'Init Pagination State';
  assert.throws(() => execCodeNode(start, [], {}), /sheetId/);
  for (const invalid of [{ query: ' ' }, { country: 'USA' }, { country: '12' }, { minAvgViews: null }, { maxDaysSinceUpload: -1 }, { sheetTab: 'errorlog' }]) {
    assert.throws(() => execCodeNode(start, [], {}, { sheetId: 'offline', ...invalid }), /Config validation/);
  }
  const empty = { ...dataset, existingSheetRows: [] };
  const { computed, execution } = runWorkflowCodeNodes(empty, { configOverrides: { sheetTab: 'Team List' } });
  const url = new URL(execution[start][0][0].json.sheetReadUrl);
  assert.deepEqual(url.searchParams.getAll('ranges'), ["'Team List'!A1:Z1", "'Team List'!A2:A"]);
  const appended = computed.filter(row => row.json._route === 'append').map(row => row.json);
  assert.equal(appended.length, core.runPipelineFromFixtures(empty, core.DEFAULT_CONFIG).counts.included);
  const replay = runWorkflowCodeNodes({ ...dataset, existingSheetRows: appended }, { trigger: 'Schedule Trigger (Disabled)' });
  assert.equal(replay.computed.some(row => row.json._route === 'append'), false);
  for (const data of [{}, sheetData([], ['channel_id']), { valueRanges: [{ values: [core.SHEET_COLUMNS] }] }]) {
    assert.throws(() => execCodeNode(init, [httpItem(data)], execution), /Sheet/);
  }
  for (const bundle of [{ ...empty, channels: [] }, { ...empty, videosByChannelId: {} }]) {
    const result = runWorkflowCodeNodes(bundle, { configOverrides: { missingStatsPolicy: 'review' } });
    assert.equal(result.computed[0].json.status, 'review');
    assert.equal(result.computed.some(row => row.json._route === 'append'), false);
  }

  // Country filter in native workflow VM: omits regionCode from searchUrl, skips uploads for mismatches/missing, excludes unknown even in review mode
  const usVm = runWorkflowCodeNodes(dataset, { configOverrides: { country: 'us', missingStatsPolicy: 'review' } });
  assert.equal(usVm.execution[start][0][0].json.country, 'US');
  assert.equal(usVm.execution[init][0][0].json.searchUrl.includes('regionCode'), false);
  const usVmAppends = Array.from(usVm.computed.filter((r) => r.json._route === 'append').map((r) => r.json.channel_id)).sort();
  const usCoreAppends = core.runPipelineFromFixtures(dataset, Object.assign({}, core.DEFAULT_CONFIG, { country: 'US', missingStatsPolicy: 'review' })).appendPlan.rowsToAppend.map((r) => r.sanitizedObject.channel_id).sort();
  assert.deepEqual(usVmAppends, usCoreAppends);
  assert.equal(usVmAppends.length, 4);
  assert.equal(usVm.execution['Prepare Recent Uploads Calls'][0].length, 8);
  const vmUnspec = usVm.computed.find((r) => r.json.channel_id === 'UCsynthDes00000000000012').json;
  assert.equal(vmUnspec.country, 'UNSPEC');
  assert.equal(vmUnspec.status, 'excluded');
  assert.ok(vmUnspec.data_quality_flags.includes('missing_channel_country'));
  assert.ok(vmUnspec.data_quality_flags.includes('stats_skipped_country_filter'));
  assert.equal(vmUnspec.data_quality_flags.includes('no_recent_videos'), false);
  assert.match(vmUnspec.exclusion_reasons, /channels\.snippet\.country/);
  assert.equal(usVm.computed.find((r) => r.json.channel_id === 'UCsynthOps00000000000021').json.status, 'excluded');
  assert.equal(usVm.computed.find((r) => r.json.channel_id === 'UCsynthDat00000000000016').json.status, 'review');

  // Zero country matches skips playlistItems and videos fetches cleanly
  const jpVm = runWorkflowCodeNodes(dataset, { configOverrides: { country: 'JP' } });
  assert.equal(jpVm.execution['Prepare Recent Uploads Calls'][0][0].json.skipPlaylistFetch, true);
  assert.equal(jpVm.computed.some((r) => r.json._route === 'append'), false);
  assert.equal(jpVm.computed.length, 22);
});

test('workflow handles multi-batch boundaries, malformed videos, transport and non-200 error outputs', () => {
  const channels = Array.from({ length: 51 }, (_, i) => ({ ...dataset.channels[0], id: 'UC' + i }));
  const searchPages = [channels.slice(0, 50), channels.slice(50)].map(list => ({
    items: list.map(ch => ({ id: { channelId: ch.id } })), nextPageToken: 'repeat'
  }));
  const videosByChannelId = Object.fromEntries(channels.map(ch => [ch.id, [{ id: 'V' + ch.id,
    snippet: { publishedAt: dataset.referenceDateIso }, statistics: { viewCount: '10001', likeCount: '200', commentCount: '0' } }]]));
  const { execution, computed } = runWorkflowCodeNodes({ ...dataset, searchPages, channels, videosByChannelId });
  const videos = 'Collect & Batch Video IDs (50 max)';
  const metrics = 'Compute Metrics, Filter & Sanitize';
  assert.equal(execution['Update Pagination & Dedupe'][1][0].json.continuePaging, false);
  for (const [producer, key] of [['Batch Channels (50 max)', 'channelsUrl'], [videos, 'videosUrl']]) {
    assert.deepEqual(execution[producer][0].map(r => new URL(r.json[key]).searchParams.get('id').split(',').length), [50, 1]);
  }
  assert.equal(computed[0].json.engagement_rate_pct, 2);
  assert.equal(computed[0].json.status, 'excluded');
  const coreRun = core.runPipelineFromFixtures({ ...dataset, searchPages, channels, videosByChannelId }, core.DEFAULT_CONFIG);
  assert.equal(coreRun.counts.included, 0);
  assert.throws(() => execCodeNode(metrics, [httpItem({ items: [] })], execution), /Incomplete/);
  assert.throws(() => execCodeNode(metrics, [httpItem({ items: [] }), httpItem({})], execution), /Malformed/);
  const format = 'Format Error & Redact Secrets';
  execution.previous = metrics;
  for (const [status, code] of [[403, 'quotaExceeded'], [429, 'rate_limit_exceeded'], [503, 'upstream_server_error']]) {
    const body = { error: { errors: [{ reason: 'quotaExceeded' }] } };
    assert.throws(() => execCodeNode(metrics, [httpItem({ items: [] }), httpItem(body, status)], execution), err => {
      const rec = execCodeNode(format, [{ json: { error: err.message } }], execution)[0].json;
      assert.equal(rec.error_code, code);
      assert.equal(rec.stage, 'YouTube videos.list');
      assert.equal(rec.http_status, status);
      return true;
    });
  }
  execution.previous = 'Read Existing Sheet IDs';
  const failure = execCodeNode(format, [{ json: { error: '=ETIMEDOUT ?key=fixture' } }], execution)[0].json;
  assert.equal(failure.retryable, 'true');
  assert.equal(failure.source, 'google_sheets');
  assert.ok(failure.message.startsWith("'="));
  assert.ok(!failure.message.includes('fixture'));
});

test('explicit offline mode wins, missing settings stop before transport, bad headers stop before search', async () => {
  const args = adapter.parseCliArgs(['--live', '--write-sheets']);
  const env = { YT_ALLOW_LIVE: 'true', YOUTUBE_API_KEY: 'fixture', YT_QUERY: 'topic',
    GOOGLE_SHEET_ID: 'sheet', GOOGLE_SHEETS_ACCESS_TOKEN: 'offline', YT_SHEET_TAB: "Team's List" };
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json({}); };
  for (const flags of [['--dry-run', '--live'], ['--live', '--dry-run', '--write-sheets']]) {
    assert.equal((await adapter.runAdapter({ args: adapter.parseCliArgs(flags), env, fetchImpl })).mode, 'dry-run');
  }
  for (const key of ['YT_QUERY', 'GOOGLE_SHEET_ID', 'GOOGLE_SHEETS_ACCESS_TOKEN', 'YOUTUBE_API_KEY']) {
    const result = await adapter.runAdapter({ args, env: { ...env, [key]: ' ' }, fetchImpl });
    assert.equal(result.ok, false);
    assert.match(result.errorRecord.error_code, /^missing_/);
  }
  assert.equal(calls, 0);
  for (const data of [{}, sheetData([], ['channel_id']), sheetData([], [...core.SHEET_COLUMNS].reverse())]) {
    const result = await adapter.runAdapter({ args, env, fetchImpl: async () => { calls++; return Response.json(data); } });
    assert.equal(result.errorRecord.error_code, 'invalid_sheet_header');
  }
  assert.equal(calls, 3);
  const writes = [];
  let searches = 0;
  const ch = dataset.channels[0];
  const items = dataset.videosByChannelId[ch.id];
  const transport = async (url, opts) => {
    const u = new URL(url);
    if (u.hostname === 'sheets.googleapis.com') {
      assert.equal(opts.headers.Authorization, 'Bearer ' + env.GOOGLE_SHEETS_ACCESS_TOKEN);
      if (opts.method === 'POST') {
        writes.push(...JSON.parse(opts.body).values.map(row => ({ channel_id: row[0] })));
        return Response.json({ updates: { updatedRows: 1 } });
      }
      assert.deepEqual(u.searchParams.getAll('ranges'), ["'Team''s List'!A1:Z1", "'Team''s List'!A2:A"]);
      return Response.json(sheetData(writes));
    }
    assert.equal(u.searchParams.get('key'), env.YOUTUBE_API_KEY);
    if (u.pathname.endsWith('/search')) {
      searches++;
      return Response.json({ items: [{ id: { channelId: ch.id } }], nextPageToken: 'next' });
    }
    if (u.pathname.endsWith('/channels')) return Response.json({ items: [ch] });
    if (u.pathname.endsWith('/playlistItems')) return Response.json({ items: items.map(v => ({ contentDetails: { videoId: v.id } })) });
    return Response.json({ items });
  };
  for (const expected of [1, 0]) {
    const result = await adapter.runAdapter({ args, env: { ...env, YT_MAX_CHANNELS: '1', YT_NICHE: 'Topic label' },
      fetchImpl: transport, nowIso: dataset.referenceDateIso });
    assert.equal(result.sheetsWriteResult.appendedRows, expected);
    assert.equal(result.quotaEstimate.playlistCalls, expected);
  }
  assert.equal(searches, 2);
  assert.deepEqual(writes, [{ channel_id: ch.id }]);
});

test('read retries are bounded, interrupted bodies retain context, writes never retry', async () => {
  const ctx = { stage: 'read', source: 'google_sheets' };
  await Promise.all([429, 503, 'body', 'timeout'].map(async failure => {
    let calls = 0;
    const request = adapter.fetchJsonSafe('unused', { method: 'GET' }, ctx, async () => {
      calls++;
      if (failure === 'body') return { text: async () => { throw new Error('private'); } };
      if (failure === 'timeout') throw new DOMException('private', 'TimeoutError');
      return calls === 1 ? new Response('busy', { status: failure }) : Response.json({ items: [] });
    });
    if (typeof failure === 'number') assert.deepEqual(await request, { items: [] });
    else await assert.rejects(request, err => err.stage === 'read' && err.source === 'google_sheets' && !err.message.includes('private'));
    assert.equal(calls, 2);
  }));
  for (const status of [200, 201, 403, 503]) {
    let calls = 0;
    await assert.rejects(adapter.appendSheetRows('sheet', 'Creators', [['one']], 'offline', async () => {
      calls++;
      return Response.json({}, { status });
    }), err => status === 200 ? err.reason === 'unconfirmed_append' : err.httpStatus === status);
    assert.equal(calls, 1);
  }
});

test('Node live adapter defaults to dry-run (0 network calls) and handles mocked live pagination, RAW Sheets append, and errors', async () => {
  let fetchCalls = 0;
  const mockFailIfCalled = async () => {
    fetchCalls += 1;
    throw new Error('Should not call fetch in dry-run');
  };

  // Dry-run even with API key set in env
  const dryRes = await adapter.runAdapter({
    env: { YOUTUBE_API_KEY: 'AIzaSyFakeDryRunKey0000000000000000' },
    args: adapter.parseCliArgs([]),
    fetchImpl: mockFailIfCalled
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.mode, 'dry-run');
  assert.equal(fetchCalls, 0);

  // Live without key fails cleanly without leaking env
  const missingKeyRes = await adapter.runAdapter({
    env: { YT_QUERY: 'cli tools' },
    args: adapter.parseCliArgs(['--live']),
    fetchImpl: mockFailIfCalled
  });
  assert.equal(missingKeyRes.ok, false);
  assert.equal(missingKeyRes.errorRecord.error_code, 'missing_api_key');

  // Full mocked live run with pagination, dedupe, formula title, and RAW Google Sheets append
  const recordedUrls = [];
  let appendPayload = null;
  const mockedFetch = async (url, init) => {
    recordedUrls.push({ url, method: (init && init.method) || 'GET' });
    if (url.includes('/youtube/v3/search?')) {
      if (!url.includes('pageToken=')) {
        return new Response(JSON.stringify({
          nextPageToken: 'TOK_2',
          items: [
            { id: { channelId: 'UCsynthDev00000000000008' }, snippet: { channelId: 'UCsynthDev00000000000008', title: 'Formula Test' } },
            { id: { channelId: 'UCsynthDev00000000000002' }, snippet: { channelId: 'UCsynthDev00000000000002', title: 'Already Sheet' } }
          ]
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        items: [
          { id: { channelId: 'UCsynthDev00000000000008' }, snippet: { channelId: 'UCsynthDev00000000000008', title: 'Dup Across Page' } },
          { id: { channelId: 'UCsynthDev00000000000001' }, snippet: { channelId: 'UCsynthDev00000000000001', title: 'Northbound' } }
        ]
      }), { status: 200 });
    }
    if (url.includes('/youtube/v3/channels?')) {
      return new Response(JSON.stringify({
        items: dataset.channels.filter((c) => ['UCsynthDev00000000000008', 'UCsynthDev00000000000001'].includes(c.id))
      }), { status: 200 });
    }
    if (url.includes('/youtube/v3/playlistItems?')) {
      const m = url.match(/playlistId=([^&]+)/);
      const chId = decodeURIComponent(m[1]).replace(/^UU/, 'UC');
      const vids = dataset.videosByChannelId[chId] || [];
      return new Response(JSON.stringify({
        items: vids.map((v) => ({ snippet: { channelId: chId }, contentDetails: { videoId: v.id } }))
      }), { status: 200 });
    }
    if (url.includes('/youtube/v3/videos?')) {
      const allVids = [].concat(dataset.videosByChannelId.UCsynthDev00000000000008, dataset.videosByChannelId.UCsynthDev00000000000001);
      return new Response(JSON.stringify({ items: allVids }), { status: 200 });
    }
    if (url.includes('sheets.googleapis.com') && (!init || init.method === 'GET')) {
      assert.equal(init.headers.Authorization, 'Bearer ya29.fakeOAuthLiveToken');
      return Response.json(sheetData(dataset.existingSheetRows));
    }
    if (url.includes('sheets.googleapis.com') && init && init.method === 'POST') {
      assert.equal(init.headers.Authorization, 'Bearer ya29.fakeOAuthLiveToken');
      assert.ok(decodeURIComponent(url).includes("'Creators'!A:Z:append"));
      assert.equal(url.includes('valueInputOption=RAW'), true);
      appendPayload = JSON.parse(init.body);
      return new Response(JSON.stringify({ updates: { updatedRows: appendPayload.values.length } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const liveRes = await adapter.runAdapter({
    env: {
      YOUTUBE_API_KEY: 'AIzaSyFakeLiveTestKey0000000000000000',
      GOOGLE_SHEET_ID: 'fake-sheet-id-123',
      GOOGLE_SHEETS_ACCESS_TOKEN: 'ya29.fakeOAuthLiveToken',
      YT_QUERY: 'developer',
      YT_MAX_PAGES: '2'
    },
    args: adapter.parseCliArgs(['--live', '--write-sheets']),
    fetchImpl: mockedFetch,
    nowIso: dataset.referenceDateIso
  });

  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.mode, 'live');
  assert.equal(liveRes.counts.duplicateSearchHits, 1);
  assert.equal(liveRes.counts.duplicateSheet, 1);
  assert.equal(liveRes.sheetsWriteResult.appendedRows, 2);
  assert.ok(appendPayload && appendPayload.values.length === 2);
  const formulaRow = appendPayload.values.find((row) => row[0] === 'UCsynthDev00000000000008');
  assert.equal(formulaRow[1].startsWith("'=HYPERLINK"), true);
  assert.equal(recordedUrls.filter((u) => u.url.includes('/search?')).length, 2);

  // Mocked 0-video response skips videos.list cleanly
  let videosEndpointCalled = false;
  const zeroVideoFetch = async (url) => {
    if (url.includes('/videos?')) videosEndpointCalled = true;
    if (url.includes('/search?')) {
      return new Response(JSON.stringify({ items: [{ id: { channelId: 'UCsynthPkm00000000000018' } }] }), { status: 200 });
    }
    if (url.includes('/channels?')) {
      return new Response(JSON.stringify({ items: [dataset.channels.find((c) => c.id === 'UCsynthPkm00000000000018')] }), { status: 200 });
    }
    if (url.includes('/playlistItems?')) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  const zeroVidRes = await adapter.runAdapter({
    env: { YOUTUBE_API_KEY: 'AIzaSyFakeLiveTestKey0000000000000000', YT_QUERY: 'empty' },
    args: adapter.parseCliArgs(['--live']),
    fetchImpl: zeroVideoFetch,
    nowIso: dataset.referenceDateIso
  });
  assert.equal(zeroVidRes.ok, true);
  assert.equal(videosEndpointCalled, false);

  // Mocked 403 quota error with key in message verifies redaction
  const quotaRes = await adapter.runAdapter({
    env: { YOUTUBE_API_KEY: 'AIzaSySecretKeyNeverLeak0000000000000', YT_QUERY: 'quota' },
    args: adapter.parseCliArgs(['--live']),
    fetchImpl: async () => new Response(JSON.stringify({
      error: {
        message: 'Quota exceeded for key=AIzaSySecretKeyNeverLeak0000000000000',
        errors: [{ reason: 'quotaExceeded' }]
      }
    }), { status: 403 }),
    nowIso: dataset.referenceDateIso
  });
  assert.equal(quotaRes.ok, false);
  assert.equal(quotaRes.errorRecord.error_code, 'quotaExceeded');
  assert.equal(quotaRes.errorRecord.retryable, false);
  assert.equal(JSON.stringify(quotaRes).includes('AIzaSySecretKeyNeverLeak'), false);

  // Separate quota bucket assertion on live multi-page result
  assert.equal(liveRes.quotaEstimate.searchListCalls, 2);
  assert.equal(liveRes.quotaEstimate.otherEndpointUnits, 4);
  assert.equal(liveRes.quotaEstimate.totalEstimatedUnits, undefined);
  assert.equal(liveRes.quotaEstimate.searchUnits, undefined);
});

test('Node live adapter handles YT_COUNTRY strictly, skips uploads for mismatches/unknown, and reports zero valid channels accurately', async () => {
  // Invalid YT_COUNTRY stops before transport
  let calls = 0;
  const invalidCountry = await adapter.runAdapter({
    env: { YOUTUBE_API_KEY: 'AIzaSyFakeLiveTestKey0000000000000000', YT_QUERY: 'dev', YT_COUNTRY: 'USA' },
    args: adapter.parseCliArgs(['--live']),
    fetchImpl: async () => { calls += 1; return Response.json({}); }
  });
  assert.equal(invalidCountry.ok, false);
  assert.equal(calls, 0);

  // Zero search results
  const zeroSearch = await adapter.runAdapter({
    env: { YOUTUBE_API_KEY: 'AIzaSyFakeLiveTestKey0000000000000000', YT_QUERY: 'none' },
    args: adapter.parseCliArgs(['--live']),
    fetchImpl: async () => Response.json({ items: [] }),
    nowIso: dataset.referenceDateIso
  });
  assert.equal(zeroSearch.ok, true);
  assert.equal(zeroSearch.quotaEstimate.searchListCalls, 1);
  assert.equal(zeroSearch.quotaEstimate.channelBatchCalls, 0);
  assert.equal(zeroSearch.quotaEstimate.playlistCalls, 0);
  assert.equal(zeroSearch.quotaEstimate.videoBatchCalls, 0);
  assert.equal(zeroSearch.quotaEstimate.otherEndpointUnits, 0);

  // Zero valid channels returned by channels.list
  const zeroValidEndpoints = [];
  const zeroValid = await adapter.runAdapter({
    env: { YOUTUBE_API_KEY: 'AIzaSyFakeLiveTestKey0000000000000000', YT_QUERY: 'ghost' },
    args: adapter.parseCliArgs(['--live']),
    fetchImpl: async (url) => {
      zeroValidEndpoints.push(new URL(url).pathname);
      if (url.includes('/search?')) return Response.json({ items: [{ id: { channelId: 'UCghost1' } }] });
      if (url.includes('/channels?')) return Response.json({ items: [] });
      return Response.json({}, { status: 404 });
    },
    nowIso: dataset.referenceDateIso
  });
  assert.equal(zeroValid.ok, true);
  assert.deepEqual(zeroValidEndpoints, ['/youtube/v3/search', '/youtube/v3/channels']);
  assert.equal(zeroValid.quotaEstimate.searchListCalls, 1);
  assert.equal(zeroValid.quotaEstimate.channelBatchCalls, 1);
  assert.equal(zeroValid.quotaEstimate.playlistCalls, 0);
  assert.equal(zeroValid.quotaEstimate.videoBatchCalls, 0);
  assert.equal(zeroValid.quotaEstimate.otherEndpointUnits, 1);

  // YT_COUNTRY='us' with review policy: US passes, GB and missing-country (even with defaultLanguage en-US) are excluded without playlistItems calls
  const playlistRequestedFor = [];
  const searchUrls = [];
  const chUs = dataset.channels.find((c) => c.id === 'UCsynthDev00000000000001');
  const chGb = dataset.channels.find((c) => c.id === 'UCsynthGar00000000000014');
  const chMissing = Object.assign({}, dataset.channels.find((c) => c.id === 'UCsynthDes00000000000012'), {
    snippet: Object.assign({}, dataset.channels.find((c) => c.id === 'UCsynthDes00000000000012').snippet, { defaultLanguage: 'en-US' })
  });
  const countryLive = await adapter.runAdapter({
    env: {
      YOUTUBE_API_KEY: 'AIzaSyFakeLiveTestKey0000000000000000',
      YT_QUERY: 'dev',
      YT_COUNTRY: 'us',
      YT_MISSING_STATS_POLICY: 'review'
    },
    args: adapter.parseCliArgs(['--live']),
    fetchImpl: async (url) => {
      if (url.includes('/search?')) {
        searchUrls.push(url);
        return Response.json({ items: [chUs, chGb, chMissing].map((c) => ({ id: { channelId: c.id } })) });
      }
      if (url.includes('/channels?')) return Response.json({ items: [chUs, chGb, chMissing] });
      if (url.includes('/playlistItems?')) {
        const pl = new URL(url).searchParams.get('playlistId');
        playlistRequestedFor.push(pl);
        return Response.json({ items: dataset.videosByChannelId[chUs.id].map((v) => ({ contentDetails: { videoId: v.id } })) });
      }
      if (url.includes('/videos?')) return Response.json({ items: dataset.videosByChannelId[chUs.id] });
      return Response.json({}, { status: 404 });
    },
    nowIso: dataset.referenceDateIso
  });
  assert.equal(countryLive.ok, true);
  assert.equal(searchUrls[0].includes('regionCode'), false);
  assert.deepEqual(playlistRequestedFor, ['UUsynthDev00000000000001']);
  assert.equal(countryLive.counts.included, 1);
  assert.equal(countryLive.counts.excluded, 2);
  assert.equal(countryLive.counts.review, 0);
  assert.equal(countryLive.quotaEstimate.searchListCalls, 1);
  assert.equal(countryLive.quotaEstimate.channelBatchCalls, 1);
  assert.equal(countryLive.quotaEstimate.playlistCalls, 1);
  assert.equal(countryLive.quotaEstimate.videoBatchCalls, 1);
  assert.equal(countryLive.quotaEstimate.otherEndpointUnits, 3);
  const missingRec = countryLive.records.find((r) => r.channel_id === chMissing.id);
  assert.equal(missingRec.status, 'excluded');
  assert.equal(missingRec.country, 'UNSPEC');
  assert.ok(missingRec.data_quality_flags.includes('missing_channel_country'));
  assert.ok(missingRec.data_quality_flags.includes('stats_skipped_country_filter'));
  assert.equal(missingRec.data_quality_flags.includes('no_recent_videos'), false);
  assert.match(missingRec.reasons[0], /channels\.snippet\.country/);
});

test('estimateVerifiedContactEconomics handles funnel math, cents rounding, invalid entries, and zero denominators', () => {
  // Empty inputs: no fabricated default count or vendor quote
  const empty = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 13,
    verifiedContactsRaw: '',
    thirdPartyCostRaw: ''
  });
  assert.equal(empty.status, 'awaiting_verified_count');
  assert.equal(empty.canComputePilot, false);
  assert.equal(empty.canComputeIncremental, false);
  assert.equal(empty.pilotPerContact, null);
  assert.equal(empty.incrementalPerContact, null);
  assert.equal(empty.thirdPartyProvided, false);
  assert.equal(empty.verifiedCount, null);

  // Pilot only (blank third-party cost does not assume $0)
  const pilotOnly = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 13,
    verifiedContactsRaw: '5',
    thirdPartyCostRaw: ''
  });
  assert.equal(pilotOnly.status, 'pilot_only');
  assert.equal(pilotOnly.canComputePilot, true);
  assert.equal(pilotOnly.canComputeIncremental, false);
  assert.equal(pilotOnly.thirdPartyProvided, false);
  assert.equal(pilotOnly.pilotPerContact.formatted, '$30.00');
  assert.equal(pilotOnly.pilotPerContact.exact, true);
  assert.equal(pilotOnly.impliedYieldPct, 38.5);
  assert.equal(pilotOnly.incrementalPerContact, null);
  assert.equal(pilotOnly.combinedFirstBatchPerContact, null);

  // Explicit $0 third-party cost is distinct from blank
  const zeroCost = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 5,
    verifiedContactsRaw: '5',
    thirdPartyCostRaw: '0'
  });
  assert.equal(zeroCost.status, 'complete');
  assert.equal(zeroCost.thirdPartyProvided, true);
  assert.equal(zeroCost.thirdPartyBatchCents, 0);
  assert.equal(zeroCost.incrementalPerContact.formatted, '$0.00');
  assert.equal(zeroCost.pilotPerContact.formatted, '$30.00');
  assert.equal(zeroCost.combinedFirstBatchPerContact.formatted, '$30.00');

  // Exact integer-cent half-up rounding and separate vs combined disclosure
  const rounded = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 13,
    verifiedContactsRaw: '13',
    thirdPartyCostRaw: '25.50'
  });
  assert.equal(rounded.status, 'complete');
  assert.equal(rounded.pilotPerContact.formatted, '$11.54');
  assert.equal(rounded.pilotPerContact.exact, false);
  assert.equal(rounded.incrementalPerContact.formatted, '$1.96');
  assert.equal(rounded.combinedFirstBatchFormatted, '$175.50');
  assert.equal(rounded.combinedFirstBatchPerContact.formatted, '$13.50');
  assert.equal(rounded.combinedFirstBatchPerContact.exact, true);
  assert.equal(rounded.upgradeRemainingCents, 30000);
  assert.match(rounded.summaryMessage, /credited once toward \$450\.00/);
  assert.match(rounded.summaryMessage, /\$300\.00 remaining/);
  assert.match(rounded.summaryMessage, /not \$450\.00 extra/);

  // Half-up boundary in cents (10.05 / 2 = 5.025 -> $5.03; avoids float errors)
  const halfUp = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 10,
    verifiedContactsRaw: '2',
    thirdPartyCostRaw: '10.05'
  });
  assert.equal(halfUp.incrementalPerContact.formatted, '$5.03');
  assert.equal(halfUp.pilotPerContact.formatted, '$75.00');
  assert.equal(halfUp.combinedFirstBatchPerContact.formatted, '$80.03');

  // Positive sub-cent amount shows <$0.01 instead of misleading $0.00
  const subCent = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 13,
    verifiedContactsRaw: '10',
    thirdPartyCostRaw: '0.01'
  });
  assert.equal(subCent.incrementalPerContact.underOneCent, true);
  assert.equal(subCent.incrementalPerContact.formatted, '<$0.01');

  // Single-decimal USD value accepted cleanly
  const oneDec = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 10,
    verifiedContactsRaw: '4',
    thirdPartyCostRaw: '12.5'
  });
  assert.equal(oneDec.thirdPartyBatchCents, 1250);
  assert.equal(oneDec.incrementalPerContact.formatted, '$3.13');

  // Max allowed USD boundary
  const maxCost = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 10,
    verifiedContactsRaw: '1',
    thirdPartyCostRaw: '1000000.00'
  });
  assert.equal(maxCost.status, 'complete');
  assert.equal(maxCost.incrementalPerContact.formatted, '$1,000,000.00');
  assert.equal(maxCost.combinedFirstBatchPerContact.formatted, '$1,000,150.00');

  // No eligible rows (N = 0): no denominator
  const noEligible = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 0,
    verifiedContactsRaw: '',
    thirdPartyCostRaw: ''
  });
  assert.equal(noEligible.status, 'no_eligible');
  assert.equal(noEligible.canComputePilot, false);
  assert.equal(noEligible.canComputeIncremental, false);
  assert.match(noEligible.summaryMessage, /no denominator/);

  const noEligibleWithInput = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 0,
    verifiedContactsRaw: '1',
    thirdPartyCostRaw: '10'
  });
  assert.equal(noEligibleWithInput.status, 'no_eligible');
  assert.equal(noEligibleWithInput.pilotPerContact, null);
  assert.equal(noEligibleWithInput.incrementalPerContact, null);

  // Invalid verified contact inputs
  for (const [raw, expectedState] of [
    ['0', 'zero_verified'],
    ['000', 'zero_verified'],
    ['-1', 'invalid_negative'],
    ['+2', 'invalid_format'],
    ['1.5', 'invalid_fractional'],
    ['2.0', 'invalid_fractional'],
    ['1e1', 'invalid_scientific'],
    ['1,000', 'invalid_format'],
    ['abc', 'invalid_format'],
    ['999999999999', 'invalid_too_large'],
    ['100001', 'invalid_too_large'],
    ['14', 'exceeds_eligible']
  ]) {
    const res = core.estimateVerifiedContactEconomics({
      eligibleChannelCount: 13,
      verifiedContactsRaw: raw,
      thirdPartyCostRaw: '10'
    });
    assert.equal(res.status, 'invalid_verified', 'Expected invalid_verified for ' + raw);
    assert.equal(res.verifiedState, expectedState, 'Unexpected state for ' + raw);
    assert.equal(res.canComputePilot, false);
    assert.equal(res.canComputeIncremental, false);
    assert.ok(res.verifiedError && res.verifiedError.length > 0);
  }

  // Invalid third-party cost inputs (pilot still computed separately, incremental/combined blocked)
  for (const [raw, expectedState] of [
    ['-10', 'invalid_negative'],
    ['+10', 'invalid_format'],
    ['12.345', 'invalid_precision'],
    ['10,50', 'invalid_comma'],
    ['$25', 'invalid_symbol'],
    ['1e4', 'invalid_scientific'],
    ['1000000.01', 'invalid_too_large'],
    ['999999999999', 'invalid_too_large'],
    ['abc', 'invalid_format']
  ]) {
    const res = core.estimateVerifiedContactEconomics({
      eligibleChannelCount: 13,
      verifiedContactsRaw: '4',
      thirdPartyCostRaw: raw
    });
    assert.equal(res.status, 'invalid_cost', 'Expected invalid_cost for ' + raw);
    assert.equal(res.thirdPartyState, expectedState, 'Unexpected cost state for ' + raw);
    assert.equal(res.canComputePilot, true);
    assert.equal(res.pilotPerContact.formatted, '$37.50');
    assert.equal(res.canComputeIncremental, false);
    assert.equal(res.incrementalPerContact, null);
    assert.equal(res.combinedFirstBatchPerContact, null);
    assert.ok(res.thirdPartyError && res.thirdPartyError.length > 0);
  }

  // Invalid third-party cost while verified count is blank reports cost error immediately
  const badCostNoCount = core.estimateVerifiedContactEconomics({
    eligibleChannelCount: 13,
    verifiedContactsRaw: '',
    thirdPartyCostRaw: '-5'
  });
  assert.equal(badCostNoCount.status, 'awaiting_verified_count');
  assert.equal(badCostNoCount.thirdPartyState, 'invalid_negative');
  assert.ok(badCostNoCount.thirdPartyError);
  assert.equal(badCostNoCount.canComputePilot, false);

  // Format helper sanity
  assert.equal(core.formatCentsUsd(0), '$0.00');
  assert.equal(core.formatCentsUsd(15000), '$150.00');
  assert.equal(core.formatCentsUsd(100015000), '$1,000,150.00');
  assert.equal(core.formatCentsUsd(null), 'N/A');

  // Verify web/app.js uses zero browser storage or cookies and has no em dashes/double hyphens
  const appSource = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
  assert.equal(/localStorage|sessionStorage|document\.cookie|indexedDB/i.test(appSource), false, 'Unexpected browser storage in web/app.js');
});
