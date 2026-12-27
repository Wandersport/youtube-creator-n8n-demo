#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const core = require('./core.js');

const DEFAULT_FIXTURE_PATH = path.resolve(__dirname, '../data/synthetic-dataset.json');
const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

function parseCliArgs(argv) {
  const args = {
    live: false,
    writeSheets: false,
    fixturePath: DEFAULT_FIXTURE_PATH,
    outPath: ''
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--live') {
      args.live = true;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--write-sheets') {
      args.writeSheets = true;
    } else if (token === '--fixture' && argv[i + 1]) {
      args.fixturePath = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else if (token === '--out' && argv[i + 1]) {
      args.outPath = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    }
  }
  return args;
}

function configFromEnv(env) {
  const source = env || {};
  return {
    query: source.YT_QUERY !== undefined ? source.YT_QUERY : core.DEFAULT_CONFIG.query,
    niche: source.YT_NICHE !== undefined ? source.YT_NICHE : core.DEFAULT_CONFIG.niche,
    country: source.YT_COUNTRY !== undefined ? source.YT_COUNTRY : core.DEFAULT_CONFIG.country,
    minSubscribers: source.YT_MIN_SUBSCRIBERS !== undefined ? source.YT_MIN_SUBSCRIBERS : core.DEFAULT_CONFIG.minSubscribers,
    minAvgViews: source.YT_MIN_AVG_VIEWS !== undefined ? source.YT_MIN_AVG_VIEWS : core.DEFAULT_CONFIG.minAvgViews,
    minEngagementPct: source.YT_MIN_ENGAGEMENT_PCT !== undefined ? source.YT_MIN_ENGAGEMENT_PCT : core.DEFAULT_CONFIG.minEngagementPct,
    maxDaysSinceUpload: source.YT_MAX_DAYS_SINCE_UPLOAD !== undefined ? source.YT_MAX_DAYS_SINCE_UPLOAD : core.DEFAULT_CONFIG.maxDaysSinceUpload,
    recentVideosCount: source.YT_RECENT_VIDEOS !== undefined ? source.YT_RECENT_VIDEOS : core.DEFAULT_CONFIG.recentVideosCount,
    maxPages: source.YT_MAX_PAGES !== undefined ? source.YT_MAX_PAGES : core.DEFAULT_CONFIG.maxPages,
    pageSize: source.YT_PAGE_SIZE !== undefined ? source.YT_PAGE_SIZE : core.DEFAULT_CONFIG.pageSize,
    maxChannels: source.YT_MAX_CHANNELS !== undefined ? source.YT_MAX_CHANNELS : core.DEFAULT_CONFIG.maxChannels,
    missingStatsPolicy: source.YT_MISSING_STATS_POLICY !== undefined ? source.YT_MISSING_STATS_POLICY : core.DEFAULT_CONFIG.missingStatsPolicy,
    dedupeEnabled: true,
    sheetId: source.GOOGLE_SHEET_ID || core.DEFAULT_CONFIG.sheetId,
    sheetTab: source.YT_SHEET_TAB || core.DEFAULT_CONFIG.sheetTab,
    errorLogTab: source.YT_ERROR_LOG_TAB || core.DEFAULT_CONFIG.errorLogTab
  };
}

function createStructuredError(message, details) {
  const d = details || {};
  const err = new Error(core.redactSecrets(message));
  err.httpStatus = d.httpStatus || null;
  err.reason = d.reason || '';
  err.stage = d.stage || 'live_adapter';
  err.source = d.source || 'youtube_api';
  return err;
}

async function fetchJsonSafe(url, fetchOptions, context, fetchImpl) {
  try {
    return await requestJson(url, fetchOptions, context, fetchImpl);
  } catch (err) {
    // Never replay an append after an ambiguous response.
    if (fetchOptions?.method !== 'GET' || !([429, 500, 502, 503, 504].includes(err.httpStatus)
      || ['request_timeout', 'network_error'].includes(err.reason))) throw err;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return requestJson(url, fetchOptions, context, fetchImpl);
  }
}

