/**
 * Kiteboarding St. Petersburg: team dashboard API (dashboard-api.gs)
 *
 * Serves the "Lesson Requests" tab of your Google Sheet to the GitHub
 * dashboard as JSON. It never edits or deletes a row on the Lesson Requests
 * tab, so the website form that writes there keeps working. The only thing
 * it does there is "Add client", which adds one new row at the bottom.
 *
 * Team notes, the "Jetski Needed" switch, the New / Repeat / Complete client
 * switch and instructor changes are saved on a separate tab, "Dashboard
 * Notes", which the script creates the first time someone saves. One row per
 * student: Request ID, Student, Jetski Needed, Notes, Updated, Updated By,
 * Client Type, Instructor, Removed, Gift Card Hours, Gift Card Used. Newest
 * notes are at the top of the Notes
 * cell. "Remove client" only sets Removed to Yes, which hides the client on
 * the dashboard; the row on Lesson Requests stays, so it can be restored.
 * An Instructor set there takes the place of the one on Lesson Requests in
 * the dashboard ("None" means no instructor yet). Gift Card Hours is how many
 * hours the student's gift card is for, and Gift Card Used how many of those
 * hours they've had; every change also leaves a line in the notes.
 *
 * Apps Script files share one global scope. Apart from doGet,
 * checkDashboard and the settings below, every global here starts with
 * "dash" or "DASH_" so nothing collides with other scripts in the project.
 * Saving goes through doGet too, so a form's own doPost is never touched.
 *
 * GET <exec url>?key=DASHBOARD_KEY returns
 *   { ok, updated, lessons: { headers: [...], rows: [{ header: value }] },
 *     team: { <request id>: { jetski, client, instructor, giftTotal, giftUsed, notes, updated, by } } }
 * GET ...&action=save&id=...&student=...&by=...[&jetski=yes|no][&client=new|repeat|complete]
 *       [&instructor=<name>|none][&removed=yes|no][&note=...]
 *       [&gift=<hours on the card, 0 removes it>][&giftused=<hours used>][&giftuse=<hours to add to used>]
 *   saves to Dashboard Notes and returns { ok, id, record }
 * GET ...&action=add&by=...&fields=<JSON { header: value }>[&stamp=<header>]
 *   adds one client as a new row at the bottom of Lesson Requests. Only
 *   headers already on the tab are filled; "stamp" names the column that
 *   gets the time it was added. Returns { ok, added: { row, name } }
 * GET ...&action=book&id=...&student=...&by=...&instructor=...&date=yyyy-MM-dd
 *       &start=HH:mm&minutes=...[&phone=...][&email=...][&lesson=...]
 *   adds the lesson to that instructor's Google Calendar (only the calendars
 *   in DASH_CALENDARS), notes it on Dashboard Notes, and returns
 *   { ok, id, record, booked: { instructor, when }, events: [...] }
 * GET ...&action=move&event=...&instructor=...&to=...&date=...&start=...&minutes=...&by=...
 * GET ...&action=unbook&event=...&instructor=...&by=...
 *   change or delete a lesson the dashboard added; return { ok, events, ... }
 * The main GET also returns calendars: [instructor names it can book on] and
 * events: upcoming lessons the dashboard added
 *   [{ event, instructor, id, student, start: 'yyyy-MM-ddTHH:mm', minutes }].
 * Only events the dashboard created (tagged DASH_TAG) can be changed here, so
 * nothing else on these calendars can be edited or deleted by the dashboard.
 */

// ---- Settings --------------------------------------------------------------

/** Shared team access key. Set it, and rotate it when someone leaves. */
const DASHBOARD_KEY = '';

/**
 * ID of your spreadsheet: the long part of its URL between /d/ and /edit.
 * Leave blank to use the spreadsheet this script is attached to.
 */
const SHEET_ID = '';

/**
 * Google Calendars the dashboard can add lessons to, one per instructor.
 * The account that deploys this script needs "Make changes to events"
 * access to each one.
 */
const DASH_CALENDARS = {
  Brad: '0ceee340ec4dce683454a4b150ca1fabc7fab4ad747dfbcd71f8fd66938ed6bd@group.calendar.google.com',
  Anthony: 'info@kiteboardingstpetersburg.com',
  Nate: 'ncc1erpf1hf6bdka7k4cp7m708@group.calendar.google.com'
};

