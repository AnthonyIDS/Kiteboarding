/**
 * Kiteboarding St. Petersburg: website analytics API (website-analytics.gs)
 *
 * A third file in the marketing spreadsheet's Apps Script project, next to
 * marketing-api.gs and marketing-sync.gs. It reads Google Analytics 4 (the
 * website, via Site Kit) and serves the numbers to website.html. It only
 * reads: nothing in Google Analytics or the spreadsheet changes.
 *
 * marketing-api.gs sends it requests with action=web:
 *   GET <exec url>?key=MARKETING_KEY&action=web&days=28&compare=prev
 *     days:    7, 28, 90 or 365 (full days, ending yesterday)
 *     compare: prev (the period before), year (same days last year) or none
 *     fresh=1  skips the 30-minute cache
 *   GET ...&action=web&report=youtube&days=28
 *     the YouTube report for youtube.html (see youtube-analytics.gs)
 *   returns { ok, web: { property, days, compare, range, prevRange, generated,
 *     live, reports: { <name>: { dims, metrics, rows: [{ k, cur, prev }] } | { error } } } }
 *
 * Needs the "Google Analytics Data API" service (AnalyticsData), which
 * marketing-sync.gs already uses. Everything here starts with "web" or "WEB_".
 */

// ---- Settings --------------------------------------------------------------

/**
 * Google Analytics 4 property ID (Admin → Property details). Leave blank to
 * use the same one as marketing-sync.gs (SYNC_GA4_PROPERTY_ID, or the one it
 * finds automatically).
 */
const WEB_GA4_PROPERTY_ID = '';

// ---- Internals -------------------------------------------------------------

const WEB_CACHE_MINUTES = 30;
const WEB_DAYS = [7, 28, 90, 365];

/** The reports the page shows. Each is one GA4 query. */
function webReportDefs_(days) {
  const trendDim = days > 90 ? 'yearMonth' : 'date';
  return [
    { name: 'totals', dims: [], metrics: ['totalUsers', 'newUsers', 'sessions', 'engagedSessions', 'screenPageViews',
      'engagementRate', 'averageSessionDuration', 'bounceRate', 'keyEvents', 'sessionKeyEventRate'] },
    { name: 'trend', dims: [trendDim], metrics: ['sessions', 'totalUsers', 'screenPageViews', 'keyEvents', 'newUsers'], limit: 1000 },
    { name: 'channels', dims: ['sessionDefaultChannelGroup'], metrics: ['sessions', 'totalUsers', 'engagementRate', 'keyEvents', 'averageSessionDuration', 'newUsers'], limit: 60 },
    { name: 'sources', dims: ['sessionSourceMedium'], metrics: ['sessions', 'totalUsers', 'engagementRate', 'keyEvents'], limit: 60 },
    { name: 'pages', dims: ['pagePath', 'pageTitle'], metrics: ['screenPageViews', 'activeUsers', 'userEngagementDuration', 'keyEvents'], limit: 120, order: 'screenPageViews' },
    { name: 'landing', dims: ['landingPage'], metrics: ['sessions', 'engagementRate', 'keyEvents', 'totalUsers', 'bounceRate'], limit: 80 },
    { name: 'devices', dims: ['deviceCategory'], metrics: ['sessions', 'totalUsers', 'engagementRate', 'keyEvents'] },
    { name: 'userTypes', dims: ['newVsReturning'], metrics: ['totalUsers', 'sessions', 'engagementRate', 'keyEvents'] },
    { name: 'events', dims: ['eventName'], metrics: ['eventCount', 'keyEvents', 'totalUsers'], limit: 80, order: 'eventCount' },
    { name: 'countries', dims: ['country'], metrics: ['totalUsers', 'sessions', 'keyEvents'], limit: 60, order: 'totalUsers' },
    { name: 'cities', dims: ['city', 'region', 'country'], metrics: ['totalUsers', 'sessions', 'keyEvents'], limit: 30, order: 'totalUsers', noCompare: true },
    { name: 'heat', dims: ['dayOfWeek', 'hour'], metrics: ['sessions'], limit: 200, noCompare: true }
  ];
}