async function requestJson(url, fetchOptions, context, fetchImpl) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== 'function') {
    throw createStructuredError('No fetch implementation available in this Node runtime.', {
      reason: 'runtime_missing_fetch',
      stage: context.stage,
      source: context.source
    });
  }

  let response;
  let text;
  try {
    response = await fn(url, Object.assign({
      redirect: 'error',
      signal: AbortSignal.timeout(context.timeoutMs || 15000)
    }, fetchOptions || {}));
    text = await response.text();
  } catch (err) {
    throw createStructuredError('Network request failed or response was interrupted.', {
      reason: err && err.name === 'TimeoutError' ? 'request_timeout' : 'network_error',
      stage: context.stage,
      source: context.source
    });
  }

  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch (_parseErr) {
      if (response.status === 200) {
        throw createStructuredError('Upstream returned malformed JSON.', {
          httpStatus: response.status,
          reason: 'malformed_payload',
          stage: context.stage,
          source: context.source
        });
      }
    }
  }

  if (response.status !== 200) {
    const apiErr = parsed && parsed.error ? parsed.error : null;
    const apiReason = apiErr?.errors?.[0]?.reason || apiErr?.status;
    const reason = ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'keyInvalid',
      'accessNotConfigured', 'playlistNotFound', 'invalidPageToken', 'forbidden'].includes(apiReason)
      ? apiReason : 'http_' + response.status;
    const msg = 'HTTP ' + response.status + ' from ' + context.source;
    throw createStructuredError(msg, {
      httpStatus: response.status,
      reason,
      stage: context.stage,
      source: context.source
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createStructuredError('Upstream returned empty or non-object JSON payload.', {
      httpStatus: response.status,
      reason: 'malformed_payload',
      stage: context.stage,
      source: context.source
    });
  }

  return parsed;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function sheetRange(tab, range) {
  return encodeURIComponent("'" + tab.replace(/'/g, "''") + "'!" + range);
}

async function readExistingSheetRows(sheetId, sheetTab, accessToken, fetchImpl) {
  const url = SHEETS_API_BASE + '/' + encodeURIComponent(sheetId) + '/values:batchGet?ranges='
    + sheetRange(sheetTab, 'A1:Z1') + '&ranges=' + sheetRange(sheetTab, 'A2:A');
  const data = await fetchJsonSafe(
    url,
    {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + accessToken }
    },
    { stage: 'sheets_read_existing', source: 'google_sheets' },
    fetchImpl
  );
  const header = data.valueRanges?.[0]?.values?.[0];
  const ids = data.valueRanges?.[1];
  if (!Array.isArray(header) || header.length !== core.SHEET_COLUMNS.length
    || core.SHEET_COLUMNS.some((col, i) => header[i] !== col)) {
    throw createStructuredError('Expected the Creators headers in A1:Z1 in the documented order.', {
      reason: 'invalid_sheet_header', stage: 'sheets_read_existing', source: 'google_sheets'
    });
  }
  const values = ids?.values === undefined && ids?.range ? [] : ids?.values;
  if (!Array.isArray(values) || !values.every(Array.isArray)) {
    throw createStructuredError('Malformed Sheet ID range.', {
      reason: 'malformed_payload', stage: 'sheets_read_existing', source: 'google_sheets'
    });
  }

  const rows = [];
  for (let r = 0; r < values.length; r += 1) {
    const channelId = values[r][0];
    if (typeof channelId === 'string' && channelId.trim()) {
      rows.push({
        rowNumber: r + 2,
        channel_id: channelId
      });
    }
  }
  return rows;
}

async function appendSheetRows(sheetId, sheetTab, valuesMatrix, accessToken, fetchImpl) {
  const range = sheetRange(sheetTab, 'A:Z');
  const url = SHEETS_API_BASE + '/' + encodeURIComponent(sheetId)
    + '/values/' + range + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS';
  const result = await fetchJsonSafe(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ values: valuesMatrix })
    },
    { stage: 'sheets_append', source: 'google_sheets' },
    fetchImpl
  );
  if (result.updates?.updatedRows !== valuesMatrix.length) {
    throw createStructuredError('Append count not confirmed. Inspect the Sheet before rerunning.', {
      reason: 'unconfirmed_append', stage: 'sheets_append', source: 'google_sheets'
    });
  }
  return result;
}