// ---- Internals -------------------------------------------------------------

const DASH_LESSONS_TAB = 'Lesson Requests';
const DASH_NOTES_TAB = 'Dashboard Notes';
// New columns go last so tabs made before them keep their columns.
const DASH_NOTES_HEADERS = ['Request ID', 'Student', 'Jetski Needed', 'Notes', 'Updated', 'Updated By', 'Client Type', 'Instructor', 'Removed', 'Gift Card Hours', 'Gift Card Used'];
const DASH_GIFT_MAX = 500;       // most hours a gift card can hold
const DASH_NOTE_MAX = 2000;     // longest single note
const DASH_CELL_MAX = 45000;    // Sheets cells hold 50,000 characters
const DASH_TAG = 'kspDashboard'; // event tag: the request id it was booked for
const DASH_EVENT_DAYS = 120;     // how far ahead the lesson list looks

function doGet(e) {
  try {
    if (!String(DASHBOARD_KEY).trim()) {
      return dashJson_({ ok: false, error: 'DASHBOARD_KEY is not set in dashboard-api.gs' });
    }
    const key = (e && e.parameter && e.parameter.key) || '';
    if (key !== DASHBOARD_KEY) {
      return dashJson_({ ok: false, error: 'unauthorized' });
    }

    const ss = dashSpreadsheet_();
    const tz = ss.getSpreadsheetTimeZone();
    if (e.parameter.action === 'save') {
      return dashJson_(dashSave_(ss, tz, e.parameter));
    }
    if (e.parameter.action === 'add') {
      return dashJson_(dashAddClient_(ss, tz, e.parameter));
    }
    if (e.parameter.action === 'book') {
      return dashJson_(dashBook_(ss, tz, e.parameter));
    }
    if (e.parameter.action === 'move') {
      return dashJson_(dashMove_(ss, tz, e.parameter));
    }
    if (e.parameter.action === 'unbook') {
      return dashJson_(dashUnbook_(ss, tz, e.parameter));
    }
    return dashJson_({
      ok: true,
      updated: Utilities.formatDate(new Date(), tz, "yyyy-MM-dd'T'HH:mm:ss"),
      lessons: dashReadLessons_(ss, tz),
      team: dashReadTeam_(ss),
      calendars: Object.keys(DASH_CALENDARS).filter(function (n) { return String(DASH_CALENDARS[n]).trim(); }),
      events: dashEvents_()
    });
  } catch (err) {
    return dashJson_({ ok: false, error: String((err && err.message) || err) });
  }
}

/**
 * Run once from the editor (select it in the toolbar, then Run). The first
 * run asks you to authorize access. The Execution log shows what the
 * dashboard will see.
 */
function checkDashboard() {
  const ss = dashSpreadsheet_();
  const lessons = dashReadLessons_(ss, ss.getSpreadsheetTimeZone());
  Logger.log('Spreadsheet: ' + ss.getName());
  Logger.log('Lesson Requests: ' + (lessons.error ? 'ERROR: ' + lessons.error : lessons.rows.length + ' rows'));
  Logger.log(ss.getSheetByName(DASH_NOTES_TAB)
    ? DASH_NOTES_TAB + ': ' + Object.keys(dashReadTeam_(ss)).length + ' students with notes or a Jetski setting'
    : DASH_NOTES_TAB + ': not created yet. It appears the first time someone saves a note or flips Jetski Needed.');
  Object.keys(DASH_CALENDARS).forEach(function (name) {
    const id = String(DASH_CALENDARS[name]).trim();
    if (!id) return;
    const cal = CalendarApp.getCalendarById(id);
    Logger.log('Calendar for ' + name + ': ' + (!cal ? 'NOT FOUND. Check the ID and that it is shared with this account.'
      : cal.getName() + (cal.isOwnedByMe() ? '' : ' (shared with you; it needs "Make changes to events")')));
  });
  Logger.log(String(DASHBOARD_KEY).trim() ? 'Key is set.' : 'Reminder: set DASHBOARD_KEY before deploying.');
}