/** Called by doGet in marketing-api.gs for action=web. */
function webAnalytics_(p) {
  if (p.report === 'youtube') {
    // YouTube analytics page (youtube-analytics.gs, a separate file in this project).
    return typeof ytAnalytics_ === 'function' ? ytAnalytics_(p)
      : { ok: true, yt: { error: 'Add the youtube-analytics.gs file to this Apps Script project.' } };
  }
  if (typeof AnalyticsData === 'undefined') {
    return { ok: true, web: { error: 'Add the "Google Analytics Data API" service in Apps Script (Services +).' } };
  }
  const days = WEB_DAYS.indexOf(+p.days) >= 0 ? +p.days : 28;
  const compare = ['prev', 'year', 'none'].indexOf(p.compare) >= 0 ? p.compare : 'prev';
  const cacheKey = 'web:' + days + ':' + compare;
  const cache = CacheService.getScriptCache();
  if (p.fresh !== '1') {
    const hit = cache.get(cacheKey);
    if (hit) return { ok: true, web: JSON.parse(hit) };
  }
  let id;
  try {
    id = webPropertyId_();
  } catch (err) {
    return { ok: true, web: { error: String((err && err.message) || err) } };
  }
  const ranges = [{ name: 'cur', startDate: days + 'daysAgo', endDate: 'yesterday' }];
  if (compare === 'prev') ranges.push({ name: 'prev', startDate: (2 * days) + 'daysAgo', endDate: (days + 1) + 'daysAgo' });
  if (compare === 'year') ranges.push({ name: 'prev', startDate: (days + 365) + 'daysAgo', endDate: '366daysAgo' });

  const defs = webReportDefs_(days);
  const reports = {};
  for (let i = 0; i < defs.length; i += 5) { // the API takes up to 5 reports per batch
    const batch = defs.slice(i, i + 5);
    try {
      const res = AnalyticsData.Properties.batchRunReports({
        requests: batch.map(function (d) { return webRequest_(d, d.noCompare ? ranges.slice(0, 1) : ranges); })
      }, 'properties/' + id);
      (res.reports || []).forEach(function (r, j) { reports[batch[j].name] = webParse_(batch[j], r); });
    } catch (err) {
      // Run them one by one, so one bad report doesn't hide the others.
      batch.forEach(function (d) {
        try {
          const r = AnalyticsData.Properties.runReport(webRequest_(d, d.noCompare ? ranges.slice(0, 1) : ranges), 'properties/' + id);
          reports[d.name] = webParse_(d, r);
        } catch (e) {
          reports[d.name] = { error: String((e && e.message) || e) };
        }
      });
    }
  }

  let live = null;
  try {
    const rt = AnalyticsData.Properties.runRealtimeReport({ metrics: [{ name: 'activeUsers' }] }, 'properties/' + id);
    live = rt.rows && rt.rows[0] ? +rt.rows[0].metricValues[0].value || 0 : 0;
  } catch (err) { /* realtime is a bonus */ }

  const tz = mktSpreadsheet_().getSpreadsheetTimeZone();
  const day = function (n) { return Utilities.formatDate(new Date(Date.now() - n * 864e5), tz, 'yyyy-MM-dd'); };
  const out = {
    property: id,
    days: days,
    compare: compare,
    range: { start: day(days), end: day(1) },
    prevRange: compare === 'prev' ? { start: day(2 * days), end: day(days + 1) }
      : compare === 'year' ? { start: day(days + 365), end: day(366) } : null,
    trendBy: days > 90 ? 'month' : 'day',
    generated: Utilities.formatDate(new Date(), tz, "yyyy-MM-dd'T'HH:mm:ss"),
    live: live,
    reports: reports
  };
  try {
    const s = JSON.stringify(out);
    if (s.length < 95000) cache.put(cacheKey, s, WEB_CACHE_MINUTES * 60);
  } catch (err) { /* too big to cache: fine */ }
  return { ok: true, web: out };
}

function webRequest_(d, ranges) {
  const req = {
    dateRanges: ranges,
    dimensions: d.dims.map(function (n) { return { name: n }; }),
    metrics: d.metrics.map(function (n) { return { name: n }; }),
    limit: d.limit || 100
  };
  if (d.dims.length) req.orderBys = [{ metric: { metricName: d.order || d.metrics[0] }, desc: true }];
  return req;
}

/** Rows as { k: [dimension values], cur: [metrics], prev: [metrics] }, merged across the two date ranges. */
function webParse_(d, r) {
  const dimNames = (r.dimensionHeaders || []).map(function (h) { return h.name; });
  const rangeAt = dimNames.indexOf('dateRange');
  const byKey = {};
  const order = [];
  (r.rows || []).forEach(function (row) {
    const dv = (row.dimensionValues || []).map(function (x) { return x.value; });
    const which = rangeAt >= 0 ? (dv[rangeAt] === 'prev' ? 'prev' : 'cur') : 'cur';
    const k = rangeAt >= 0 ? dv.filter(function (_, i) { return i !== rangeAt; }) : dv;
    const id = k.join('\u0001');
    if (!byKey[id]) { byKey[id] = { k: k }; order.push(id); }
    byKey[id][which] = (row.metricValues || []).map(function (x) { return +x.value || 0; });
  });
  return { dims: d.dims, metrics: d.metrics, rows: order.map(function (id) { return byKey[id]; }) };
}

function webPropertyId_() {
  const set = String(WEB_GA4_PROPERTY_ID).replace(/\D/g, '');
  if (set) return set;
  const props = PropertiesService.getScriptProperties();
  const saved = props.getProperty('webGa4Property');
  if (saved) return saved;
  if (typeof syncGa4Property_ !== 'function') {
    throw new Error('Set WEB_GA4_PROPERTY_ID in website-analytics.gs (Google Analytics → Admin → Property details).');
  }
  const id = syncGa4Property_();
  props.setProperty('webGa4Property', id);
  return id;
}

/**
 * Run once from the editor to check it works. The Execution log shows the
 * property and the last 28 days' sessions and users.
 */
function checkWebsiteAnalytics() {
  const res = webAnalytics_({ days: '28', compare: 'prev', fresh: '1' });
  const w = res.web;
  if (w.error) { Logger.log('Problem: ' + w.error); return; }
  Logger.log('Google Analytics property: ' + w.property);
  Object.keys(w.reports).forEach(function (name) {
    const r = w.reports[name];
    Logger.log(name + ': ' + (r.error ? 'error: ' + r.error : r.rows.length + ' rows'));
  });
  const t = w.reports.totals;
  if (t && t.rows && t.rows[0] && t.rows[0].cur) {
    Logger.log('Last 28 days: ' + t.rows[0].cur[2] + ' sessions, ' + t.rows[0].cur[0] + ' users.');
  }
  Logger.log('Visitors on the site right now: ' + (w.live == null ? 'not available' : w.live));
}
