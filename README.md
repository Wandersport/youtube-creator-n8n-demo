# YouTube Creator Discovery Workbench (n8n Pilot Proof)

[Watch the 54-second walkthrough](https://wandersport.github.io/ws100-tools/youtube-creator-demo/tour.mp4) · [English captions](web/tour.vtt). The silent recording shows the country filter, duplicate replay and a simulated service failure.

[Open the interactive demo](https://wandersport.github.io/ws100-tools/youtube-creator-demo/). Try the High engagement filter, inspect one excluded channel, then simulate a Sheets append and replay the same batch. The replay should add zero rows. No account or API key is needed.

An offline working proof prepared by Daniel for the $150 pilot (up to 100 channels, credited toward the $450 full engagement, delivered in 5 to 7 working days once scope and access are agreed). No performance guarantees, no scraped email addresses, no personal data, and no real creator contact details are included.

## What is inside

* `web/` holds the standalone, zero-dependency, 100% offline creator discovery workbench. All channel IDs, handles, titles, and video statistics are fictional synthetic records built so you can test filtering, exclusion explanations, `channel_id` deduplication, Google Sheets append and replay, and error formatting directly in the browser.
* `workflows/youtube-creator-discovery.workflow.json` is the canonical n8n import template built strictly with native `n8n-nodes-base.*` nodes (identical byte-for-byte to `web/youtube-creator-discovery.workflow.json`).
* `src/core.js` contains the shared validation, pagination deduplication, metrics, zero-denominator protection, formula-injection sanitization, secret redaction, and Sheet planning logic (mirrored byte-for-byte to `web/core.js`).
* `src/live-adapter.js` is a clean Node adapter that reads credentials from environment variables only, runs in offline dry-run mode by default, and requires explicit opt-in (`--live` or `YT_ALLOW_LIVE=true`) before making any external request.
* `data/synthetic-dataset.json` holds 28 raw search hits across 3 bounded pages (4 duplicate hits, 24 unique synthetic channels) plus 3 pre-seeded Sheet rows and built-in edge cases (hidden subscribers, missing channel country, zero-view clips, zero recent uploads, disabled comments, missing likes and comments, and formula-like channel titles).
* `test/suite.test.js` runs offline unit tests, workflow JSON structural checks, sandboxed VM execution of every n8n Code node against fixtures, secret-redaction checks, mirror-parity checks, and mocked `fetch` tests of the Node live adapter.
* `qa/browser-qa.mjs` runs real Chrome offline (`file://`) and loopback (`127.0.0.1`) checks with `axe-core`, keyboard navigation, responsive overflow tests at `1440x900` and `390x844`, Sheet append/replay, and workflow download verification.

## Quick offline verification

The unit tests and dry-run need only Node 20 or newer. Browser QA additionally requires Chrome and locally available `playwright-core` and `axe-core` modules. Run `npm run qa:browser` with those modules on the Node resolution path. Optionally set `CHROME_PATH` and `CREATOR_QA_OUT` to override the Chrome channel and `qa/results` output directory.

```sh
npm test
npm run dry-run
```

To inspect the workbench offline, open `web/index.html` directly in a browser.

No real API calls or third-party requests occur when opening `web/index.html`.

## Importing the n8n workflow and mapping credentials

1. In your n8n instance, choose **Workflows -> Import from File** and upload `workflows/youtube-creator-discovery.workflow.json`.
2. Notice that **Schedule Trigger (Disabled)** starts disabled so nothing executes until you verify a manual run.
3. Open **Init Config & Bounds** and set:
   * `query`: YouTube search keyword phrase.
   * `niche`: output label for the search, not an inferred category. With `All`, the query becomes the label. Both live paths rely on YouTube search relevance, not a second literal phrase match. Offline fixtures support additional local text and niche filters.
   * `country`: optional creator country filter, default `"All"`. Set to an ISO 3166-1 alpha-2 two-letter code (such as `"US"` or `"GB"`) to match `channels.snippet.country` only. This workflow never infers country from language, title, description, video, or query, and excludes missing/unknown (`UNSPEC`) channel country whenever a country is selected (even if `missingStatsPolicy` is `"review"`). This is distinct from `search.list` `regionCode`, which restricts search results rather than proving creator country; `regionCode` is intentionally omitted from `search.list`.
   * `minSubscribers`, `minAvgViews`, `minEngagementPct`, `maxDaysSinceUpload`: screening thresholds. Floors use unrounded values. Age uses completed days since the newest returned upload, with future dates clamped to zero.
   * `recentVideosCount`: number of latest uploads checked per channel (1 to 50).
   * `maxPages` (1 to 10), `pageSize` (1 to 50), and `maxChannels` (1 to 500, default 100 for the pilot scope). Existing IDs count toward this search cap. The default three pages of ten yield at most 30 distinct channels.
   * `missingStatsPolicy`: `"exclude"` to drop incomplete channels, or `"review"` to route hidden subscribers, zero uploads, and unavailable interactions into review status instead of appending automatically.
   * `sheetId`, `sheetTab` (`Creators`), and `errorLogTab` (`ErrorLog`). For the n8n workflow, choose tab names without apostrophes or exclamation marks. The native Sheets append node can misread those names.
4. Create a Google Sheet with two distinct tabs: `Creators` and `ErrorLog`. Add the exact column headers listed below in row 1 of each tab. Use a contiguous table without blank rows. Both paths check Creators A1:Z1 and read A2:A via Sheets `values:batchGet`. A header-only tab is valid. A completely blank or misordered tab stops the run before YouTube search. Prepare ErrorLog A1:I1 separately; it is not preflighted.
5. Configure two n8n credentials (zero secrets are embedded in the workflow JSON):
   * **HTTP Query Auth** (credential query parameter name `key`, value = your YouTube Data API v3 key) attached to **YouTube search.list**, **YouTube channels.list**, **YouTube playlistItems.list**, and **YouTube videos.list**.
   * **Google Sheets OAuth2** (Editor access to the target spreadsheet) attached as a predefined credential to **Read Existing Sheet IDs** (HTTP Request v4.2), and selected on **Append Creators to Sheet** and **Log Error to Sheet** (Google Sheets v4.5).
6. Click **Test Workflow** via **Manual Trigger**. Review appended rows in `Creators` and verify zero errors in `ErrorLog`. Run a second time to confirm existing `channel_id` rows are skipped.
7. Enable **Schedule Trigger (Disabled)** and activate the workflow only after manual runs match expectations. Check the workflow timezone for Monday at 09:00. Do not overlap manual, scheduled or adapter writers: the ID read and append are not an atomic transaction.

## Google Sheets schema

### `Creators` tab (26 columns)

`channel_id`, `channel_title`, `handle`, `niche`, `country`, `subscriber_count`, `hidden_subscribers`, `video_count_total`, `recent_videos_checked`, `recent_videos_with_views`, `avg_recent_views`, `total_recent_views`, `total_recent_likes`, `total_recent_comments`, `engagement_rate_pct`, `engagement_basis`, `latest_video_date`, `days_since_upload`, `data_quality_flags`, `status`, `exclusion_reasons`, `source_pages`, `duplicate_hits`, `run_id`, `ingested_at`, `channel_url`.

### `ErrorLog` tab (9 columns)

`run_id`, `timestamp`, `stage`, `source`, `http_status`, `error_code`, `retryable`, `message`, `suggested_action`.

## Using the Node live adapter

The adapter runs in **dry-run mode by default**, reading `data/synthetic-dataset.json` and making zero network requests even if `YOUTUBE_API_KEY` is present. Explicit `--dry-run` overrides both live opt-ins. The dry-run and workbench do not write to Google. A manual n8n execution is a real write, not a dry-run.

```sh
# Force offline mode
node src/live-adapter.js --dry-run

# Optional custom fixture and JSON output file
node src/live-adapter.js --dry-run --fixture data/synthetic-dataset.json --out dry-run-result.json

# With YOUTUBE_API_KEY supplied securely through the environment
YT_QUERY="developer tools" node src/live-adapter.js --live

# Also supply GOOGLE_SHEET_ID and GOOGLE_SHEETS_ACCESS_TOKEN through the environment
YT_QUERY="developer tools" node src/live-adapter.js --live --write-sheets
```

Supported optional environment variables: `YT_ALLOW_LIVE`, `YT_NICHE`, `YT_COUNTRY` (`All` default, or ISO 2-letter code matched strictly against `channels.snippet.country`), `YT_MIN_SUBSCRIBERS`, `YT_MIN_AVG_VIEWS`, `YT_MIN_ENGAGEMENT_PCT`, `YT_MAX_DAYS_SINCE_UPLOAD`, `YT_RECENT_VIDEOS`, `YT_MAX_PAGES`, `YT_PAGE_SIZE`, `YT_MAX_CHANNELS`, `YT_MISSING_STATS_POLICY`, `YT_SHEET_TAB`. The adapter reports errors locally rather than writing ErrorLog. It does not refresh OAuth access tokens.

Never commit credentials or pass API keys into browser files under `web/`.

## Metric formulas, assumptions, and limits

* **Average recent views**: sum of valid numeric `viewCount` values divided by the count of checked uploads that reported `viewCount`. Returns `null` (`N/A`) when no upload reports views.
* **Engagement rate %**: `(total likes + total comments) / total views * 100` across checked uploads with `viewCount > 0` and at least one reported interaction count. Missing counts contribute nothing. A missing comment count does not prove that comments are disabled.
  * When total recent views equals `0`, engagement returns `null` (`unavailable_zero_views`) instead of `NaN` or `Infinity`.
  * When comments are disabled on all checked uploads but likes exist, engagement uses likes over views and sets `engagement_basis = likes_only_comments_disabled` with flag `comments_disabled`.
  * When both likes and comments are missing, engagement returns `null` (`unavailable_missing_interactions`).
* **Channel ID deduplication**: case-sensitive trimmed `channel_id` matching collapses same-page repeats, cross-page repeats, and rows already present in the target Sheet before appending.
* **Formula-injection defense (two layers)**: every string starting with `=`, `+`, `-`, `@`, tab, CR, LF, or leading whitespace before those characters is prefixed with a leading apostrophe (`'`). Both the n8n Google Sheets nodes (`cellFormat: "RAW"`) and the Node adapter (`valueInputOption=RAW`) also write in `RAW` mode so spreadsheet engines never parse strings as formulas, while the apostrophe protects downstream CSV exports opened in Excel or LibreOffice.
* **Creator country filtering**: optional ISO 2-letter filter reads `channels.snippet.country` only (no inference from language, title, video, handle, or query). Missing or unknown country is recorded as `UNSPEC` with flag `missing_channel_country` and excluded whenever a country filter is set. Upload fetches (`playlistItems.list` and `videos.list`) are skipped for country-excluded channels in live mode and n8n to avoid wasting ordinary units. This is distinct from `search.list` `regionCode`, which only restricts search results.
* **No sampling claims**: bounded pagination returns only the first `maxPages` pages from YouTube `search.list` (`order=relevance`). It is not a statistically representative sample of YouTube.
* **Separate API quota buckets**: planning estimates follow Google's published YouTube Data API v3 quota rules (`https://developers.google.com/youtube/v3/determine_quota_cost`): `search.list` and `videos.insert` each have their own default daily bucket of 100 calls per day at 1 call per request (additional `search.list` pages each cost 1 call; `videos.insert` is unused by this workflow), while all other endpoints (`channels.list`, `playlistItems.list`, `videos.list`) share a separate default bucket of 10,000 units per day (1 unit per call, up to 50 IDs per `channels.list` or `videos.list` batch). Search calls and ordinary units are shown separately and never summed. Both offline and live estimates skip existing Sheet IDs and country-excluded upload fetches; they exclude retries and Google Sheets API calls and are not live GCP telemetry.
* **No unapproved enrichment**: this proof collects public channel and upload statistics only. It does not scrape emails, social bios, or personal contact data.
* **Optional verified-contact cost planning**: inside the **Sheets & Replay** tab, the collapsed **What would a verified contact cost?** panel lets a buyer test their own hypothetical funnel assumptions against the current filtered new-in-Sheets channel count (`N`). All channels in this demo are fictional, no emails were accessed or verified, and no contact count or provider price is prefilled. Entering a hypothetical verified contact count (`1` to `N`) and an optional quoted third-party batch cost in USD shows the one-time $150 pilot share separately from incremental third-party spend per verified contact using exact integer-cent half-up rounding (with `<$0.01` shown for positive sub-cent results). The $150 pilot is credited once toward the $450 full engagement ($300 remaining if upgraded, not $450 additional) and is never treated as a recurring batch fee. Stale assumptions clear automatically when filters change the eligible batch, after append or replay, or on simulation reset, and nothing entered is saved or transmitted.

## Failure handling

Invalid workflow settings stop immediately before I/O. HTTP Request nodes return status and body for explicit status checks in the next Code node. Transport errors and parsing failures route to **Format Error & Redact Secrets**, then **Log Error to Sheet** (`ErrorLog` tab, `RAW` mode), then **Stop And Error**. Logging is best effort. Missing credentials, an unavailable spreadsheet or an unusable ErrorLog tab can prevent logging. Check the failed execution in n8n. The formatter protects the outgoing log, not raw platform execution history.

The template spaces YouTube enrichment calls in groups of five. Retryable means an operator can retry after investigation, not an automatic n8n retry. The Node adapter retries a failed GET once after one second for transport failures or HTTP 429, 500, 502, 503 or 504. Neither path automatically retries appends. Inspect the Sheet before rerunning after an uncertain write.

* `403 quotaExceeded`: classified `retryable: false`; wait for daily quota reset or lower `maxPages`.
* `403` on Google Sheets: classified `sheets_permission_denied` (`retryable: false`); check spreadsheet sharing and OAuth2 Editor scope.
* `429`: classified `rate_limit_exceeded` (`retryable: true`); pause and retry at lower frequency.
* `5xx`: classified `upstream_server_error` (`retryable: true`).
* Malformed or missing `items` arrays: classified `malformed_payload` (`retryable: false`).
* Secret redaction scrubs `AIza...`, `ya29...`, `Bearer ...`, and query/JSON keys named `key`, `apiKey`, `access_token`, `token`, or `client_secret` before logging.

## Verified offline vs unvalidated live

* **Verified offline**: core logic math, edge cases, formula-injection protection, secret redaction, byte-for-byte file parity, n8n workflow JSON structure, sandboxed VM execution of every Code node against fixtures, dry-run and mocked-`fetch` Node adapter tests, real Chrome `file://` and loopback checks, keyboard navigation, responsive `1440x900` and `390x844` layout, and `axe-core` zero violations.
* **Unvalidated live (requires buyer access and credentials)**: real YouTube Data API v3 responses and quota limits, live Google Sheets OAuth2 permissions, importing and executing inside the buyer's n8n version, and activating the weekly schedule trigger.