/** The spreadsheet set in SHEET_ID, or the one this script is attached to. */
function dashSpreadsheet_() {
  const id = String(SHEET_ID).trim();
  if (id) {
    try {
      return SpreadsheetApp.openById(id);
    } catch (err) {
      throw new Error('Could not open the spreadsheet in SHEET_ID. Check the ID, then run checkDashboard to grant access.');
    }
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('Set SHEET_ID in dashboard-api.gs');
  return ss;
}

function dashReadLessons_(ss, tz) {
  const sheet = ss.getSheetByName(DASH_LESSONS_TAB);
  if (!sheet) {
    return { headers: [], rows: [], error: 'No "' + DASH_LESSONS_TAB + '" tab in "' + ss.getName() + '". Check SHEET_ID in dashboard-api.gs' };
  }
  return dashReadSheet_(sheet, tz);
}

/** Reads a tab generically: the header row gives the keys, blank rows are skipped. */
function dashReadSheet_(sheet, tz) {
  const out = { headers: [], rows: [] };
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return out;

  const range = sheet.getRange(1, 1, lastRow, lastCol);
  const values = range.getValues();
  const display = range.getDisplayValues();

  // Columns with a header. Duplicate headers get " (2)", " (3)", ...
  const cols = [];
  const seen = {};
  values[0].forEach(function (h, i) {
    const base = String(h).trim();
    if (!base) return;
    let name = base;
    let n = 2;
    while (seen[name]) name = base + ' (' + n++ + ')';
    seen[name] = true;
    cols.push({ index: i, name: name });
  });
  out.headers = cols.map(function (c) { return c.name; });

  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    const blank = cols.every(function (c) {
      const v = row[c.index];
      return v === null || v === '' || (typeof v === 'string' && v.trim() === '');
    });
    if (blank) continue;
    const obj = {};
    cols.forEach(function (c) {
      obj[c.name] = dashCell_(row[c.index], display[r][c.index], tz);
    });
    out.rows.push(obj);
  }
  return out;
}

/** Dates become yyyy-MM-dd, or yyyy-MM-ddTHH:mm:ss when the cell has a time. */
function dashCell_(value, displayValue, tz) {
  if (Object.prototype.toString.call(value) === '[object Date]') {
    if (isNaN(value.getTime())) return '';
    const day = Utilities.formatDate(value, tz, 'yyyy-MM-dd');
    // Time-only cells (e.g. "9:00 AM") sit on Sheets' 1899-12-30 epoch;
    // show them the way the sheet does instead of as a date.
    if (day === '1899-12-30' || day === '1899-12-29') return displayValue;
    const time = Utilities.formatDate(value, tz, 'HH:mm:ss');
    return time === '00:00:00' ? day : day + 'T' + time;
  }
  if (typeof value === 'string') return value.trim();
  return value;
}

// ---- Team notes and Jetski Needed (the "Dashboard Notes" tab) ------------

/** { <request id>: { jetski: true|false|null, client: 'New'|'Repeat'|'Complete'|'', instructor: name|'None'|'', removed: true|false, giftTotal: hours|0, giftUsed: hours, notes, updated, by } } */
function dashReadTeam_(ss) {
  const out = {};
  const sheet = ss.getSheetByName(DASH_NOTES_TAB);
  if (!sheet || sheet.getLastRow() < 2) return out;
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, DASH_NOTES_HEADERS.length).getDisplayValues();
  values.forEach(function (r) {
    const id = String(r[0]).trim();
    if (!id) return;
    out[id] = dashRecord_(r);
  });
  return out;
}

/** One Dashboard Notes row (display values) as the dashboard reads it. */
function dashRecord_(r) {
  return {
    jetski: dashYesNo_(r[2]), client: dashClientType_(r[6]), instructor: dashInstructorName_(r[7]), removed: dashYesNo_(r[8]) === true,
    giftTotal: dashHours_(r[9]) || 0, giftUsed: dashHours_(r[10]) || 0, notes: r[3], updated: r[4], by: r[5]
  };
}

