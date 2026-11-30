/**
 * Kiteboarding St. Petersburg: YouTube analytics (youtube-analytics.gs)
 *
 * A fourth file in the marketing spreadsheet's Apps Script project, next to
 * marketing-api.gs, marketing-sync.gs and website-analytics.gs. It builds the
 * YouTube report that youtube.html shows. It only reads YouTube: nothing on
 * the channel or in the spreadsheet changes.
 *
 * Why a saved report: YouTube only shares a channel's analytics with the
 * Google account that owns it (or manages it). The channel is on a different
 * account from the one the web app runs as, so that account builds the report
 * once a day (setupYouTubeReport) and saves it in the script's properties. The
 * web app then serves the saved copy to the page.
 *
 * The page asks for it through website-analytics.gs:
 *   GET <exec url>?key=MARKETING_KEY&action=web&report=youtube&days=28
 *     days: 7, 28, 90 or 365
 *   returns { ok, yt: { channel, days, range, prevRange, trendBy, generated,
 *     uploads, retention, reports: { <name>: { cols, rows } | { error } } } | { error } }
 *
 * Needs the "YouTube Data API v3" (YouTube) and "YouTube Analytics API"
 * (YouTubeAnalytics) services, which marketing-sync.gs already uses.
 * Everything here starts with "yt" or "YT_".
 */

// ---- Settings --------------------------------------------------------------

/**
 * The channel's handle (youtube.com/@...). Leave blank to use
 * SYNC_YOUTUBE_HANDLE from marketing-sync.gs.
 */
const YT_HANDLE = '';

// ---- Internals -------------------------------------------------------------

const YT_PERIODS = [7, 28, 90, 365];
const YT_LAG_DAYS = 2;        // YouTube's numbers settle about two days late
const YT_HOUR = 7;            // daily rebuild, around 7 am in the spreadsheet's time zone
const YT_CHUNK = 6000;        // characters per saved property (the limit is 9 KB)
const YT_PREFIX = 'ytReport:';
const YT_OWNER = 'ytReportOwner';

/**
 * Run once, signed in as the Google account that owns the YouTube channel.
 * Builds the report now and then every morning.
 */
function setupYouTubeReport() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'ytBuildAll') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('ytBuildAll').timeBased().everyDays(1).atHour(YT_HOUR).create();
  PropertiesService.getScriptProperties().setProperty(YT_OWNER, ytMe_());
  Logger.log('Daily YouTube report is on for ' + ytMe_() + '. Building it now (about a minute)...');
  ytBuildAll();
}

/** Builds and saves the report for every period. Runs every morning. */
function ytBuildAll() {
  const ch = ytChannel_();
  Logger.log('Channel: ' + ch.title + ' (' + ch.subscribers + ' subscribers, ' + ch.videos + ' videos).');
  const shared = { channel: ch, uploads: [], retention: [] };
  try {
    shared.uploads = ytUploads_(ch);
    Logger.log('Latest uploads: ' + shared.uploads.length + '.');
  } catch (err) {
    Logger.log('Latest uploads: skipped. ' + ytErr_(err));
  }
  try {
    shared.retention = ytRetention_(ch);
    Logger.log('Audience retention: ' + shared.retention.length + ' videos.');
  } catch (err) {
    Logger.log('Audience retention: skipped. ' + ytErr_(err));
  }
  ytSave_('shared', shared);
  YT_PERIODS.forEach(function (days) {
    const rep = ytBuildPeriod_(ch, days);
    ytSave_('p' + days, rep);
    const bad = Object.keys(rep.reports).filter(function (k) { return rep.reports[k].error; });
    Logger.log('Last ' + days + ' days: ' + Object.keys(rep.reports).length + ' reports' +
      (bad.length ? ', problems with ' + bad.join(', ') + ' (' + rep.reports[bad[0]].error + ')' : ', all fine') + '.');
  });
  const t = ytLoad_('p28');
  const row = t && t.reports.totals && t.reports.totals.rows && t.reports.totals.rows[0];
  if (row) Logger.log('Last 28 days: ' + row[0] + ' views, ' + Math.round(row[1] / 60) + ' watch hours.');
  Logger.log('Saved. The YouTube analytics page shows it after Refresh.');
}