async function runLivePipeline(config, env, options) {
  const opts = options || {};
  const fetchImpl = opts.fetchImpl;
  const apiKey = typeof env.YOUTUBE_API_KEY === 'string' ? env.YOUTUBE_API_KEY.trim() : '';
  if (!apiKey) {
    throw createStructuredError('Missing YOUTUBE_API_KEY environment variable for explicit live run.', {
      reason: 'missing_api_key',
      stage: 'live_auth',
      source: 'youtube_api'
    });
  }
  if (!config.query) {
    throw createStructuredError('Set YT_QUERY to a search phrase before running in live mode.', {
      reason: 'missing_query',
      stage: 'config_validation',
      source: 'youtube_api'
    });
  }

  const writeSheets = Boolean(opts.writeSheets);
  const sheetToken = typeof env.GOOGLE_SHEETS_ACCESS_TOKEN === 'string' ? env.GOOGLE_SHEETS_ACCESS_TOKEN.trim() : '';
  if (writeSheets && (!sheetToken || !/^[\w-]+$/.test(config.sheetId) || config.sheetId === core.DEFAULT_CONFIG.sheetId)) {
    throw createStructuredError('Set GOOGLE_SHEET_ID and GOOGLE_SHEETS_ACCESS_TOKEN when using --write-sheets.', {
      reason: 'missing_sheets_credentials',
      stage: 'sheets_auth',
      source: 'google_sheets'
    });
  }

  const existingSheetRows = writeSheets
    ? await readExistingSheetRows(config.sheetId, config.sheetTab, sheetToken, fetchImpl)
    : [];

  // Bounded paginated search.list
  const searchPages = [];
  const seenChannels = new Set();
  const pageTokens = new Set();
  let pageToken = '';
  for (let p = 1; p <= config.maxPages; p += 1) {
    const params = new URLSearchParams({
      part: 'snippet',
      type: 'channel',
      order: 'relevance',
      maxResults: String(config.pageSize),
      q: config.query,
      key: apiKey
    });
    if (pageToken) {
      params.set('pageToken', pageToken);
    }
    const resp = await fetchJsonSafe(
      YOUTUBE_API_BASE + '/search?' + params.toString(),
      { method: 'GET' },
      { stage: 'youtube_search_page_' + p, source: 'youtube_api' },
      fetchImpl
    );
    if (!Array.isArray(resp.items)) {
      throw createStructuredError('Malformed YouTube search.list response: missing items array.', {
        reason: 'malformed_payload',
        stage: 'youtube_search_page_' + p,
        source: 'youtube_api'
      });
    }
    searchPages.push({
      pageNumber: p,
      nextPageToken: resp.nextPageToken || null,
      items: resp.items
    });
    for (const hit of resp.items) {
      const id = core.extractSearchChannelId(hit);
      if (id) seenChannels.add(id);
    }
    pageToken = typeof resp.nextPageToken === 'string' ? resp.nextPageToken.trim() : '';
    if (!pageToken || pageTokens.has(pageToken) || seenChannels.size >= config.maxChannels) break;
    pageTokens.add(pageToken);
  }

  const dedupe = core.dedupeSearchItems(searchPages, {
    maxPages: config.maxPages,
    maxChannels: config.maxChannels,
    dedupeEnabled: true
  });
  const sheetState = core.normalizeExistingSheetIds(existingSheetRows);
  const idsToFetch = dedupe.candidates
    .map((c) => c.channelId)
    .filter((id) => !sheetState.ids.has(id));

  // Batch channels.list (max 50 per request)
  const channels = [];
  for (const idBatch of chunk(idsToFetch, 50)) {
    const params = new URLSearchParams({
      part: 'snippet,statistics,contentDetails',
      maxResults: '50',
      id: idBatch.join(','),
      key: apiKey
    });
    const resp = await fetchJsonSafe(
      YOUTUBE_API_BASE + '/channels?' + params.toString(),
      { method: 'GET' },
      { stage: 'youtube_channels_batch', source: 'youtube_api' },
      fetchImpl
    );
    if (!Array.isArray(resp.items)) {
      throw createStructuredError('Malformed YouTube channels.list response: missing items array.', {
        reason: 'malformed_payload',
        stage: 'youtube_channels_batch',
        source: 'youtube_api'
      });
    }
    for (const ch of resp.items) {
      channels.push(Object.assign({}, ch, { meta: { niche: config.niche === 'All' ? config.query : config.niche } }));
    }
  }

  // Recent uploads via playlistItems.list per channel matching optional creator country filter
  // Note: search.list regionCode restricts search results only and is never substituted for channels.snippet.country.
  const videoIdsByChannel = {};
  const countrySkippedIds = [];
  const allVideoIds = [];
  const seenVideoIds = new Set();
  let playlistCalls = 0;

  for (const ch of channels) {
    const channelCountryIso = core.normalizeChannelCountry(ch && ch.snippet && ch.snippet.country);
    if (!core.matchesCountryFilter(channelCountryIso, config.country)) {
      countrySkippedIds.push(ch.id);
      videoIdsByChannel[ch.id] = [];
      continue;
    }
    const uploadsId = ch.contentDetails && ch.contentDetails.relatedPlaylists && ch.contentDetails.relatedPlaylists.uploads;
    if (typeof uploadsId !== 'string' || !uploadsId.trim()) {
      videoIdsByChannel[ch.id] = [];
      continue;
    }
    playlistCalls += 1;
    const params = new URLSearchParams({
      part: 'contentDetails,snippet',
      playlistId: uploadsId.trim(),
      maxResults: String(config.recentVideosCount),
      key: apiKey
    });
    const resp = await fetchJsonSafe(
      YOUTUBE_API_BASE + '/playlistItems?' + params.toString(),
      { method: 'GET' },
      { stage: 'youtube_playlist_items', source: 'youtube_api' },
      fetchImpl
    );
    if (!Array.isArray(resp.items)) {
      throw createStructuredError('Malformed YouTube playlistItems.list response: missing items array.', {
        reason: 'malformed_payload',
        stage: 'youtube_playlist_items',
        source: 'youtube_api'
      });
    }
    const ids = [];
    for (const entry of resp.items) {
      const vid = entry && entry.contentDetails && entry.contentDetails.videoId;
      if (typeof vid === 'string' && vid && ids.length < config.recentVideosCount && !ids.includes(vid)) {
        ids.push(vid);
        if (!seenVideoIds.has(vid)) {
          seenVideoIds.add(vid);
          allVideoIds.push(vid);
        }
      }
    }
    videoIdsByChannel[ch.id] = ids;
  }

  // Batch videos.list (skip when 0 video IDs exist)
  const videoMap = new Map();
  for (const vidBatch of chunk(allVideoIds, 50)) {
    const params = new URLSearchParams({
      part: 'snippet,statistics,contentDetails',
      id: vidBatch.join(','),
      key: apiKey
    });
    const resp = await fetchJsonSafe(
      YOUTUBE_API_BASE + '/videos?' + params.toString(),
      { method: 'GET' },
      { stage: 'youtube_videos_batch', source: 'youtube_api' },
      fetchImpl
    );
    if (!Array.isArray(resp.items)) {
      throw createStructuredError('Malformed YouTube videos.list response: missing items array.', {
        reason: 'malformed_payload',
        stage: 'youtube_videos_batch',
        source: 'youtube_api'
      });
    }
    for (const v of resp.items) {
      if (v && typeof v.id === 'string') videoMap.set(v.id, v);
    }
  }

  const videosByChannelId = {};
  for (const [channelId, ids] of Object.entries(videoIdsByChannel)) {
    videosByChannelId[channelId] = ids.map((id) => videoMap.get(id)).filter(Boolean);
  }

  const { nowIso, runId } = opts;
  const result = core.runPipelineFromFixtures(
    { referenceDateIso: nowIso, existingSheetRows, searchPages, channels, videosByChannelId },
    config,
    { referenceDateIso: nowIso, ingestedAt: nowIso, runId, youtubeSearch: true, countrySkippedIds }
  );
  result.quotaEstimate = core.estimateQuotaUnits({
    pagesRead: searchPages.length,
    uniqueChannels: idsToFetch.length,
    playlistCalls,
    totalVideoIds: allVideoIds.length
  });

  let sheetsWriteResult = { attempted: false, appendedRows: 0 };
  if (writeSheets && result.ok && result.appendPlan.rowsToAppend.length > 0) {
    const valuesMatrix = result.appendPlan.rowsToAppend.map((r) => r.valuesArray);
    await appendSheetRows(config.sheetId, config.sheetTab, valuesMatrix, sheetToken, fetchImpl);
    sheetsWriteResult = { attempted: true, appendedRows: valuesMatrix.length };
  }

  return Object.assign({ mode: 'live', sheetsWriteResult }, result);
}