/** Saves one student's Jetski setting, New / Repeat / Complete, instructor, removed, gift card hours, and/or a new note. */
function dashSave_(ss, tz, p) {
  const id = dashClean_(p.id, 300);
  if (!id) return { ok: false, error: 'Missing request id.' };
  const by = dashClean_(p.by, 60);
  if (!by) return { ok: false, error: 'Enter your name before saving.' };
  const note = dashClean_(p.note, DASH_NOTE_MAX);
  const jetski = p.jetski === undefined ? null : dashYesNo_(p.jetski);
  const client = dashClientType_(p.client);
  const instructor = p.instructor === undefined ? '' : dashInstructorName_(p.instructor) || 'None';
  const removed = p.removed === undefined ? null : dashYesNo_(p.removed);
  const giftTotal = p.gift === undefined ? null : dashHours_(p.gift);
  const giftUsed = p.giftused === undefined ? null : dashHours_(p.giftused);
  const giftUse = p.giftuse === undefined ? null : dashHours_(p.giftuse);
  if ((p.gift !== undefined && giftTotal === null) || (p.giftused !== undefined && giftUsed === null) ||
      (p.giftuse !== undefined && !giftUse)) {
    return { ok: false, error: 'Type the gift card hours as a number, like 2 or 1.5.' };
  }
  const gift = giftTotal !== null || giftUsed !== null || giftUse !== null;
  if (!note && jetski === null && !client && !instructor && removed === null && !gift) return { ok: false, error: 'Nothing to save.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    let sheet = ss.getSheetByName(DASH_NOTES_TAB);
    if (!sheet) {
      sheet = ss.insertSheet(DASH_NOTES_TAB);
      sheet.getRange(1, 1, 1, DASH_NOTES_HEADERS.length).setValues([DASH_NOTES_HEADERS]).setFontWeight('bold');
      sheet.setFrozenRows(1);
      sheet.setColumnWidth(4, 420);
    }
    // A tab made before Client Type, Instructor, Removed or the gift card columns existed gets those headers added.
    [7, 8, 9, 10, 11].forEach(function (col) {
      const head = sheet.getRange(1, col);
      if (!String(head.getDisplayValue()).trim()) head.setValue(DASH_NOTES_HEADERS[col - 1]).setFontWeight('bold');
    });
    const last = sheet.getLastRow();
    const ids = last > 1 ? sheet.getRange(2, 1, last - 1, 1).getDisplayValues() : [];
    let rowNum = 0;
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]).trim() === id) { rowNum = i + 2; break; }
    }
    const range = rowNum ? sheet.getRange(rowNum, 1, 1, DASH_NOTES_HEADERS.length) : null;
    const row = range ? range.getDisplayValues()[0] : DASH_NOTES_HEADERS.map(function (h, i) { return i ? '' : id; });

    const stamp = Utilities.formatDate(new Date(), tz, 'MMM d, h:mm a');
    const student = dashClean_(p.student, 120);
    if (student) row[1] = student;
    if (jetski !== null) row[2] = jetski ? 'Yes' : 'No';
    if (client) row[6] = client;
    // An instructor change also leaves a line in the notes, so the team sees who moved the client.
    const lines = [];
    if (instructor && instructor !== (dashInstructorName_(row[7]) || '')) {
      lines.push('Instructor changed to ' + (instructor === 'None' ? 'no instructor yet' : instructor) + '.');
    }
    if (instructor) row[7] = instructor;
    if (removed !== null && removed !== (dashYesNo_(row[8]) === true)) {
      lines.push(removed ? 'Removed from the dashboard.' : 'Restored to the dashboard.');
    }
    if (removed !== null) row[8] = removed ? 'Yes' : '';
    if (gift) {
      const had = dashHours_(row[9]) || 0;
      const total = giftTotal !== null ? giftTotal : had;
      let used = giftUsed !== null ? giftUsed : (dashHours_(row[10]) || 0);
      if (giftUse !== null) {
        if (!total) return { ok: false, error: 'Add the gift card first.' };
        const left = total - used;
        if (giftUse > left) return { ok: false, error: 'Only ' + dashHoursLabel_(left) + ' left on the gift card.' };
        used += giftUse;
        lines.push('Used ' + dashHoursLabel_(giftUse) + ' of the gift card (' + (total - used) + ' of ' + dashHoursLabel_(total) + ' left).');
      } else if (!total) {
        if (had) lines.push('Gift card removed.');
        used = 0;
      } else {
        if (used > total) return { ok: false, error: 'Hours used can\'t be more than the hours on the card.' };
        if (total !== had || used !== (dashHours_(row[10]) || 0)) {
          lines.push('Gift card: ' + dashHoursLabel_(total) + (used ? ', ' + dashHoursLabel_(used) + ' used' : '') + '.');
        }
      }
      row[9] = total ? total : '';
      row[10] = total ? used : '';
    }
    if (note) lines.unshift(note);
    if (lines.length) {
      let notes = lines.map(function (x) { return stamp + ' · ' + by + ': ' + x; }).join('\n') + (row[3] ? '\n' + row[3] : '');
      if (notes.length > DASH_CELL_MAX) notes = notes.slice(0, DASH_CELL_MAX);
      row[3] = notes;
    }
    row[4] = new Date();
    row[5] = by;

    const target = range || sheet.getRange(last + 1, 1, 1, DASH_NOTES_HEADERS.length);
    target.setValues([row.map(function (v) { return v instanceof Date ? v : dashText_(v); })]).setWrap(true);
    target.getCell(1, 5).setNumberFormat('mmm d, h:mm am/pm');
    const record = dashRecord_(row.map(function (v) { return v instanceof Date ? '' : String(v); }));
    record.updated = stamp;
    record.by = by;
    return { ok: true, id: id, record: record };
  } finally {
    lock.releaseLock();
  }
}