/** Called by website-analytics.gs for action=web&report=youtube. */
function ytAnalytics_(p) {
  const days = YT_PERIODS.indexOf(+p.days) >= 0 ? +p.days : 28;
  const shared = ytLoad_('shared');
  const rep = ytLoad_('p' + days);
  if (!shared || !rep) {
    return { ok: true, yt: { error: 'Not set up yet. Open Apps Script signed in as the Google account that owns the YouTube channel and run setupYouTubeReport.' } };
  }
  rep.channel = shared.channel;
  rep.uploads = shared.uploads;
  rep.retention = shared.retention;
  rep.owner = PropertiesService.getScriptProperties().getProperty(YT_OWNER) || '';
  return { ok: true, yt: rep };
}

// ---- Building --------------------------------------------------------------

function ytMe_() {
  return Session.getEffectiveUser().getEmail() || 'this account';
}

function ytErr_(err) {
  return String((err && err.message) || err).replace(/^API call to [^ ]+ failed with error: /, '');
}

function ytTz_() {
  try { return mktSpreadsheet_().getSpreadsheetTimeZone(); } catch (err) { return Session.getScriptTimeZone(); }
}

function ytChannel_() {
  if (typeof YouTube === 'undefined' || typeof YouTubeAnalytics === 'undefined') {
    throw new Error('Add the "YouTube Data API v3" and "YouTube Analytics API" services (Services +).');
  }
  const handle = String(YT_HANDLE || (typeof SYNC_YOUTUBE_HANDLE !== 'undefined' ? SYNC_YOUTUBE_HANDLE : '')).trim();
  const ch = (YouTube.Channels.list('id,snippet,statistics,contentDetails', handle ? { forHandle: handle } : { mine: true }).items || [])[0];
  if (!ch) throw new Error(handle ? 'No YouTube channel ' + handle + '.' : 'No YouTube channel on this Google account.');
  const thumbs = ch.snippet.thumbnails || {};
  return {
    id: ch.id,
    title: ch.snippet.title,
    handle: ch.snippet.customUrl || handle,
    thumb: (thumbs.default || thumbs.medium || {}).url || '',
    subscribers: +ch.statistics.subscriberCount || 0,
    views: +ch.statistics.viewCount || 0,
    videos: +ch.statistics.videoCount || 0,
    uploadsPlaylist: (ch.contentDetails && ch.contentDetails.relatedPlaylists && ch.contentDetails.relatedPlaylists.uploads) || ''
  };
}

function ytDay_(n, tz) {
  return Utilities.formatDate(new Date(Date.now() - n * 864e5), tz, 'yyyy-MM-dd');
}

/** One YouTube Analytics query as { cols, rows }; retries with simpler metrics if YouTube refuses a combination. */
function ytQuery_(ch, q) {
  const base = { ids: 'channel==' + ch.id, startDate: q.start, endDate: q.end, metrics: q.metrics };
  ['dimensions', 'filters', 'sort', 'maxResults'].forEach(function (k) { if (q[k] != null) base[k] = q[k]; });
  let r;
  try {
    r = YouTubeAnalytics.Reports.query(base);
  } catch (err) {
    if (!q.alt) throw err;
    base.metrics = q.alt;
    if (base.sort && q.alt.indexOf(base.sort.replace('-', '')) < 0) delete base.sort;
    r = YouTubeAnalytics.Reports.query(base);
  }
  return {
    cols: (r.columnHeaders || []).map(function (h) { return h.name; }),
    rows: (r.rows || []).map(function (row) {
      return row.map(function (v) { return typeof v === 'number' ? Math.round(v * 1000) / 1000 : v; });
    })
  };
}