async function runAdapter(options) {
  const opts = options || {};
  const env = opts.env || process.env;
  const args = opts.args || parseCliArgs([]);
  const liveEnabled = !args.dryRun && Boolean(args.live || env.YT_ALLOW_LIVE === 'true');
  const rawConfig = configFromEnv(env);
  const validation = core.validateConfig(rawConfig);
  const nowIso = opts.nowIso || (liveEnabled ? new Date().toISOString() : core.REFERENCE_DATE_ISO);
  const runId = liveEnabled ? 'yt-live-' + nowIso.replace(/[-:.TZ]/g, '').slice(0, 14) : 'dry-run-offline-001';

  if (!validation.valid) {
    const errorRecord = core.formatErrorRecord(
      { message: validation.errors.join('; '), reason: 'invalid_config' },
      { stage: 'config_validation', source: 'local_config', timestamp: nowIso, runId }
    );
    return { ok: false, mode: liveEnabled ? 'live' : 'dry-run', errors: validation.errors, errorRecord };
  }

  if (!liveEnabled) {
    const fixtureRaw = fs.readFileSync(args.fixturePath || DEFAULT_FIXTURE_PATH, 'utf8');
    const fixture = JSON.parse(fixtureRaw);
    const result = core.runPipelineFromFixtures(fixture, validation.config, {
      runId: 'dry-run-offline-001',
      referenceDateIso: opts.nowIso || fixture.referenceDateIso || core.REFERENCE_DATE_ISO
    });
    return Object.assign({
      mode: 'dry-run',
      networkCallsMade: 0,
      note: 'Dry-run uses local fixtures only. Live mode requires an explicit opt-in, a query and a YouTube API key.'
    }, result);
  }

  try {
    return await runLivePipeline(validation.config, env, {
      fetchImpl: opts.fetchImpl,
      writeSheets: Boolean(args.writeSheets),
      nowIso, runId
    });
  } catch (err) {
    const errorRecord = core.formatErrorRecord(err, {
      stage: err && err.stage ? err.stage : 'live_adapter',
      source: err && err.source ? err.source : 'youtube_api',
      timestamp: nowIso, runId
    });
    return {
      ok: false,
      mode: 'live',
      errors: [errorRecord.message],
      errorRecord
    };
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log([
      'YouTube creator discovery adapter (dry-run by default)',
      '',
      'Options:',
      '  --dry-run        Run offline against local synthetic fixtures (default)',
      '  --live           Opt into live YouTube Data API v3 calls (requires YOUTUBE_API_KEY and YT_QUERY)',
      '  --write-sheets   With --live, also read existing channel_id values and append new rows in RAW mode',
      '  --fixture PATH   Alternate JSON fixture path for dry-run',
      '  --out PATH       Write full JSON result summary to PATH',
      '',
      'Optional env:',
      '  YT_COUNTRY       "All" (default) or ISO 2-letter code matched against channels.snippet.country only'
    ].join('\n'));
    return;
  }

  const outcome = await runAdapter({ args, env: process.env });
  if (args.outPath && outcome.ok) {
    fs.writeFileSync(args.outPath, JSON.stringify(outcome, null, 2) + '\n', 'utf8');
  }

  if (!outcome.ok) {
    console.error(JSON.stringify({
      ok: false,
      mode: outcome.mode,
      error: outcome.errorRecord || outcome.errors
    }, null, 2));
    process.exitCode = 1;
    return;
  }

  console.log(JSON.stringify({
    ok: true,
    mode: outcome.mode,
    runId: outcome.runId,
    counts: outcome.counts,
    appendSummary: outcome.appendPlan.summary,
    quotaEstimate: outcome.quotaEstimate,
    sheetsWriteResult: outcome.sheetsWriteResult || { attempted: false, appendedRows: 0 }
  }, null, 2));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(core.redactSecrets(err && err.message ? err.message : String(err)));
    process.exitCode = 1;
  });
}

module.exports = {
  parseCliArgs,
  configFromEnv,
  fetchJsonSafe,
  runAdapter,
  readExistingSheetRows,
  appendSheetRows
};