// ---- Add a client (one new row at the bottom of Lesson Requests) ---------

function dashAddClient_(ss, tz, p) {
  const by = dashClean_(p.by, 60);
  if (!by) return { ok: false, error: 'Enter your name before adding a client.' };
  let fields;
  try { fields = JSON.parse(String(p.fields || '{}')); } catch (err) { return { ok: false, error: 'Couldn\'t read the new client.' }; }
  if (!fields || typeof fields !== 'object') return { ok: false, error: 'Couldn\'t read the new client.' };
  const sheet = ss.getSheetByName(DASH_LESSONS_TAB);
  if (!sheet) return { ok: false, error: 'No "' + DASH_LESSONS_TAB + '" tab in "' + ss.getName() + '".' };

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const lastCol = sheet.getLastColumn();
    if (lastCol < 1) return { ok: false, error: 'The ' + DASH_LESSONS_TAB + ' tab has no header row.' };
    // Same header names the dashboard reads (duplicates get " (2)", ...).
    const seen = {};
    const names = sheet.getRange(1, 1, 1, lastCol).getDisplayValues()[0].map(function (h) {
      const base = String(h).trim();
      if (!base) return '';
      let name = base;
      let n = 2;
      while (seen[name]) name = base + ' (' + n++ + ')';
      seen[name] = true;
      return name;
    });
    const row = names.map(function () { return ''; });
    let filled = false;
    Object.keys(fields).forEach(function (h) {
      const i = names.indexOf(String(h));
      const v = dashClean_(fields[h], 2000);
      if (i < 0 || !v) return;
      // A date from the date picker goes in as a real date.
      row[i] = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Utilities.parseDate(v, tz, 'yyyy-MM-dd') : dashText_(v);
      filled = true;
    });
    if (!filled) return { ok: false, error: 'Type the client\'s name.' };
    const stampCol = p.stamp ? names.indexOf(String(p.stamp)) : -1;
    if (stampCol >= 0) row[stampCol] = new Date();

    const rowNum = sheet.getLastRow() + 1;
    sheet.getRange(rowNum, 1, 1, row.length).setValues([row]);
    if (stampCol >= 0) {
      // Same look as the rows above it, if they have one.
      const above = rowNum > 2 ? sheet.getRange(rowNum - 1, stampCol + 1).getNumberFormat() : '';
      sheet.getRange(rowNum, stampCol + 1).setNumberFormat(above && above !== 'General' ? above : 'm/d/yyyy h:mm:ss');
    }
    return { ok: true, added: { row: rowNum, by: by } };
  } finally {
    lock.releaseLock();
  }
}

// ---- Add a lesson to an instructor's Google Calendar ----------------------