/** Every report for one period, plus the period before for comparisons. */
function ytBuildPeriod_(ch, days) {
  const tz = ytTz_();
  const end = YT_LAG_DAYS, start = YT_LAG_DAYS + days - 1;
  const cur = { start: ytDay_(start, tz), end: ytDay_(end, tz) };
  const prev = { start: ytDay_(start + days, tz), end: ytDay_(end + days, tz) };
  const reports = {};
  const run = function (name, fn) {
    try { reports[name] = fn(); } catch (err) { reports[name] = { error: ytErr_(err) }; }
  };
  const totals = 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares';
  const totalsAlt = 'views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments';
  const both = function (name, q) {
    run(name, function () { return ytQuery_(ch, Object.assign({}, q, cur)); });
    run(name + 'Prev', function () { return ytQuery_(ch, Object.assign({}, q, prev)); });
  };

  both('totals', { metrics: totals, alt: totalsAlt });
  run('trend', function () { return ytTrend_(ch, prev.start, cur.start, cur.end, days > 90); });
  both('types', { dimensions: 'creatorContentType', metrics: 'views,estimatedMinutesWatched,averageViewDuration,subscribersGained,likes', alt: 'views,estimatedMinutesWatched' });
  both('traffic', { dimensions: 'insightTrafficSourceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' });
  run('search', function () {
    return ytQuery_(ch, Object.assign({ dimensions: 'insightTrafficSourceDetail', filters: 'insightTrafficSourceType==YT_SEARCH',
      metrics: 'views,estimatedMinutesWatched', sort: '-views', maxResults: 25 }, cur));
  });
  run('external', function () {
    return ytQuery_(ch, Object.assign({ dimensions: 'insightTrafficSourceDetail', filters: 'insightTrafficSourceType==EXT_URL',
      metrics: 'views,estimatedMinutesWatched', sort: '-views', maxResults: 10 }, cur));
  });
  run('videos', function () {
    const r = ytQuery_(ch, Object.assign({ dimensions: 'video', sort: '-views', maxResults: 25,
      metrics: 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,likes,comments,shares',
      alt: 'views,estimatedMinutesWatched,averageViewDuration,subscribersGained,likes' }, cur));
    r.info = ytVideoInfo_(r.rows.map(function (x) { return x[0]; }));
    return r;
  });
  run('subscribed', function () { return ytQuery_(ch, Object.assign({ dimensions: 'subscribedStatus', metrics: 'views,estimatedMinutesWatched,averageViewDuration' }, cur)); });
  run('devices', function () { return ytQuery_(ch, Object.assign({ dimensions: 'deviceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' }, cur)); });
  run('demographics', function () { return ytQuery_(ch, Object.assign({ dimensions: 'ageGroup,gender', metrics: 'viewerPercentage' }, cur)); });
  run('countries', function () {
    return ytQuery_(ch, Object.assign({ dimensions: 'country', sort: '-views', maxResults: 25,
      metrics: 'views,estimatedMinutesWatched,averageViewDuration,subscribersGained', alt: 'views,estimatedMinutesWatched' }, cur));
  });
  run('states', function () {
    return ytQuery_(ch, Object.assign({ dimensions: 'province', filters: 'country==US', sort: '-views', maxResults: 15,
      metrics: 'views,estimatedMinutesWatched' }, cur));
  });

  return {
    days: days,
    range: cur,
    prevRange: prev,
    trendBy: days > 90 ? 'month' : 'day',
    generated: Utilities.formatDate(new Date(), tz, "yyyy-MM-dd'T'HH:mm:ss"),
    reports: reports
  };
}

/** Daily numbers for both ranges, as rows [range 'c'|'p', yyyyMMdd or yyyyMM, ...metrics]. */
function ytTrend_(ch, from, curStart, to, byMonth) {
  const metrics = ['views', 'estimatedMinutesWatched', 'subscribersGained', 'subscribersLost', 'likes'];
  const r = ytQuery_(ch, { start: from, end: to, dimensions: 'day', sort: 'day', metrics: metrics.join(',') });
  const agg = {}, order = [];
  r.rows.forEach(function (row) {
    const day = String(row[0]);
    const which = day >= curStart ? 'c' : 'p';
    const k = which + '|' + (byMonth ? day.slice(0, 7) : day).replace(/-/g, '');
    if (!agg[k]) { agg[k] = metrics.map(function () { return 0; }); order.push(k); }
    for (let i = 0; i < metrics.length; i++) agg[k][i] += +row[i + 1] || 0;
  });
  return { cols: ['range', 'key'].concat(metrics), rows: order.map(function (k) { return k.split('|').concat(agg[k]); }) };
}