/** The instructor name as written in DASH_CALENDARS, or ''. */
function dashInstructor_(name) {
  const want = String(name || '').trim().toLowerCase();
  return Object.keys(DASH_CALENDARS).filter(function (n) {
    return n.toLowerCase() === want && String(DASH_CALENDARS[n]).trim();
  })[0] || '';
}

function dashCalendar_(instructor) {
  const cal = CalendarApp.getCalendarById(String(DASH_CALENDARS[instructor]).trim());
  if (!cal) throw new Error('Can\'t open ' + instructor + '\'s calendar. Share it with the account that runs the dashboard script.');
  return cal;
}

/** Start/end from the date, start time and minutes the dashboard sends. */
function dashWhen_(cal, tz, p) {
  const date = String(p.date || '');
  const time = String(p.start || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Pick a date.');
  if (!/^\d{2}:\d{2}$/.test(time)) throw new Error('Pick a start time.');
  const minutes = Math.round(Number(p.minutes));
  if (!(minutes >= 15 && minutes <= 12 * 60)) throw new Error('Pick a lesson length.');
  const calTz = cal.getTimeZone() || tz;
  const start = Utilities.parseDate(date + ' ' + time, calTz, 'yyyy-MM-dd HH:mm');
  const end = new Date(start.getTime() + minutes * 60000);
  const length = minutes % 60 ? minutes + ' min' : (minutes / 60) + (minutes === 60 ? ' hr' : ' hrs');
  const label = Utilities.formatDate(start, calTz, 'EEE, MMM d') + ' at ' + Utilities.formatDate(start, calTz, 'h:mm a');
  return { start: start, end: end, label: label, length: length };
}

/** A lesson the dashboard added, or an error for anything else. */
function dashOwnEvent_(instructor, eventId) {
  const event = dashCalendar_(instructor).getEventById(String(eventId || ''));
  if (!event || !event.getTag(DASH_TAG)) {
    throw new Error('That lesson is no longer on ' + instructor + '\'s calendar, or wasn\'t added from the dashboard. Press Refresh.');
  }
  return event;
}

/** Upcoming lessons the dashboard added, on every calendar, soonest first. */
function dashEvents_() {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const to = new Date(from.getTime() + DASH_EVENT_DAYS * 864e5);
  const out = [];
  Object.keys(DASH_CALENDARS).forEach(function (instructor) {
    if (!String(DASH_CALENDARS[instructor]).trim()) return;
    try {
      const cal = dashCalendar_(instructor);
      const calTz = cal.getTimeZone();
      cal.getEvents(from, to).forEach(function (ev) {
        const id = ev.getTag(DASH_TAG);
        if (!id) return;
        out.push({
          event: ev.getId(),
          instructor: instructor,
          id: id,
          student: String(ev.getTitle()).replace(/^Kite lesson:\s*/, ''),
          start: Utilities.formatDate(ev.getStartTime(), calTz, "yyyy-MM-dd'T'HH:mm"),
          minutes: Math.round((ev.getEndTime() - ev.getStartTime()) / 60000)
        });
      });
    } catch (err) {
      // One unreachable calendar shouldn't hide the others.
    }
  });
  out.sort(function (a, b) { return a.start < b.start ? -1 : a.start > b.start ? 1 : 0; });
  return out;
}

function dashNoteFor_(ss, tz, id, student, by, note) {
  const saved = dashSave_(ss, tz, { id: id, student: student, by: by, note: note });
  return saved.ok ? saved.record : null;
}

function dashBook_(ss, tz, p) {
  try {
    const id = dashClean_(p.id, 300);
    const by = dashClean_(p.by, 60);
    const student = dashClean_(p.student, 120);
    if (!id || !student) return { ok: false, error: 'Missing student.' };
    if (!by) return { ok: false, error: 'Enter your name before adding to the calendar.' };
    const instructor = dashInstructor_(p.instructor);
    if (!instructor) return { ok: false, error: 'Pick an instructor.' };
    const cal = dashCalendar_(instructor);
    const when = dashWhen_(cal, tz, p);

    const lesson = dashClean_(p.lesson, 120);
    const description = [
      'Student: ' + student,
      p.phone ? 'Phone: ' + dashClean_(p.phone, 40) : '',
      p.email ? 'Email: ' + dashClean_(p.email, 120) : '',
      lesson ? 'Lesson: ' + lesson : ''
    ].filter(String).join('\n') + '\n\nAdded from the team dashboard by ' + by + '.';
    cal.createEvent('Kite lesson: ' + student, when.start, when.end, { description: description }).setTag(DASH_TAG, id);

    const record = dashNoteFor_(ss, tz, id, student, by,
      'Added to ' + instructor + '\'s calendar: ' + when.label + ' (' + when.length + ').');
    return { ok: true, id: id, record: record, booked: { instructor: instructor, when: when.label }, events: dashEvents_() };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/** Changes the time, length or instructor of a lesson the dashboard added. */
function dashMove_(ss, tz, p) {
  try {
    const by = dashClean_(p.by, 60);
    if (!by) return { ok: false, error: 'Enter your name before changing a lesson.' };
    const from = dashInstructor_(p.instructor);
    const to = dashInstructor_(p.to || p.instructor);
    if (!from || !to) return { ok: false, error: 'Pick an instructor.' };
    const event = dashOwnEvent_(from, p.event);
    const id = event.getTag(DASH_TAG);
    const student = String(event.getTitle()).replace(/^Kite lesson:\s*/, '');
    const cal = dashCalendar_(to);
    const when = dashWhen_(cal, tz, p);

    if (to === from) {
      event.setTime(when.start, when.end);
    } else {
      cal.createEvent(event.getTitle(), when.start, when.end, { description: event.getDescription() }).setTag(DASH_TAG, id);
      event.deleteEvent();
    }
    const record = dashNoteFor_(ss, tz, id, student, by,
      'Lesson changed: now ' + when.label + ' (' + when.length + ') with ' + to + '.');
    return { ok: true, id: id, record: record, moved: { instructor: to, when: when.label }, events: dashEvents_() };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/** Deletes a lesson the dashboard added. */
function dashUnbook_(ss, tz, p) {
  try {
    const by = dashClean_(p.by, 60);
    if (!by) return { ok: false, error: 'Enter your name before deleting a lesson.' };
    const instructor = dashInstructor_(p.instructor);
    if (!instructor) return { ok: false, error: 'Unknown instructor.' };
    const event = dashOwnEvent_(instructor, p.event);
    const id = event.getTag(DASH_TAG);
    const student = String(event.getTitle()).replace(/^Kite lesson:\s*/, '');
    const calTz = dashCalendar_(instructor).getTimeZone() || tz;
    const label = Utilities.formatDate(event.getStartTime(), calTz, 'EEE, MMM d') + ' at ' +
      Utilities.formatDate(event.getStartTime(), calTz, 'h:mm a');
    event.deleteEvent();
    const record = dashNoteFor_(ss, tz, id, student, by, 'Lesson deleted from ' + instructor + '\'s calendar (was ' + label + ').');
    return { ok: true, id: id, record: record, events: dashEvents_() };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/** 'New', 'Repeat', 'Complete', or '' when not set. */
function dashClientType_(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'new' ? 'New' : s === 'repeat' ? 'Repeat' : s === 'complete' ? 'Complete' : '';
}

/** An instructor's name as typed, 'None' for no instructor yet, or '' when not set. */
function dashInstructorName_(v) {
  const s = dashClean_(v, 60).replace(/\s+/g, ' ');
  return /^(none|no instructor( yet)?)$/i.test(s) ? 'None' : s;
}

/** Hours as a number rounded to the quarter hour (0 to DASH_GIFT_MAX), or null if it isn't one. */
function dashHours_(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return 0;
  const n = Number(s);
  if (!isFinite(n) || n < 0 || n > DASH_GIFT_MAX) return null;
  return Math.round(n * 4) / 4;
}

function dashHoursLabel_(n) {
  return n + (n === 1 ? ' hr' : ' hrs');
}

function dashYesNo_(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'yes' || s === 'true' || s === 'y') return true;
  if (s === 'no' || s === 'false' || s === 'n') return false;
  return null;
}

/** A leading ' keeps typed text like "=..." from becoming a formula. */
function dashText_(v) {
  const s = String(v == null ? '' : v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function dashClean_(v, max) {
  return String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim().slice(0, max);
}

function dashJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