/** Title, publish date, length in seconds and lifetime counts for up to 50 videos. */
function ytVideoInfo_(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    if (!batch.length) continue;
    (YouTube.Videos.list('snippet,contentDetails,statistics', { id: batch.join(','), maxResults: 50 }).items || []).forEach(function (v) {
      out[v.id] = {
        t: String(v.snippet.title || '').slice(0, 120),
        d: String(v.snippet.publishedAt || '').slice(0, 10),
        s: ytSeconds_(v.contentDetails && v.contentDetails.duration),
        v: +(v.statistics && v.statistics.viewCount) || 0,
        l: +(v.statistics && v.statistics.likeCount) || 0,
        c: +(v.statistics && v.statistics.commentCount) || 0
      };
    });
  }
  return out;
}

function ytSeconds_(iso) {
  const m = String(iso || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return 0;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
}

/** The 50 newest uploads: [{ id, t, d, s, v, l, c }], newest first. */
function ytUploads_(ch) {
  if (!ch.uploadsPlaylist) return [];
  const items = YouTube.PlaylistItems.list('contentDetails', { playlistId: ch.uploadsPlaylist, maxResults: 50 }).items || [];
  const ids = items.map(function (it) { return it.contentDetails.videoId; });
  const info = ytVideoInfo_(ids);
  return ids.filter(function (id) { return info[id]; }).map(function (id) {
    const x = info[id];
    return { id: id, t: x.t, d: x.d, s: x.s, v: x.v, l: x.l, c: x.c };
  }).sort(function (a, b) { return a.d < b.d ? 1 : a.d > b.d ? -1 : 0; });
}

/** Audience retention over the last 12 months for the 6 most-watched long videos. */
function ytRetention_(ch) {
  const tz = ytTz_();
  const range = { start: ytDay_(YT_LAG_DAYS + 364, tz), end: ytDay_(YT_LAG_DAYS, tz) };
  const top = ytQuery_(ch, Object.assign({ dimensions: 'video', metrics: 'views', sort: '-views', maxResults: 25 }, range));
  const info = ytVideoInfo_(top.rows.map(function (x) { return x[0]; }));
  const picks = top.rows.filter(function (x) { return info[x[0]] && info[x[0]].s > 180; }).slice(0, 6);
  return picks.map(function (x) {
    const id = x[0];
    let r;
    try {
      r = ytQuery_(ch, Object.assign({ dimensions: 'elapsedVideoTimeRatio', filters: 'video==' + id,
        metrics: 'audienceWatchRatio,relativeRetentionPerformance', sort: 'elapsedVideoTimeRatio' }, range));
    } catch (err) {
      r = ytQuery_(ch, Object.assign({ dimensions: 'elapsedVideoTimeRatio', filters: 'video==' + id,
        metrics: 'audienceWatchRatio', sort: 'elapsedVideoTimeRatio' }, range));
    }
    return { id: id, t: info[id].t, s: info[id].s, views: x[1], cols: r.cols, pts: r.rows };
  }).filter(function (v) { return v.pts.length; });
}

// ---- Saving ----------------------------------------------------------------

function ytSave_(name, obj) {
  const props = PropertiesService.getScriptProperties();
  const s = JSON.stringify(obj);
  const n = Math.ceil(s.length / YT_CHUNK);
  const old = +props.getProperty(YT_PREFIX + name + ':n') || 0;
  const set = {};
  for (let i = 0; i < n; i++) set[YT_PREFIX + name + ':' + i] = s.slice(i * YT_CHUNK, (i + 1) * YT_CHUNK);
  set[YT_PREFIX + name + ':n'] = String(n);
  props.setProperties(set);
  for (let i = n; i < old; i++) props.deleteProperty(YT_PREFIX + name + ':' + i);
}

function ytLoad_(name) {
  const props = PropertiesService.getScriptProperties();
  const n = +props.getProperty(YT_PREFIX + name + ':n') || 0;
  if (!n) return null;
  let s = '';
  for (let i = 0; i < n; i++) s += props.getProperty(YT_PREFIX + name + ':' + i) || '';
  try { return JSON.parse(s); } catch (err) { return null; }
}
