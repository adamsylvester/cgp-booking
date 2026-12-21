// ============================================================================
// JOBBER SYNC — turns a paid online booking into real Jobber records.
//
// Paste this into the SAME Apps Script project as apps_script.gs (File > New >
// Script, name it "jobber_sync"). It shares that file's PRICING, COL, STATUS
// and sheet helpers.
//
// THE SCHEDULER DECIDES WHEN (booking_slots in Supabase since 2026-10-22;
// Calendly before that). This script never decides what's available — it
// mirrors whatever slot the customer picked onto the Jobber calendar.
//
// Two stages, in the order the money moves:
//
//   1. pushBookingToJobber_(lead, row)   fires the moment the deposit lands.
//      Creates: Client (+ Property). NO Quote when they already picked a time
//      (Adam, 2026-11-18): the Job in step 2 is the only record. A Quote is
//      made only when they paid with no time on the calendar, to hold the
//      price in Jobber until the office sets one.
//
//   2. scheduleBookingInJobber_   creates the Job with the visit at the time
//      they picked (deposit recorded as a pinned note, since Jobber's API
//      cannot post a payment).
//
// SETUP — Script Properties (Project Settings > Script properties):
//   JOBBER_TOKEN_STORE_URL     same /exec URL the dashboard uses
//   JOBBER_TOKEN_STORE_SECRET  same shared secret
// Both values are already in ~/projects/jobber-dashboard/.env.
//
// The Jobber app ALSO needs write scopes (Developer Center > your app >
// Scopes). Read-only will fail with "hidden due to permissions".
// ============================================================================

const JOBBER_GRAPHQL_URL = 'https://api.getjobber.com/api/graphql';
const JOBBER_API_VERSION = '2025-01-20';

// ===== Online-booking markers =====
// The admin should be able to tell at a glance — from any list, the calendar,
// or the client page — that a record came through the booking site
// rather than being entered by the team. The prefix leads every title; the tag
// shows as a chip on the client and is filterable in client lists.
const JOBBER_TITLE_PREFIX = '📅 ONLINE - ';
const JOBBER_CLIENT_TAG = '📅 Online Booking';

// ===== Scheduling config =====
// Calendly decides WHEN. These only fill gaps Calendly doesn't tell us.
const SCHED = {
  jobMinutes: 90,           // job length, used only if Calendly sends no end time
  arrivalWindowMinutes: 60, // fallback only: the Jobber arrival window = the block the customer picked (2026-11-04)
  timeZone: 'America/New_York',
};

// ===== Real Jobber Products & Services =====
// Online bookings must land as the SAME line items the team builds by hand, so
// they report identically. Each entry is a live Product/Service in the account
// — passing productOrServiceId links the line to that record instead of
// inventing a one-off name. Names are kept here only so the quote still reads
// correctly if a service is ever renamed or archived in Jobber.
const JOBBER_SERVICES = {
  cleaning: {
    id: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvOTM0MDczNA==',
    name: 'Single Gutter Cleaning',
  },
  gutterSeal: {
    id: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvMTc1ODUxOTc=',
    name: 'Gutter Seal',
  },
  // Retired upsell (through Oct 31, 2026); kept so old rows re-sync faithfully.
  touchUps: {
    id: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNDY0OTMxOTE=',
    name: 'Touch Ups Until October 31, 2026.',
  },
  protectionPlan: {
    id: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNDM4NDQxNjE=',
    name: '\uD83C\uDF1F Complete Gutter Protection Plan - 2 years of service / 4 cleanings - Most Popular! \uD83C\uDFC6',
  },
  freeCleaning: {
    id: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNDQzODQ2OTI=',
    name: 'Free Cleaning Applied',
  },
  tripFee: {
    id: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTE1MzE4MTY=',
    name: 'Trip Fee',
  },
};

// The Gutter Protection Plan is priced as 4 cleanings with 1 credited back,
// which is how Todd builds it by hand — and it nets to the funnel's 3x price.
const GPP_CLEANINGS = 4;
const GPP_FREE_CLEANINGS = 1;

// Every saved Product/Service in the account is flagged taxable, but the funnel
// has always written non-taxable lines and Square charged the customer the
// pre-tax total. Flipping this to true would add tax on top and the Jobber
// total would no longer match what was collected — so it stays false until the
// online prices are meant to be tax-inclusive.
const JOBBER_LINE_TAXABLE = false;

// Jobber user IDs every new online-booking CLEANING job is assigned to.
// Adam, 2026-10-28: "these should be assigned to GC1, not left unassigned!"
// GC1 is the new-gutter-cleaning lane account; the office moves the visit to
// a real crew from there, the same as every other first-time cleaning.
const JOBBER_ASSIGN_USER_IDS = [
  'Z2lkOi8vSm9iYmVyL1VzZXIvMTc2ODU2Mw==',   // GC1
];
// Adam, 2026-12-18: online booking reads BOTH cleaning calendars. A time is
// offered when GC1 or GC2 is open, booking_claim writes the open one on the
// hold (booking_holds.lane, GC1 first), and the job goes on that lane. A hold
// with no lane (older rows, assessments) keeps the list above.
const JOBBER_LANE_USER_IDS = {
  GC1: 'Z2lkOi8vSm9iYmVyL1VzZXIvMTc2ODU2Mw==',
  GC2: 'Z2lkOi8vSm9iYmVyL1VzZXIvMTc5MDk5NA==',
};
function jobberAssignIds_(lane) {
  var id = JOBBER_LANE_USER_IDS[String(lane || '')];
  if (id) return [id];
  return JOBBER_ASSIGN_USER_IDS.length ? JOBBER_ASSIGN_USER_IDS : null;
}

// Every online assessment lands assigned to the Assessments lane account and
// Todd (Adam, 2026-10-27), the way the office assigns them by hand, so Todd
// sees it on his calendar without anyone touching the request. Jobber has two
// "Todd Miller" users; ...ODE1MzI3 is the active one (...ODE0NzAz is deactivated).
const JOBBER_ASSESSMENT_ASSIGN_IDS = [
  'Z2lkOi8vSm9iYmVyL1VzZXIvMTgxNzM5Mw==',   // Assessments
  'Z2lkOi8vSm9iYmVyL1VzZXIvODE1MzI3',       // Todd Miller
];

// ===== Extra sheet columns (added by setupJobberColumns) =====
const JCOL = {
  CLIENT: 23, REQUEST: 24, QUOTE: 25, JOB: 26, VISIT_AT: 27, SYNC: 28,
  HOLD: 29,   // booking_holds id when they picked a time before paying (2026-10-22)
};
const JOBBER_LAST_COL = 29;

// ===========================================================================
// TOKEN + TRANSPORT
// ===========================================================================

// Everything Jobber-related stays asleep until both Script Properties exist,
// so pasting this file in before you've set them up can't break checkout or
// spam you with failure emails.
function jobberSyncEnabled_() {
  var props = PropertiesService.getScriptProperties();
  return !!(props.getProperty('JOBBER_TOKEN_STORE_URL') &&
            props.getProperty('JOBBER_TOKEN_STORE_SECRET'));
}

// The token service (a separate Apps Script web app) is the single owner of
// the refresh-token chain — we only ever ask it for the current access token.
// Cached for 30 minutes so a busy minute-trigger doesn't hammer it.
function jobberToken_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('jobber_access_token');
  if (hit) return hit;

  var url = PropertiesService.getScriptProperties().getProperty('JOBBER_TOKEN_STORE_URL');
  var secret = PropertiesService.getScriptProperties().getProperty('JOBBER_TOKEN_STORE_SECRET');
  if (!url || !secret) {
    throw new Error('Set JOBBER_TOKEN_STORE_URL and JOBBER_TOKEN_STORE_SECRET in Script Properties.');
  }

  var resp = UrlFetchApp.fetch(url + '?secret=' + encodeURIComponent(secret), { muteHttpExceptions: true });
  var body = JSON.parse(resp.getContentText());
  if (!body.ok) throw new Error('Token service error: ' + (body.error || resp.getContentText()));
  var access = (body.tokens || {}).access_token;
  if (!access) throw new Error('Token service returned no access_token.');

  cache.put('jobber_access_token', access, 1800);
  return access;
}

// One GraphQL call. Retries once on a throttle, and once on an expired token.
function jobberGql_(query, variables) {
  for (var attempt = 0; attempt < 3; attempt++) {
    var resp = UrlFetchApp.fetch(JOBBER_GRAPHQL_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + jobberToken_(),
        'X-JOBBER-GRAPHQL-VERSION': JOBBER_API_VERSION,
      },
      payload: JSON.stringify({ query: query, variables: variables || {} }),
      muteHttpExceptions: true,
    });

    var code = resp.getResponseCode();
    var body = JSON.parse(resp.getContentText() || '{}');

    // 401 = the cached access token went stale. Drop it and let the next loop
    // fetch a fresh one from the token service.
    if (code === 401) {
      CacheService.getScriptCache().remove('jobber_access_token');
      continue;
    }

    if (body.errors) {
      var msg = JSON.stringify(body.errors);
      if (msg.indexOf('THROTTLED') !== -1) {
        Utilities.sleep(2000 * (attempt + 1));
        continue;
      }
      if (msg.indexOf('hidden due to permissions') !== -1) {
        throw new Error('Jobber write scopes are not enabled on the app yet — ' +
                        'add them in the Developer Center and re-authorize. (' + msg + ')');
      }
      throw new Error('Jobber GraphQL error: ' + msg);
    }
    return body.data;
  }
  throw new Error('Jobber call failed after retries.');
}

// Mutations return userErrors instead of throwing. Surface them loudly.
function jobberCheckErrors_(payload, label) {
  var errs = (payload && payload.userErrors) || [];
  if (errs.length) {
    throw new Error(label + ' failed: ' + errs.map(function (e) {
      return (e.path ? e.path.join('.') + ': ' : '') + e.message;
    }).join('; '));
  }
  return payload;
}

// ===========================================================================
// STAGE 1 — paid deposit becomes a Client (no Request since 2026-11-17, no
//           Quote since 2026-11-18 unless they paid without picking a time)
// ===========================================================================

// Called from checkPendingPayments the instant a row flips to PAID.
// Safe to re-run: every step checks the sheet for an ID it already wrote.
// jobIsNext = the caller creates the Job right after this, so skip the quote.
function pushBookingToJobber_(lead, sheetRow, receiptUrl, jobIsNext) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];

  // One run at a time — the payment checker fires every minute and we never
  // want two runs racing to create the same client.
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;

  try {
    var ids = {
      clientId: String(sheet.getRange(sheetRow, JCOL.CLIENT).getValue() || ''),
      requestId: String(sheet.getRange(sheetRow, JCOL.REQUEST).getValue() || ''),
      quoteId: String(sheet.getRange(sheetRow, JCOL.QUOTE).getValue() || ''),
    };

    if (!ids.clientId) {
      var made = jobberEnsureClient_(lead);
      ids.clientId = made.clientId;
      ids.propertyId = made.propertyId;
      sheet.getRange(sheetRow, JCOL.CLIENT).setValue(ids.clientId + '|' + made.propertyId);
    }

    var parts = ids.clientId.split('|');
    var clientId = parts[0];
    var propertyId = parts[1] || ids.propertyId;

    // No Request for a paid online cleaning (Adam, 2026-11-17: "we shouldn't").
    // ids.requestId is only ever filled on rows from before this change.
    // Assessments still get a Request: in Jobber an assessment lives on one.
    //
    // No Quote either when they picked a time before paying (Adam, 2026-11-18:
    // "skip the Quote and just create a Job"): the Job follows in a moment
    // and nobody has to approve anything. Only a booking paid with NO time
    // picked gets a Quote, so the price sits in Jobber until a date is set.
    var hasHold = !!String(sheet.getRange(sheetRow, JCOL.HOLD).getValue() || '');
    if (hasHold || jobIsNext) {
      sheet.getRange(sheetRow, JCOL.SYNC).setValue('✅ Client in Jobber — job next');
    } else {
      if (!ids.quoteId) {
        ids.quoteId = jobberCreateQuote_(clientId, propertyId, ids.requestId, lead, receiptUrl);
        sheet.getRange(sheetRow, JCOL.QUOTE).setValue(ids.quoteId);
      }
      sheet.getRange(sheetRow, JCOL.SYNC).setValue('✅ In Jobber — awaiting date');
    }
  } catch (err) {
    // Never let a Jobber problem break the payment pipeline. The row keeps its
    // PAID status and the error is visible in the sheet.
    sheet.getRange(sheetRow, JCOL.SYNC).setValue('⚠️ ' + String(err).slice(0, 400));
    jobberNotifyFailure_(lead, err, 'creating the client');
  } finally {
    // Another run only sees these IDs once they are flushed.
    try { SpreadsheetApp.flush(); } catch (e) { /* still release */ }
    lock.releaseLock();
  }
}

// Finds an existing client by email (then phone) so repeat customers don't get
// duplicated. Returns {clientId, propertyId}.
function jobberEnsureClient_(lead) {
  var email = String(lead.email || '').trim();
  var phone = String(lead.phone || '').trim();

  var found = null;
  if (email) found = jobberFindClient_(email, 'PRIMARY_EMAIL');
  if (!found && email) found = jobberFindClient_(email, 'EMAILS');
  if (!found && phone) found = jobberFindClient_(phone, 'PHONES');

  if (found) {
    if (!lead.skipBookingTag) jobberTagClient_(found.id);
    return {
      clientId: found.id,
      propertyId: jobberEnsureProperty_(found, lead),
    };
  }

  // Email and phone found nobody. A repeat customer with a new email would
  // become a second client here, and Jobber's CompanyCam link would then open
  // a second project at the same house. So look the ADDRESS up too: same
  // house + same last name = the same person, reuse them. Same house with a
  // different name (sold, new property manager) stays a new client and the
  // office gets a "possible duplicate" email to decide.
  var atAddress = [];
  try { atAddress = jobberFindByAddress_(lead); } catch (err) {
    Logger.log('Address lookup failed (booking unaffected): ' + err);
  }
  var same = null;
  for (var a = 0; a < atAddress.length; a++) {
    if (!atAddress[a].archived && jobberSameLastName_(lead.name, atAddress[a].lastName)) { same = atAddress[a]; break; }
  }
  if (same) {
    if (!lead.skipBookingTag) jobberTagClient_(same.clientId);
    jobberAddressMatchEmail_(lead, atAddress, same, null);
    return { clientId: same.clientId, propertyId: same.propertyId };
  }

  // New client — the property rides along in the same mutation.
  var names = jobberSplitName_(lead.name);
  var create = function (sms) {
    var data = jobberGql_(
      'mutation($input: ClientCreateInput!) {' +
      '  clientCreate(input: $input) {' +
      '    client { id jobberWebUri clientProperties(first: 5) { nodes { id address { street } } } }' +
      '    userErrors { message path }' +
      '  }' +
      '}',
      {
        input: {
          firstName: names.first,
          lastName: names.last,
          emails: email ? [{ description: 'MAIN', address: email, primary: true }] : [],
          phones: phone ? [{ description: 'MOBILE', number: phone, primary: true, smsAllowed: sms }] : [],
          properties: [{ address: jobberAddress_(lead) }],
          sourceAttribution: { sourceText: lead.sourceText || 'Online booking (book.cvillegutterpros.com)' },
          receivesReminders: true,
          receivesReviewRequests: true,
        },
      }
    );
    return jobberCheckErrors_(data.clientCreate, 'clientCreate');
  };
  var payload;
  try {
    payload = create(true);
  } catch (err) {
    // Jobber refuses a number it cannot text (a landline, a foreign number:
    // 2026-10-24 a +234 number killed the whole booking). The client still
    // belongs in Jobber, just without the text toggle.
    if (!/cannot receive text/i.test(String(err))) throw err;
    payload = create(false);
  }
  var client = payload.client;
  var props = (client.clientProperties && client.clientProperties.nodes) || [];
  if (!props.length) throw new Error('Client created but no property came back.');

  if (!lead.skipBookingTag) jobberTagClient_(client.id);
  if (atAddress.length) jobberAddressMatchEmail_(lead, atAddress, null, client.jobberWebUri);
  return { clientId: client.id, propertyId: props[0].id };
}

// --- Address lookup (2026-11-10) -------------------------------------------
// House number + street name with the suffix dropped and the compass word
// shortened, so "635 W Main Street" and "635 West Main St" are the same house
// (and 123 North Main is never 123 South Main).
const JOBBER_ADDR_SKIP = { street: 1, st: 1, road: 1, rd: 1, drive: 1, dr: 1,
  lane: 1, ln: 1, avenue: 1, ave: 1, court: 1, ct: 1, circle: 1, cir: 1,
  place: 1, pl: 1, trail: 1, trl: 1, boulevard: 1, blvd: 1, highway: 1,
  hwy: 1, way: 1, terrace: 1, ter: 1, run: 1, parkway: 1, pkwy: 1 };
const JOBBER_ADDR_COMPASS = { north: 'n', south: 's', east: 'e', west: 'w' };

function jobberAddrParts_(street) {
  var s = String(street || '').toLowerCase().split(/[,\n]/)[0]
            .replace(/\b(apt|unit|suite|ste|#).*$/, '')
            .replace(/[^a-z0-9 ]+/g, ' ').replace(/ +/g, ' ').trim();
  var parts = s.split(' ');
  if (!/^\d+$/.test(parts[0] || '')) return null;
  var words = parts.slice(1).filter(function (w) { return !JOBBER_ADDR_SKIP[w]; })
                   .map(function (w) { return JOBBER_ADDR_COMPASS[w] || w; });
  // A street that is ONLY a suffix word ("12 Run Rd") keeps its words.
  if (!words.length) words = parts.slice(1);
  if (!words.length) return null;
  // Search Jobber on the first real word, not on a lone "w".
  var real = words.filter(function (w) { return w.length > 1; });
  return { num: parts[0], name: words.join(' '), first: real[0] || words[0] };
}

// Every Jobber property at the booking's address, with who owns it.
function jobberFindByAddress_(lead) {
  var want = jobberAddrParts_(lead.address);
  if (!want) return [];
  var zip = String(lead.zip || '').replace(/\D/g, '').slice(0, 5);
  var data = jobberGql_(
    'query($term: String!) {' +
    '  properties(first: 25, searchTerm: $term) {' +
    '    nodes {' +
    '      id address { street city postalCode }' +
    '      client { id firstName lastName companyName isArchived jobberWebUri }' +
    '    }' +
    '  }' +
    '}',
    { term: want.num + ' ' + want.first }
  );
  var nodes = (data.properties && data.properties.nodes) || [];
  var out = [];
  nodes.forEach(function (n) {
    var addr = n.address || {};
    var got = jobberAddrParts_(addr.street);
    if (!got || !n.client || got.num !== want.num || got.name !== want.name) return;
    var theirZip = String(addr.postalCode || '').replace(/\D/g, '').slice(0, 5);
    if (zip && theirZip && zip !== theirZip) return;
    out.push({
      clientId: n.client.id, propertyId: n.id,
      firstName: n.client.firstName || '', lastName: n.client.lastName || '',
      company: n.client.companyName || '', archived: !!n.client.isArchived,
      uri: n.client.jobberWebUri || '', street: addr.street || '',
    });
  });
  return out;
}

// "Mary Smith-Jones" books; the client on file is "Smith" -> same person.
function jobberSameLastName_(fullName, clientLast) {
  var norm = function (s) { return String(s || '').toLowerCase().replace(/[^a-z \-]/g, '').split(/[ \-]+/).filter(String); };
  var words = String(fullName || '').trim().split(/\s+/);
  if (words.length < 2) return false;          // one word typed: not enough to go on
  var theirs = norm(clientLast);
  // Either half of a hyphenated last name counts.
  return norm(words[words.length - 1]).some(function (w) { return w.length > 1 && theirs.indexOf(w) !== -1; });
}

// Tells the office what the address lookup did. `same` = the client the
// booking was put on; otherwise a new client was made (newUri) and the
// people already at that address are listed so someone can merge or leave it.
function jobberAddressMatchEmail_(lead, atAddress, same, newUri) {
  try {
    var who = function (c) {
      var label = [c.firstName, c.lastName].join(' ').trim() || c.company || 'Client';
      if (c.company && label !== c.company) label += ' (' + c.company + ')';
      return '<li style="margin:0 0 6px;"><a href="' + escapeHtml(c.uri) + '">' + escapeHtml(label) + '</a> at ' +
             escapeHtml(c.street) + (c.archived ? ' (archived)' : '') + '</li>';
    };
    var body = same
      ? statusBanner('#1d4ed8', 'Online booking added to an existing client (same address, same last name).') +
        '<p style="margin:0 0 12px;line-height:1.5;">They booked with an email and phone that are not on the Jobber client. ' +
        'Add them to the client if they should get reminders there.</p><ul style="padding-left:18px;">' + who(same) + '</ul>'
      : statusBanner('#d97706', 'Possible duplicate: this address already belongs to another client in Jobber.') +
        '<p style="margin:0 0 12px;line-height:1.5;">The last name is different, so a new client was made' +
        (newUri ? ' (<a href="' + escapeHtml(newUri) + '">open it</a>)' : '') + '. ' +
        'If it is the same household, merge them in Jobber. If the house changed hands, nothing to do.</p>' +
        '<p style="margin:0 0 6px;">Already at this address:</p><ul style="padding-left:18px;">' + atAddress.map(who).join('') + '</ul>';
    MailApp.sendEmail({
      to: NOTIFICATION_EMAIL,
      subject: (same ? 'Online booking matched by address: ' : 'Possible duplicate client: ') + (lead.name || 'booking'),
      htmlBody: emailShell(body +
        '<p style="margin:14px 0 6px;">This booking:</p><table style="border-collapse:collapse;width:100%;">' +
        contactRows(lead.name, lead.phone, lead.email, lead.address) + '</table>'),
      from: FROM_ADDRESS,
      name: FROM_NAME,
    });
  } catch (e) { Logger.log('Address match email failed (booking unaffected): ' + e); }
}

// Read-only check from the editor: what would the address lookup do?
function testAddressLookup() {
  [['Peter Castiglione', '1516 Chesapeake St, Charlottesville, VA', '22902'],
   ['Jane Newowner', '1516 Chesapeake Street', '22902'],
   ['Nobody Here', '999999 Nowhere Rd', '22901']].forEach(function (t) {
    var hits = jobberFindByAddress_({ address: t[1], zip: t[2] });
    var same = hits.filter(function (h) { return !h.archived && jobberSameLastName_(t[0], h.lastName); })[0];
    Logger.log(t[0] + ' @ ' + t[1] + ' -> ' + hits.length + ' at address, ' +
               (same ? 'REUSE ' + same.firstName + ' ' + same.lastName : hits.length ? 'NEW + duplicate email' : 'NEW'));
  });
}

// Puts the Calendly chip on the client. Best-effort: a tagging hiccup must
// never block the booking itself. Re-adding an existing tag is a no-op.
function jobberTagClient_(clientId) {
  try {
    jobberGql_(
      'mutation($id: EncodedId!, $input: ClientEditInput!) {' +
      '  clientEdit(clientId: $id, input: $input) { userErrors { message } }' +
      '}',
      { id: clientId, input: { tagsToAdd: [JOBBER_CLIENT_TAG] } }
    );
  } catch (err) {
    Logger.log('Client tag failed (booking unaffected): ' + err);
  }
}

function jobberFindClient_(term, field) {
  var data = jobberGql_(
    'query($term: String!, $fields: [ClientSearchField!]) {' +
    '  clients(first: 5, searchTerm: $term, searchFields: $fields, filter: { isArchived: false }) {' +
    '    nodes {' +
    '      id firstName lastName' +
    '      clientProperties(first: 20) { nodes { id address { street } } }' +
    '    }' +
    '  }' +
    '}',
    { term: term, fields: [field] }
  );
  var nodes = (data.clients && data.clients.nodes) || [];
  return nodes.length ? nodes[0] : null;
}

// Reuses a matching property on an existing client, or adds the new address.
function jobberEnsureProperty_(client, lead) {
  // Compare just the street line ("123 Main St"), since Jobber's `street` and
  // the customer's typed address agree on that but not on city/state/ZIP.
  var wanted = jobberNormalizeStreet_(String(lead.address || '').split(',')[0]);
  var nodes = (client.clientProperties && client.clientProperties.nodes) || [];

  for (var i = 0; i < nodes.length; i++) {
    var street = jobberNormalizeStreet_((nodes[i].address && nodes[i].address.street) || '');
    if (!wanted || !street) continue;
    // Either may be the longer string, so accept a match in either direction.
    if (street.indexOf(wanted) === 0 || wanted.indexOf(street) === 0) return nodes[i].id;
  }

  var data = jobberGql_(
    'mutation($clientId: EncodedId!, $input: PropertyCreateInput!) {' +
    '  propertyCreate(clientId: $clientId, input: $input) {' +
    '    properties { id }' +
    '    userErrors { message path }' +
    '  }' +
    '}',
    { clientId: client.id, input: { properties: [{ address: jobberAddress_(lead) }] } }
  );

  var payload = jobberCheckErrors_(data.propertyCreate, 'propertyCreate');
  var made = payload.properties || [];
  if (!made.length) throw new Error('propertyCreate returned no property.');
  return made[0].id;
}

function jobberCreateQuote_(clientId, propertyId, requestId, lead, receiptUrl) {
  var deposit = Number(lead.deposit || 0);

  var data = jobberGql_(
    'mutation($attributes: QuoteCreateAttributes!) {' +
    '  quoteCreate(attributes: $attributes) { quote { id quoteNumber } userErrors { message path } }' +
    '}',
    {
      attributes: {
        clientId: clientId,
        propertyId: propertyId,
        requestId: requestId || null,
        title: jobberJobTitle_(lead),
        lineItems: jobberLineItems_(lead),
        // Records the deposit AMOUNT that was owed. Jobber's API has no way to
        // mark it collected — that's what the note below is for.
        deposit: deposit > 0 ? { rate: deposit, type: 'Unit' } : null,
        transitionQuoteTo: 'AWAITING_RESPONSE',
        notes: [{ message: jobberDepositNote_(lead, receiptUrl) }],
      },
    }
  );
  return jobberCheckErrors_(data.quoteCreate, 'quoteCreate').quote.id;
}

// A paid booking that ended up with no time on the calendar (their picked
// time was lost while they paid) still needs its price in Jobber. Makes the
// Quote the row skipped in stage 1. Never throws: the office is emailed either
// way. Returns true when a quote is there.
function jobberHoldingQuote_(sheetRow, lead, receiptUrl) {
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    if (String(sheet.getRange(sheetRow, JCOL.QUOTE).getValue() || '')) return true;
    var clientCell = String(sheet.getRange(sheetRow, JCOL.CLIENT).getValue() || '').split('|');
    if (!clientCell[0]) return false;
    var quoteId = jobberCreateQuote_(clientCell[0], clientCell[1], '', lead, receiptUrl);
    sheet.getRange(sheetRow, JCOL.QUOTE).setValue(quoteId);
    SpreadsheetApp.flush();
    return true;
  } catch (err) {
    Logger.log('Holding quote failed: ' + err);
    return false;
  }
}

// ===========================================================================
// STAGE 2 — the customer picks a date, so the Job goes on the calendar
// ===========================================================================

// startISO/endISO come straight from the Calendly slot the customer picked,
// e.g. "2026-08-14T13:00:00.000000Z". Calendly is the source of truth for
// timing — we just mirror it onto the Jobber calendar.
function scheduleBookingInJobber_(sheetRow, startISO, endISO, receiptUrl, lane) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('Busy — try again in a moment.');

  try {
    var existingJob = String(sheet.getRange(sheetRow, JCOL.JOB).getValue() || '');
    if (existingJob) return existingJob;   // already scheduled; never double-book

    var clientCell = String(sheet.getRange(sheetRow, JCOL.CLIENT).getValue() || '');
    if (!clientCell) throw new Error('This booking has no Jobber client yet.');
    var propertyId = clientCell.split('|')[1];
    var requestId = String(sheet.getRange(sheetRow, JCOL.REQUEST).getValue() || '');
    var quoteId = String(sheet.getRange(sheetRow, JCOL.QUOTE).getValue() || '');

    var vals = sheet.getRange(sheetRow, 1, 1, LAST_COL).getValues()[0];
    var lead = rowToLead(vals);

    var start = new Date(startISO);
    if (isNaN(start)) throw new Error('Bad start time: ' + startISO);
    // Trust Calendly's end time; fall back to the default job length only if
    // it's missing or nonsensical.
    var end = endISO ? new Date(endISO) : null;
    if (!end || isNaN(end) || end <= start) {
      end = new Date(start.getTime() + SCHED.jobMinutes * 60000);
    }
    var tz = SCHED.timeZone;
    // "Make it recurring?" bookings become ONE repeating Jobber job (Adam,
    // 2026-12-18), set up the way the office builds them by hand: every 6
    // months, 10 years, each visit invoiced by itself.
    var recurring = jobberPlanCode_(lead.plan) === 'recurring';
    var depositLine = Number(lead.deposit || 0) > 0
      ? '\n' + (recurring ? 'First visit only (' + Utilities.formatDate(start, tz, 'EEE MMM d') + '): ' : '') + ONLINE_DEPOSIT_APPLIED
      : '';

    var attributes = {
      propertyId: propertyId,
      requestId: requestId || null,
      quoteId: quoteId || null,
      title: jobberJobTitle_(lead, start),
      // The crew reads this on the visit, so it also says the deposit is handled.
      instructions: jobberDetailsNote_(lead, recurring) + depositLine + '\n' + (recurring ? ONLINE_RECURRING_CLOSE_NOTE : ONLINE_CLOSE_NOTE),
      lineItems: jobberLineItems_(lead).map(function (li) {
        return {
          productOrServiceId: li.productOrServiceId || null,
          name: li.name, description: li.description, quantity: li.quantity,
          unitPrice: li.unitPrice, taxable: li.taxable,
          saveToProductsAndServices: false,
        };
      }),
      scheduling: {
        createVisits: true,
        notifyTeam: true,
        startTime: Utilities.formatDate(start, tz, "HH:mm:ss"),
        endTime: Utilities.formatDate(end, tz, "HH:mm:ss"),
        assignedTo: jobberAssignIds_(lane),
        visitConfirmationStatus: true,
        recurrence: recurring ? jobberRecurrenceRule_(start) : null,
      },
      timeframe: {
        startAt: Utilities.formatDate(start, tz, 'yyyy-MM-dd'),
        durationUnits: recurring ? 'YEARS' : 'DAYS',
        durationValue: recurring ? ONLINE_RECURRING_YEARS : 1,
      },
      // One-off jobs are one fixed price. A repeating job must be VISIT_BASED:
      // the line items are the price of EACH visit, and the portal only counts
      // a job once across its visits when it is not VISIT_BASED.
      // The Gutter Protection Plan is still a one-off job here.
      invoicing: recurring
        ? { invoicingType: 'VISIT_BASED', invoicingSchedule: 'PER_VISIT' }
        : { invoicingType: 'FIXED_PRICE', invoicingSchedule: 'ON_COMPLETION' },
      // The customer was promised "we arrive any time between start and end",
      // so Jobber's arrival window IS that block (Adam, 2026-11-04).
      arrivalWindow: { durationInMinutes: Math.max(15, Math.round((end - start) / 60000)) || SCHED.arrivalWindowMinutes },
      allowReviewRequest: true,
      notes: [{ message: jobberDepositNote_(lead, receiptUrl, recurring), pinned: true }],
    };

    var data = jobberGql_(
      'mutation($input: JobCreateAttributes!) {' +
      '  jobCreate(input: $input) { job { id jobNumber } userErrors { message path } }' +
      '}',
      { input: attributes }
    );

    var job = jobberCheckErrors_(data.jobCreate, 'jobCreate').job;
    sheet.getRange(sheetRow, JCOL.JOB).setValue(job.id);
    sheet.getRange(sheetRow, JCOL.VISIT_AT).setValue(start);
    sheet.getRange(sheetRow, JCOL.SYNC).setValue('✅ Scheduled — job #' + job.jobNumber);
    return job.id;
  } catch (err) {
    sheet.getRange(sheetRow, JCOL.SYNC).setValue('⚠️ schedule: ' + String(err).slice(0, 400));
    throw err;
  } finally {
    try { SpreadsheetApp.flush(); } catch (e) { /* still release */ }
    lock.releaseLock();
  }
}

// ===========================================================================
// DAILY SWEEP — paid bookings whose quote is still "Awaiting response"
// ===========================================================================
// Since 2026-11-18 only bookings paid WITHOUT a time on the calendar get a
// quote at all, so this now mostly means "paid, still no date".
//
// A paid booking's quote SHOULD read Approved. Jobber's GraphQL API cannot set
// that: there is no approve/accept/transition mutation, `quoteEdit` has no
// status field, and `transitionQuoteTo` accepts only AWAITING_RESPONSE at
// create time (verified against API versions 2025-01-20 and 2025-04-16, the
// only two that exist). So approval has to be a human click — either the
// office in Jobber, or the customer in their Client Hub.
//
// This ran real: quote #11145 (2026-08-24) — customer paid, quote sat in
// Awaiting response.
//
// Runs from checkPendingPayments but does real work once a day. It asks Jobber
// for each paid quote's actual status and emails the office only the ones
// still sitting in Awaiting response, with a one-click link to each.
function jobberDailyStuckSweep_() {
  if (!jobberSyncEnabled_()) return;
  var props = PropertiesService.getScriptProperties();
  var today = Utilities.formatDate(new Date(), SCHED.timeZone, 'yyyy-MM-dd');
  if (props.getProperty('JOBBER_SWEEP_LAST') === today) return;
  props.setProperty('JOBBER_SWEEP_LAST', today);

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  var firstRow = Math.max(2, lastRow - 299);
  var vals = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, JOBBER_LAST_COL).getValues();
  var now = new Date();

  var candidates = [];
  vals.forEach(function (v, i) {
    if (String(v[COL.STATUS - 1]) !== STATUS.PAID) return;
    if (!String(v[JCOL.QUOTE - 1] || '')) return; // no quote = create failed; that already emailed
    if (/^\s*ZZZ/i.test(String(v[COL.NAME - 1] || ''))) return; // my own tests never reach the office
    var paidAt = new Date(v[COL.PAID_AT - 1] || v[COL.TIMESTAMP - 1]);
    if (isNaN(paidAt) || (now - paidAt) < 20 * 3600000) return; // give the office a day
    candidates.push({ sheetRow: firstRow + i, lead: rowToLead(v), quoteId: String(v[JCOL.QUOTE - 1]), paidAt: paidAt });
  });

  // Jobber, not the sheet, is the authority on whether a quote still needs a
  // human. Anything already approved (or converted/archived) drops out, so the
  // office is never nagged about a quote somebody already handled.
  var stuck = candidates.filter(function (s) {
    try {
      var data = jobberGql_(
        'query($id: EncodedId!) { quote(id: $id) { quoteStatus clientHubUri } }',
        { id: s.quoteId }
      );
      // Jobber answers null for a quote somebody deleted (2026-11-25: Barbara
      // Press's duplicate quote and two test quotes were deleted, and the
      // office got this email every morning about quotes that no longer
      // existed). Gone = handled.
      if (!data.quote) {
        sheet.getRange(s.sheetRow, JCOL.SYNC).setValue('✅ Quote deleted in Jobber');
        return false;
      }
      var status = String(data.quote.quoteStatus || '');
      if (status && status !== 'awaiting_response' && status !== 'draft') {
        sheet.getRange(s.sheetRow, JCOL.SYNC).setValue('✅ Quote ' + status.replace(/_/g, ' '));
        return false;
      }
      s.clientHubUri = (data.quote || {}).clientHubUri || '';
      return true;
    } catch (err) {
      return false; // can't reach Jobber — stay quiet rather than cry wolf
    }
  });
  if (!stuck.length) return;

  var inner = statusBanner('#f59e0b', '⏰ ' + stuck.length + ' paid quote' +
    (stuck.length > 1 ? 's are' : ' is') + ' still sitting in “Awaiting response”.') +
    '<p style="margin:0 0 12px;line-height:1.5;">Each customer below already paid their deposit. ' +
    'If they have no visit yet, call them to set a time, then open the quote and <strong>convert it to a job</strong>. ' +
    'If the job is already on the calendar, just mark the quote <strong>Approved</strong>.</p>';

  stuck.forEach(function (s) {
    var link = jobberQuoteWebLink_(s.quoteId);
    inner += '<table style="border-collapse:collapse;width:100%;margin-top:10px;">' +
      contactRows(s.lead.name, s.lead.phone, s.lead.email, s.lead.address) +
      row('Paid on', Utilities.formatDate(s.paidAt, SCHED.timeZone, 'EEE, MMM d h:mm a')) +
      row('Deposit / total', '$' + s.lead.deposit + ' / $' + s.lead.total) +
      row('Quote', link ? '<a href="' + link + '">Open in Jobber</a>' : s.quoteId) +
      (s.clientHubUri ? row('Client Hub', '<a href="' + s.clientHubUri + '">Customer approval link</a>') : '') +
      '</table>';
  });

  MailApp.sendEmail({
    to: NOTIFICATION_EMAIL,
    subject: '⏰ Paid online booking' + (stuck.length > 1 ? 's' : '') +
             ' — quote still open in Jobber',
    htmlBody: emailShell(inner),
    from: FROM_ADDRESS,
    name: FROM_NAME,
  });
}

// "Z2lkOi8vSm9iYmVyL1F1b3RlLzY0NTE2NjA4" decodes to gid://Jobber/Quote/64516608,
// whose trailing number is the web URL id.
function jobberQuoteWebLink_(encodedId) {
  try {
    var decoded = Utilities.newBlob(Utilities.base64Decode(encodedId)).getDataAsString();
    var num = decoded.split('/').pop();
    return /^\d+$/.test(num) ? 'https://secure.getjobber.com/quotes/' + num : '';
  } catch (e) {
    return '';
  }
}

// ===========================================================================
// SHARED HELPERS
// ===========================================================================

function jobberSplitName_(full) {
  var parts = String(full || '').trim().split(/\s+/);
  if (parts.length < 2) return { first: parts[0] || 'Online', last: 'Booking' };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

// "123 Main St, Charlottesville, VA" + the ZIP the customer typed.
function jobberAddress_(lead) {
  var raw = String(lead.address || '').trim();
  var bits = raw.split(',').map(function (s) { return s.trim(); }).filter(String);
  return {
    street1: bits[0] || raw || 'Address not provided',
    city: bits.length > 1 ? bits[1] : 'Charlottesville',
    province: 'Virginia',
    postalCode: String(lead.zip || '').replace(/\D/g, ''),
    country: 'United States',
  };
}

function jobberNormalizeStreet_(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Which plan tier this row is, worked back from the friendly label the sheet
// stores ("Basic Cleaning", "Gutter Protection Plan", ...). The add-on tier
// ('simple') was retired 2026-10-12 but old rows still carry its labels, so
// they map to it and jobberAddonService_ picks the matching Jobber product.
function jobberPlanCode_(planLabel) {
  var s = String(planLabel || '').toLowerCase();
  if (s.indexOf('protection') !== -1) return 'protection';
  if (s.indexOf('recurring') !== -1) return 'recurring';
  if (s.indexOf('seal') !== -1 || s.indexOf('touch') !== -1 || s.indexOf('seasonal') !== -1) return 'simple';
  return 'basic';
}

// The add-on product for a 'simple' row: Gutter Seal today, Touch Ups for
// rows booked before the Oct 2026 swap so a re-sync never rewrites history.
function jobberAddonService_(planLabel) {
  var s = String(planLabel || '').toLowerCase();
  if (s.indexOf('touch') !== -1 || s.indexOf('seasonal') !== -1) {
    return { product: JOBBER_SERVICES.touchUps, description: 'Unlimited touch-ups through Oct. 31, as chosen online.' };
  }
  return { product: JOBBER_SERVICES.gutterSeal, description: 'Reseal leaking seams and end caps, as chosen online.' };
}

// A scheduled job reads "📅 ONLINE - Gutter Cleaning - Thu Nov 20, 10:30 AM"
// (Adam, 2026-11-19). With no time yet (the holding quote) the plan name
// stands in for the date.
function jobberJobTitle_(lead, start) {
  var solo = jobberIsSolo_(lead) ? JOBBER_SOLO_SUFFIX : '';
  // A repeating job's title sits on every visit for years, so it carries no date.
  if (start && lead && jobberPlanCode_(lead.plan) === 'recurring') {
    return JOBBER_TITLE_PREFIX + 'Recurring Gutter Cleaning - every 6 months' + solo;
  }
  var base = JOBBER_TITLE_PREFIX + 'Gutter Cleaning - ';
  if (start) return base + Utilities.formatDate(start, SCHED.timeZone, 'EEE MMM d, h:mm a') + solo;
  return base + ((lead && lead.plan) || 'Basic') + solo;
}

// A Solo cleaning is a 1 or 2 story home (Adam, 2026-12-21). The title and
// the visit instructions say so; the job still lands on GC1 or GC2 and the
// office moves it from there. A 2-story townhome has no stories value (it is
// flat-priced), so its home type decides.
const JOBBER_SOLO_SUFFIX = ' | Solo';
function jobberIsSolo_(lead) {
  if (!lead) return false;
  var n = String(lead.stories == null ? '' : lead.stories).trim();
  if (n === '1' || n === '2') return true;
  if (n) return false;
  var h = String(lead.house || '').toLowerCase();
  return h.indexOf('townhome2') !== -1 || h.indexOf('2-story') !== -1;
}

// The repeat rule for a recurring booking, written the way the office's own
// repeating cleanings read in Jobber: "Every 6 months on the 12th day of the
// month". Days 29 to 31 do not exist in every month (the rule would skip those
// visits), so they repeat every 26 weeks on the same weekday instead.
const ONLINE_RECURRING_YEARS = 10;
function jobberRecurrenceRule_(start) {
  var tz = SCHED.timeZone;
  var day = Number(Utilities.formatDate(start, tz, 'd'));
  if (day <= 28) return 'RRULE:FREQ=MONTHLY;INTERVAL=6;BYMONTHDAY=' + day;
  var byDay = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'][Number(Utilities.formatDate(start, tz, 'u'))];
  return 'RRULE:FREQ=WEEKLY;INTERVAL=26;BYDAY=' + byDay;
}

// The date lives in the title, so a customer reschedule has to rewrite it.
// Only touches titles this script wrote and never blocks the reschedule itself.
function onlineRetitleJob_(jobId, start) {
  try {
    if (!jobId) return;
    var d = jobberGql_('query($id: EncodedId!) { job(id: $id) { title } }', { id: jobId });
    var old = String((d.job || {}).title || '');
    if (old.indexOf(JOBBER_TITLE_PREFIX + 'Gutter Cleaning - ') !== 0) return;
    var title = jobberJobTitle_(null, start);
    // A reschedule has no booking row to read, so Solo carries over from the old title.
    if (old.slice(-JOBBER_SOLO_SUFFIX.length) === JOBBER_SOLO_SUFFIX) title += JOBBER_SOLO_SUFFIX;
    if (title === old) return;
    // Title only: Jobber renames the visits itself and rejects visitTitles alongside a title change.
    var r = jobberGql_(
      'mutation($id: EncodedId!, $input: JobEditInput!) {' +
      '  jobEdit(jobId: $id, input: $input) { job { id } userErrors { message path } }' +
      '}', { id: jobId, input: { title: title } });
    jobberCheckErrors_(r.jobEdit, 'jobEdit');
  } catch (e) {
    console.error('onlineRetitleJob_: ' + e);
  }
}

// Rebuilds the quote as real line items so Jobber shows the same math the
// customer saw. Falls back to a single line if the parts don't sum to the
// stored total (a hand-edited row, say) — the customer's total always wins.
function jobberLineItems_(lead) {
  var base = Number(lead.base || 0);
  var total = Number(lead.total || 0);
  var fee = lead.outside ? tripFee_(lead) : 0;
  var code = jobberPlanCode_(lead.plan);

  var items = [];

  if (code === 'protection') {
    // 4 cleanings on the plan, 1 credited back — nets to 3x base, and matches
    // the structure the team quotes by hand.
    items.push(jobberServiceLine_(JOBBER_SERVICES.protectionPlan, {
      quantity: GPP_CLEANINGS,
      unitPrice: base,
      description: 'Booked online. ' + GPP_CLEANINGS + ' cleanings over 24 months.'
        + (jobberSizeNote_(lead) ? ' Home: ' + jobberSizeNote_(lead) + '.' : ''),
    }));
    items.push(jobberServiceLine_(JOBBER_SERVICES.freeCleaning, {
      quantity: -GPP_FREE_CLEANINGS,
      unitPrice: base,
      description: 'Free cleaning credit applied at enrollment.',
    }));
  } else if (code === 'recurring' && base > 0) {
    // One cleaning at the recurring price. On a repeating job this line is the price of every visit.
    items.push(jobberServiceLine_(JOBBER_SERVICES.cleaning, {
      quantity: 1,
      unitPrice: total - fee,
      description: [jobberSizeNote_(lead), 'Recurring every 6 months, ' + recurringPct_(base, total - fee) +
        '% off each cleaning (regular $' + base + ').'].filter(String).join(' · '),
    }));
  } else if (base > 0) {
    items.push(jobberServiceLine_(JOBBER_SERVICES.cleaning, {
      quantity: 1,
      unitPrice: base,
      description: jobberSizeNote_(lead),
    }));
    if (code === 'simple') {
      // Flat add-on; whatever the page charged above the cleaning is the seal.
      var addon = total - fee - base;
      if (addon > 0) {
        var svc = jobberAddonService_(lead.plan);
        items.push(jobberServiceLine_(svc.product, {
          quantity: 1,
          unitPrice: addon,
          description: svc.description,
        }));
      }
    }
  }

  if (fee > 0) {
    items.push(jobberServiceLine_(JOBBER_SERVICES.tripFee, {
      quantity: 1,
      unitPrice: fee,
      description: 'Outside the Charlottesville/Albemarle service area.',
    }));
  }

  // Never let a mapping bug change what the customer was charged. If the lines
  // don't reconcile to the total, fall back to one plain line at the real price.
  var sum = items.reduce(function (a, li) { return a + li.quantity * li.unitPrice; }, 0);
  if (!items.length || Math.abs(sum - total) > 0.5) {
    return [{
      name: jobberJobTitle_(lead),
      description: jobberDetailsNote_(lead),
      quantity: 1, unitPrice: total, taxable: JOBBER_LINE_TAXABLE,
      saveToProductsAndServices: false, category: 'SERVICE',
    }];
  }
  return items;
}

// Builds one line item linked to a real Product/Service record.
function jobberServiceLine_(service, opts) {
  return {
    productOrServiceId: service.id,
    name: service.name,
    description: opts.description || '',
    quantity: opts.quantity,
    unitPrice: opts.unitPrice,
    taxable: JOBBER_LINE_TAXABLE,
    saveToProductsAndServices: false,
    category: 'SERVICE',
  };
}

function jobberSizeNote_(lead) {
  var bits = [];
  if (lead.sqft) bits.push(Number(lead.sqft).toLocaleString() + ' sq ft');
  if (lead.stories) bits.push(lead.stories + '-story');
  return bits.join(' · ');
}

// Percent a recurring lead saves, from its own stored prices.
function jobberRecurringPct_(lead) {
  var fee = lead.outside ? tripFee_(lead) : 0;
  return recurringPct_(lead.base, Number(lead.total || 0) - fee);
}

// repeats = this text sits on a job that already repeats in Jobber. Without
// it (a quote, a paid booking with no time yet) the office still has to set it.
function jobberDetailsNote_(lead, repeats) {
  var lines = [];
  lines.push('Booked online at book.cvillegutterpros.com.');
  lines.push('Home: ' + (lead.house || '—') + (jobberSizeNote_(lead) ? ' (' + jobberSizeNote_(lead) + ')' : ''));
  lines.push('Plan: ' + (lead.plan || '—'));
  if (jobberIsSolo_(lead)) lines.push('SOLO cleaning (1 or 2 story home).');
  if (jobberPlanCode_(lead.plan) === 'recurring') {
    lines.push('🔁 RECURRING: the customer chose a cleaning every 6 months at ' + jobberRecurringPct_(lead) +
      '% off each one. ' +
      (repeats ? 'This job repeats every 6 months on its own.' : 'When this becomes a job, set it to repeat every 6 months.'));
  }
  if (lead.outside) lines.push('Outside service area — $' + tripFee_(lead) + ' travel fee included.');
  var notes = String(lead.notes || '').trim();
  if (notes) lines.push('Customer notes: ' + notes);
  return lines.join('\n');
}

// Jobber's API cannot record a payment, so the deposit lives as a note that
// whoever invoices this job cannot miss.
// Grok Bot (Chief) records each Square deposit on the client's Jobber account
// from the copied PAID email, so nobody enters it by hand (Adam, 2026-11-18).
// His wording, used on the pinned note, the visit instructions and the office email.
// Told to the crew on every online job's visit (Adam, 2026-11-19).
const ONLINE_CLOSE_NOTE = 'After you mark the visit complete, choose "Close Job & Invoice Later".';
// A repeating job must stay open or its future visits go with it.
const ONLINE_RECURRING_CLOSE_NOTE = 'Recurring job: mark the visit complete and leave the job open. Do not close it.';
const ONLINE_DEPOSIT_APPLIED = "The deposit has been applied to the client's Jobber account and should be applied in the invoicing process.";

function jobberDepositNote_(lead, receiptUrl, repeats) {
  var deposit = Number(lead.deposit || 0);
  var total = Number(lead.total || 0);
  var balance = Math.max(0, total - deposit);
  var paidInFull = balance === 0 && deposit > 0;
  var lines = [
    (paidInFull ? '💵 PAID IN FULL — $' : '💵 DEPOSIT ALREADY PAID — $') + deposit +
      ' collected through Square when they booked online.',
    'Quoted total: $' + total,
    'BALANCE TO COLLECT ON COMPLETION: $' + balance + (paidInFull ? ' (nothing — fully prepaid)' : ''),
    '',
    ONLINE_DEPOSIT_APPLIED,
  ];
  if (jobberPlanCode_(lead.plan) === 'recurring') {
    lines.push('', '🔁 RECURRING every 6 months, ' + jobberRecurringPct_(lead) + '% off each cleaning. ' +
      (repeats ? 'This job repeats on its own. The deposit and balance above are for the first visit only.' : 'Set this job to repeat.'));
  }
  if (receiptUrl) lines.push('Square receipt: ' + receiptUrl);
  return lines.join('\n');
}

// free = nothing was charged (an assessment), so the banner must not claim a
// deposit the office then goes looking for in Square (Vicki, 2026-10-27).
function jobberNotifyFailure_(lead, err, doingWhat, free) {
  try {
    MailApp.sendEmail({
      to: NOTIFICATION_EMAIL,
      subject: '⚠️ Jobber sync failed: ' + (lead.name || 'booking') + (free ? ' — nothing was charged, Jobber is missing it' : ' — money is fine, Jobber is not'),
      htmlBody: emailShell(
        statusBanner('#dc2626', free
          ? '⚠️ Jobber did not get this booking. No money was taken (assessments are free).'
          : '⚠️ The deposit was collected, but Jobber did not get the booking.') +
        '<p style="margin:0 0 12px;line-height:1.5;">Failed while ' + escapeHtml(doingWhat) + '. ' +
        'Enter this one in Jobber by hand, then look at the error below.</p>' +
        '<table style="border-collapse:collapse;width:100%;">' +
        contactRows(lead.name, lead.phone, lead.email, lead.address) + '</table>' +
        '<p style="margin-top:14px;font-size:12px;color:#b42318;white-space:pre-wrap;">' +
        escapeHtml(String(err)) + '</p>'
      ),
      from: FROM_ADDRESS,
      name: FROM_NAME,
    });
  } catch (e) { /* email must never mask the original failure */ }
}

// ===========================================================================
// CALENDLY -> JOBBER (the free on-site assessment path)
// ===========================================================================
// The booking page's "book an assessment" tile is a Calendly embed. Calendly
// posts here when someone books, and we turn it into a Jobber Request with the
// assessment already on the calendar.
//
// SETUP: put a Calendly personal access token in Script Properties as
// CALENDLY_TOKEN, then run registerCalendlyWebhook() once.

// Calendly hits the web app with ?cal=<CALENDLY_WEBHOOK_SECRET> so a stranger
// who guesses the /exec URL can't inject fake assessments.
function handleCalendlyWebhook_(body, queryParams) {
  var expected = PropertiesService.getScriptProperties().getProperty('CALENDLY_WEBHOOK_SECRET');
  if (expected && (queryParams || {}).cal !== expected) {
    return { ok: false, error: 'bad_secret' };
  }
  if (!jobberSyncEnabled_()) return { ok: false, error: 'jobber_not_configured' };

  var p = body.payload || {};
  var ev = p.scheduled_event || {};
  var email = String(p.email || '').trim();

  if (body.event === 'invitee.canceled') {
    return calendlyHandleCancellation_(email, ev);
  }
  if (body.event !== 'invitee.created') return { ok: true, skipped: body.event };

  // A paid booking that's waiting on a date is the common case: the customer
  // paid the deposit, then landed on Calendly. Schedule THAT job for the slot
  // they just chose. Anything else is a free assessment.
  var row = calendlyFindPaidUnscheduledRow_(email);
  if (row) return calendlyScheduleePaidBooking_(row, ev, email);

  return calendlyCreateAssessment_(p, ev);
}

// The Jobber job goes on the calendar for exactly the Calendly slot.
function calendlyScheduleePaidBooking_(row, ev, email) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var receiptUrl = String(sheet.getRange(row, COL.PAYMENT_LINK).getValue() || '');
  var lead = rowToLead(sheet.getRange(row, 1, 1, LAST_COL).getValues()[0]);

  try {
    // The deposit usually lands first, but if the customer beat the payment
    // checker here, create the client (and holding quote) now.
    if (!String(sheet.getRange(row, JCOL.CLIENT).getValue() || '')) {
      pushBookingToJobber_(lead, row, receiptUrl);
    }
    var jobId = scheduleBookingInJobber_(row, ev.start_time, ev.end_time, receiptUrl);
    return { ok: true, jobId: jobId, scheduled: ev.start_time };
  } catch (err) {
    jobberNotifyFailure_(lead, err, 'putting the Calendly slot on the Jobber calendar');
    return { ok: false, error: String(err) };
  }
}

// Newest row for this email that is PAID and has no Jobber job yet.
function calendlyFindPaidUnscheduledRow_(email) {
  if (!email) return 0;
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;

  var firstRow = Math.max(2, lastRow - 299);
  var vals = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, JOBBER_LAST_COL).getValues();
  var want = email.toLowerCase();

  for (var i = vals.length - 1; i >= 0; i--) {
    if (String(vals[i][COL.EMAIL - 1] || '').trim().toLowerCase() !== want) continue;
    if (String(vals[i][COL.STATUS - 1]) !== STATUS.PAID) continue;
    if (String(vals[i][JCOL.JOB - 1] || '')) continue;   // already scheduled
    return firstRow + i;
  }
  return 0;
}

// A free on-site assessment: a Request with the assessment scheduled.
function calendlyCreateAssessment_(p, ev) {
  var answers = p.questions_and_answers || [];
  var lead = {
    name: p.name || '',
    email: p.email || '',
    phone: p.text_reminder_number || calendlyAnswer_(answers, ['phone', 'number']) || '',
    address: calendlyAnswer_(answers, ['address', 'street', 'property']) || '',
    zip: (String(calendlyAnswer_(answers, ['address', 'zip', 'postal']) || '').match(/\b\d{5}\b/) || [''])[0],
    notes: calendlyAnswer_(answers, ['anything', 'note', 'detail', 'tell us']) || '',
    plan: 'On-site assessment',
    house: '', sqft: '', stories: '', outside: false, base: 0, total: 0, deposit: 0,
  };

  try {
    var made = jobberEnsureClient_(lead);
    var requestId = jobberCreateAssessmentRequest_(made.clientId, made.propertyId, lead, ev);
    calendlyLogRow_(lead, ev, requestId, '✅ Request created in Jobber');
    return { ok: true, requestId: requestId };
  } catch (err) {
    calendlyLogRow_(lead, ev, '', '⚠️ ' + String(err).slice(0, 300));
    jobberNotifyFailure_(lead, err, 'creating the assessment request from Calendly');
    return { ok: false, error: String(err) };
  }
}

// Cancellations can't be undone automatically — Jobber keeps the job so the
// deposit stays attached to something. The office gets told to reschedule.
function calendlyHandleCancellation_(email, ev) {
  // NB: not named `row` — that's the shared email-table helper in apps_script.gs.
  var sheetRow = email ? jobberFindRow_('', email) : 0;
  var jobId = sheetRow ? String(SpreadsheetApp.getActiveSpreadsheet().getSheets()[0]
                            .getRange(sheetRow, JCOL.JOB).getValue() || '') : '';
  try {
    MailApp.sendEmail({
      to: NOTIFICATION_EMAIL,
      subject: '📅 Calendly cancellation — reschedule in Jobber' + (email ? ': ' + email : ''),
      htmlBody: emailShell(
        statusBanner('#f59e0b', '📅 A booked slot was cancelled in Calendly.') +
        '<p style="margin:0 0 12px;line-height:1.5;">Their Jobber job was <strong>not</strong> ' +
        'changed — the deposit is still attached to it. Move or cancel it by hand once they rebook.</p>' +
        '<table style="border-collapse:collapse;width:100%;">' +
        row('Email', escapeHtml(email || '—')) +
        row('Was scheduled for', escapeHtml(String(ev.start_time || '—'))) +
        row('Jobber job', jobId ? escapeHtml(jobId) : 'none found') +
        '</table>'
      ),
      from: FROM_ADDRESS,
      name: FROM_NAME,
    });
  } catch (e) { /* never let the notification break the webhook */ }
  return { ok: true, cancelled: true };
}

// A Request whose assessment is scheduled for the Calendly slot.
function jobberCreateAssessmentRequest_(clientId, propertyId, lead, ev) {
  var tz = SCHED.timeZone;
  var start = new Date(ev.start_time);
  var end = ev.end_time ? new Date(ev.end_time) : new Date(start.getTime() + 30 * 60000);

  var data = jobberGql_(
    'mutation($input: RequestCreateInput!) {' +
    '  requestCreate(input: $input) { request { id } userErrors { message path } }' +
    '}',
    {
      input: {
        clientId: clientId,
        propertyId: propertyId,
        title: JOBBER_TITLE_PREFIX + (ev.name || 'Gutter assessment'),
        assessment: {
          instructions: calendlyInstructions_(lead, ev),
          schedule: {
            notifyTeam: true,
            startAt: {
              date: Utilities.formatDate(start, tz, 'yyyy-MM-dd'),
              time: Utilities.formatDate(start, tz, 'HH:mm:ss'),
              timezone: tz,
            },
            endAt: {
              date: Utilities.formatDate(end, tz, 'yyyy-MM-dd'),
              time: Utilities.formatDate(end, tz, 'HH:mm:ss'),
              timezone: tz,
            },
            teamMemberIdsToAssign: JOBBER_ASSESSMENT_ASSIGN_IDS,
          },
        },
      },
    }
  );
  return jobberCheckErrors_(data.requestCreate, 'requestCreate (assessment)').request.id;
}

// Finds a Calendly answer whose QUESTION mentions any of these words.
function calendlyAnswer_(answers, words) {
  for (var i = 0; i < answers.length; i++) {
    var q = String(answers[i].question || '').toLowerCase();
    for (var w = 0; w < words.length; w++) {
      if (q.indexOf(words[w]) !== -1 && String(answers[i].answer || '').trim()) {
        return String(answers[i].answer).trim();
      }
    }
  }
  return '';
}

function calendlyInstructions_(lead, ev) {
  var lines = ['Booked online at book.cvillegutterpros.com.'];
  if (ev.name) lines.push('Event: ' + ev.name);
  if (lead.phone) lines.push('Phone: ' + lead.phone);
  if (lead.notes) lines.push('What they told us: ' + lead.notes);
  return lines.join('\n');
}

// Assessments get their own tab so they never mix with the paid-booking sheet.
function calendlyLogRow_(lead, ev, requestId, status) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName('Assessments');
    if (!sheet) {
      sheet = ss.insertSheet('Assessments');
      sheet.appendRow(['Booked at', 'Assessment at', 'Name', 'Email', 'Phone',
                       'Address', 'Notes', 'Jobber request', 'Status']);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, 9).setFontWeight('bold')
           .setFontColor('#ffffff').setBackground('#1d4ed8');
    }
    sheet.appendRow([
      new Date(), ev.start_time ? new Date(ev.start_time) : '',
      lead.name, lead.email, lead.phone, lead.address, lead.notes,
      requestId, status,
    ]);
  } catch (e) { /* logging must never break the sync */ }
}

// Run ONCE by hand after setting CALENDLY_TOKEN. Points Calendly at this web app.
function registerCalendlyWebhook() {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('CALENDLY_TOKEN');
  if (!token) throw new Error('Set CALENDLY_TOKEN in Script Properties first.');

  var secret = props.getProperty('CALENDLY_WEBHOOK_SECRET');
  if (!secret) {
    secret = Utilities.getUuid();
    props.setProperty('CALENDLY_WEBHOOK_SECRET', secret);
  }

  var webAppUrl = ScriptApp.getService().getUrl();
  if (!webAppUrl) throw new Error('Deploy this script as a web app first.');

  var me = calendlyApi_(token, 'get', '/users/me', null).resource;
  var result = calendlyApi_(token, 'post', '/webhook_subscriptions', {
    url: webAppUrl + '?cal=' + encodeURIComponent(secret),
    events: ['invitee.created', 'invitee.canceled'],
    organization: me.current_organization,
    user: me.uri,
    scope: 'user',
  });

  Logger.log('Calendly webhook registered: ' + (result.resource || {}).uri);
  Logger.log('Assessments booked from now on will land in Jobber as Requests.');
}

function calendlyApi_(token, method, path, body) {
  var options = {
    method: method,
    headers: { Authorization: 'Bearer ' + token },
    contentType: 'application/json',
    muteHttpExceptions: true,
  };
  if (body) options.payload = JSON.stringify(body);

  var resp = UrlFetchApp.fetch('https://api.calendly.com' + path, options);
  var code = resp.getResponseCode();
  var parsed = JSON.parse(resp.getContentText() || '{}');
  if (code < 200 || code >= 300) {
    throw new Error('Calendly API ' + code + ' — ' + (parsed.message || resp.getContentText()));
  }
  return parsed;
}

// ===========================================================================
// WEB APP HANDLERS (called from doPost in apps_script.gs)
// ===========================================================================

// Locates the sheet row for this customer: exact timestamp first, then their
// most recent row by email. Only looks at the last 300 rows.
function jobberFindRow_(timestamp, email) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;

  var firstRow = Math.max(2, lastRow - 299);
  var vals = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, LAST_COL).getValues();
  var wantStamp = String(timestamp || '').trim();
  var wantEmail = String(email || '').trim().toLowerCase();

  var byEmail = 0;
  for (var i = vals.length - 1; i >= 0; i--) {
    var rowEmail = String(vals[i][COL.EMAIL - 1] || '').trim().toLowerCase();
    if (wantEmail && rowEmail !== wantEmail) continue;

    var rowStamp = vals[i][COL.TIMESTAMP - 1];
    var asText = (rowStamp instanceof Date) ? rowStamp.toISOString() : String(rowStamp || '');
    if (wantStamp && asText.slice(0, 19) === wantStamp.slice(0, 19)) return firstRow + i;
    if (!byEmail) byEmail = firstRow + i;   // newest row for this email
  }
  return byEmail;
}

// ===========================================================================
// SETUP + TEST (run these by hand from the editor)
// ===========================================================================

// ---------------------------------------------------------------------------
// END-TO-END TEST — run this ONCE before a real customer hits the flow.
//
// Fakes a paid booking and walks it through every step for real: creates a
// Client, Property and Quote in Jobber (the test row has no held time, so it
// takes the paid-without-a-time path), then fires a synthetic
// Calendly webhook to create the scheduled Job. No money moves and no email
// goes to a customer.
//
// Everything is named "ZZZ TEST — DELETE ME" so it sorts to the bottom of your
// Jobber lists and is obvious. Run cleanupEndToEndTest() afterwards, then
// delete the leftovers by hand (see the note in that function).
// ---------------------------------------------------------------------------
function testEndToEnd() {
  if (!jobberSyncEnabled_()) throw new Error('Set the JOBBER_TOKEN_STORE_* Script Properties first.');

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var stamp = new Date().toISOString();
  var email = 'jobber-sync-test+' + stamp.slice(0, 19).replace(/\D/g, '') + '@example.com';

  // 1. A row exactly as a real paid booking would look.
  var lead = {
    timestamp: stamp,
    name: 'ZZZ TEST — DELETE ME',
    phone: '4345550199',
    email: email,
    address: '123 Test Street, Charlottesville, VA',
    houseType: 'standard',
    sqft: 2000,
    stories: '2',
    planName: 'Basic Cleaning',
    zip: '22901',
    notes: 'Automated end-to-end test. Safe to delete.',
    basePrice: 315,
    finalPrice: 315,
    deposit: 79,
  };
  logLead(lead, STATUS.PAID, 'TEST-ORDER', '✓ verified (test)');
  var row = sheet.getLastRow();
  Logger.log('1/3  Test row added at sheet row ' + row);

  // 2. Deposit-paid path with no held time: Client -> Property -> Quote.
  pushBookingToJobber_(rowToLead(sheet.getRange(row, 1, 1, LAST_COL).getValues()[0]), row, '');
  var sync = String(sheet.getRange(row, JCOL.SYNC).getValue() || '');
  if (sync.indexOf('⚠️') === 0) throw new Error('Stage 1 failed — ' + sync);
  Logger.log('2/3  ' + sync);
  Logger.log('     client|property: ' + sheet.getRange(row, JCOL.CLIENT).getValue());
  Logger.log('     request: ' + sheet.getRange(row, JCOL.REQUEST).getValue());
  Logger.log('     quote:   ' + sheet.getRange(row, JCOL.QUOTE).getValue());

  // 3. Calendly path: a slot two days out becomes a scheduled Job.
  var start = new Date(Date.now() + 2 * 86400000);
  start.setHours(9, 0, 0, 0);
  var end = new Date(start.getTime() + 2 * 3600000);   // the event is 2 hours

  var result = handleCalendlyWebhook_({
    event: 'invitee.created',
    payload: {
      name: lead.name,
      email: email,
      text_reminder_number: '+14345550199',
      questions_and_answers: [{ question: 'Phone number', answer: '(434) 555-0199' }],
      scheduled_event: {
        name: 'Gutter Cleaning',
        start_time: start.toISOString(),
        end_time: end.toISOString(),
      },
    },
  }, { cal: PropertiesService.getScriptProperties().getProperty('CALENDLY_WEBHOOK_SECRET') });

  if (!result.ok) throw new Error('Stage 2 failed — ' + result.error);
  Logger.log('3/3  ' + String(sheet.getRange(row, JCOL.SYNC).getValue()));
  Logger.log('     job: ' + sheet.getRange(row, JCOL.JOB).getValue());
  Logger.log('     scheduled for: ' + start);
  Logger.log('');
  Logger.log('PASSED. Check Jobber for "ZZZ TEST — DELETE ME", then run cleanupEndToEndTest().');
  return row;
}

// Archives the test client and clears the test rows from the sheet.
//
// NOTE: Jobber's API has no delete for jobs or quotes — archiving the client
// hides it from normal views, but to remove the job, quote and request fully
// you have to delete them in the Jobber UI.
function cleanupEndToEndTest() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheets()[0];
  var lastRow = sheet.getLastRow();
  var removed = 0;

  // Test rows on the Assessments tab too (online-booking rehearsals log there).
  var assess = ss.getSheetByName('Assessments');
  if (assess) {
    for (var a = assess.getLastRow(); a >= 2; a--) {
      if (String(assess.getRange(a, 3).getValue()).indexOf('ZZZ') === 0) { assess.deleteRow(a); removed++; }
    }
  }

  for (var r = lastRow; r >= 2; r--) {
    // Any ZZZ-prefixed name: "ZZZ TEST — DELETE ME", "ZZZ SANDBOX — …"
    if (String(sheet.getRange(r, COL.NAME).getValue()).indexOf('ZZZ') !== 0) continue;

    var clientCell = String(sheet.getRange(r, JCOL.CLIENT).getValue() || '');
    var clientId = clientCell.split('|')[0];
    if (clientId) {
      try {
        jobberGql_(
          'mutation($id: EncodedId!) { clientArchive(clientId: $id) { userErrors { message } } }',
          { id: clientId }
        );
        Logger.log('Archived test client ' + clientId);
      } catch (err) {
        Logger.log('Could not archive ' + clientId + ': ' + err);
      }
    }
    sheet.deleteRow(r);
    removed++;
  }
  Logger.log('Removed ' + removed + ' test row(s). Delete the job/quote/request by hand in Jobber.');
}

// Adds the Jobber columns to the leads sheet. Safe to re-run.
function setupJobberColumns() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var headers = ['Jobber client|property', 'Jobber request', 'Jobber quote', 'Jobber job', 'Visit at', 'Jobber sync'];
  sheet.getRange(1, JCOL.CLIENT, 1, headers.length).setValues([headers]);

  var header = sheet.getRange(1, JCOL.CLIENT, 1, headers.length);
  header.setFontWeight('bold').setFontColor('#ffffff').setBackground('#1d4ed8');
  sheet.getRange(1, JCOL.VISIT_AT, sheet.getMaxRows(), 1).setNumberFormat('yyyy-mm-dd hh:mm');
  for (var c = JCOL.CLIENT; c <= JOBBER_LAST_COL; c++) sheet.autoResizeColumn(c);
  Logger.log('Jobber columns ready (' + JCOL.CLIENT + '–' + JOBBER_LAST_COL + ').');
}

// Read-only connection + scope check. Run this FIRST, before any real booking.
function testJobberConnection() {
  var data = jobberGql_('query { account { id name } }', {});
  Logger.log('Connected to Jobber account: ' + data.account.name);

  // Does the token actually have write permission? Probe a nonexistent client
  // so nothing can be created or changed.
  try {
    jobberGql_(
      'mutation($id: EncodedId!) { clientEdit(clientId: $id, input: { firstName: "ScopeProbe" }) { userErrors { message } } }',
      { id: 'Z2lkOi8vSm9iYmVyL0NsaWVudC85OTk5OTk5OTk5' }
    );
    Logger.log('WRITE SCOPES: enabled ✅');
  } catch (err) {
    if (String(err).indexOf('scopes are not enabled') !== -1) {
      Logger.log('WRITE SCOPES: MISSING ❌ — add them in the Jobber Developer Center, then re-authorize.');
    } else {
      Logger.log('WRITE SCOPES: enabled ✅ (probe rejected the fake ID, as expected)');
    }
  }

}

// ===========================================================================
// ONLINE BOOKING (2026-10-22) — our own scheduler replaced Calendly.
// ===========================================================================
// book.cvillegutterpros.com/schedule.html shows open slots straight from
// Supabase (booking_slots — it knows where the crew already is that day),
// and team.cvillegutterpros.com/api/book claims the slot as a booking_holds
// row. Then it calls this web app with the hold id and nothing else. We read
// the hold back from Supabase ourselves (booking_hold_get), so the request
// body is never trusted — the unguessable id is the whole credential, the
// same way Calendly's reschedule links worked.
//
//   online_schedule    paid cleaning → the PAID sheet row's job gets its visit
//                      (same scheduleBookingInJobber_ Calendly used);
//                      assessment  → Request with the assessment scheduled.
//   online_reschedule  move the visit / assessment to the new hold's time.
//   online_cancel      email the office; Jobber is left alone (the deposit
//                      stays attached to the job) exactly as before.
//
// Every path emails the customer (confirmation with a calendar invite,
// reschedule, cancellation) and the office. Day-before reminder emails are
// queued in Postgres (booking_queue_reminders, 9am ET) and sent by the pulse.

const ONLINE_SB_URL = 'https://wmmhvguajkeiyhmfmilu.supabase.co';
const ONLINE_SB_KEY = 'sb_publishable_qTRQ_ECvykQgCBHWReXC7w_nt1HUv8Z';   // publishable; the hold id is the secret
const ONLINE_MANAGE_URL = 'https://book.cvillegutterpros.com/manage.html?t=';
const ONLINE_TITLES = { cleaning: 'Gutter Cleaning', assessment: 'Gutter Assessment' };

function onlineAction_(action, data) {
  var holdId = String((data && data.hold) || '');
  if (!/^[0-9a-f-]{36}$/i.test(holdId)) return { ok: false, error: 'bad_hold' };
  if (!jobberSyncEnabled_()) return { ok: false, error: 'jobber_not_configured' };
  var hold = onlineHold_(holdId);
  if (!hold || !hold.id) return { ok: false, error: 'hold_not_found' };
  try {
    if (action === 'online_schedule') return onlineSchedule_(hold);
    if (action === 'online_reschedule') return onlineReschedule_(hold, onlineHold_(String(data.prev || '')));
    if (action === 'online_cancel') return onlineCancel_(hold);
    return { ok: false, error: 'unknown_action' };
  } catch (err) {
    onlineHoldUpdate_(hold.id, { error: String(err).slice(0, 400) });
    jobberNotifyFailure_(onlineLead_(hold), err, action.replace('online_', '') + ' for an online ' + hold.service + ' booking', hold.service === 'assessment');
    return { ok: false, error: String(err).slice(0, 300) };
  }
}

function onlineRpc_(fn, args) {
  var resp = UrlFetchApp.fetch(ONLINE_SB_URL + '/rest/v1/rpc/' + fn, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: ONLINE_SB_KEY, Authorization: 'Bearer ' + ONLINE_SB_KEY },
    payload: JSON.stringify(args),
  });
  var code = resp.getResponseCode();
  var text = resp.getContentText() || '';
  if (code >= 300) throw new Error('Supabase ' + fn + ' -> ' + code + ' ' + text.slice(0, 200));
  return text ? JSON.parse(text) : null;
}
function onlineHold_(id) { return id ? onlineRpc_('booking_hold_get', { p_id: id }) : null; }
function onlineHoldUpdate_(id, patch) {
  try { return onlineRpc_('booking_hold_update', { p_id: id, p: patch }); } catch (e) { return null; }
}

// A hold in the shape the Jobber helpers expect from a sheet row.
function onlineLead_(hold) {
  return {
    name: hold.name || '', email: hold.email || '', phone: hold.phone || '',
    address: hold.address || '', zip: hold.zip || '', notes: hold.notes || '',
    plan: hold.service === 'assessment' ? 'On-site assessment' : '',
    house: '', sqft: '', stories: '', outside: false, base: 0, total: 0, deposit: 0,
    timestamp: hold.lead_timestamp || '',
  };
}

function onlineSchedule_(hold) {
  if (hold.status === 'booked' && (hold.jobber_job_id || hold.jobber_request_id)) return { ok: true, already: true };
  if (hold.status !== 'held' && hold.status !== 'booked') return { ok: false, error: 'hold_' + hold.status };
  var ids = hold.service === 'assessment' ? onlineScheduleAssessment_(hold) : onlineScheduleCleaning_(hold);
  if (ids.error) {
    // The customer sees "call or text us"; the office should not have to wait
    // for that call (2026-11-06: a paid customer gave up after two tries).
    if (ids.error === 'payment_not_found') { try { onlinePaymentNotFoundEmail_(hold); } catch (e) { /* never block */ } }
    return { ok: false, error: ids.error };
  }
  var patch = { status: 'booked' };
  Object.keys(ids).forEach(function (k) { if (ids[k]) patch[k] = ids[k]; });
  onlineHoldUpdate_(hold.id, patch);
  hold.status = 'booked';
  onlineSendCustomerEmail_(hold, 'booked');
  onlineNotifyOffice_(hold, 'booked', ids, null);
  onlineClientNote_(hold, 'booked', ids, null);
  return { ok: true, jobId: ids.jobber_job_id || '', requestId: ids.jobber_request_id || '' };
}

function onlinePaymentNotFoundEmail_(hold) {
  MailApp.sendEmail({
    to: NOTIFICATION_EMAIL, from: FROM_ADDRESS, name: FROM_NAME,
    subject: '⚠️ Tried to schedule online, no deposit found: ' + (hold.name || hold.email || 'unknown'),
    htmlBody: emailShell(
      statusBanner('#f59e0b', '⚠️ A customer picked a time on the scheduler but we have no PAID lead row for their email, so nothing went to Jobber.') +
      '<p style="line-height:1.6;">They were told to call or text. Please call them first: check <a href="https://app.squareup.com/dashboard/sales/transactions">Square</a> for a payment under this name or email (an old flat link shows up as “Gutter Cleaning Deposit”), then book the time by hand or send a fresh quote.</p>' +
      '<table style="border-collapse:collapse;width:100%;">' +
      contactRows(hold.name, hold.phone, hold.email, hold.address) +
      row('Wanted', escapeHtml(onlineWhen_(hold))) +
      row('Hold', escapeHtml(String(hold.id || ''))) +
      '</table>'),
  });
}

// The paid cleaning: find the PAID row with no job yet (newest for this
// email), exactly as the Calendly webhook did. The customer only reaches the
// scheduler from Square's "paid" redirect, but the minute checker may not
// have marked the row yet — ask Square now instead of refusing.
function onlineScheduleCleaning_(hold) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var row = calendlyFindPaidUnscheduledRow_(hold.email);
  if (!row) {
    row = jobberFindRow_(hold.lead_timestamp, hold.email);
    if (!row) return { error: 'payment_not_found' };
    if (String(sheet.getRange(row, JCOL.JOB).getValue() || '')) return { error: 'already_scheduled' };
    if (String(sheet.getRange(row, COL.STATUS).getValue() || '') !== STATUS.PAID) {
      try { checkPendingPayments(); } catch (e) { /* fall through to the re-read */ }
      if (String(sheet.getRange(row, COL.STATUS).getValue() || '') !== STATUS.PAID) return { error: 'payment_not_found' };
    }
  }
  var receiptUrl = String(sheet.getRange(row, COL.PAYMENT_LINK).getValue() || '');
  var lead = rowToLead(sheet.getRange(row, 1, 1, LAST_COL).getValues()[0]);
  // They are picking a time right now, so the job is next: no quote needed.
  if (!String(sheet.getRange(row, JCOL.CLIENT).getValue() || '')) pushBookingToJobber_(lead, row, receiptUrl, true);
  var jobId = scheduleBookingInJobber_(row, hold.start_at, hold.end_at, receiptUrl, hold.lane);
  var visitId = '';
  try { visitId = onlineFirstVisitId_(jobId); } catch (e) { /* the id only matters for a later reschedule */ }
  var clientCell = String(sheet.getRange(row, JCOL.CLIENT).getValue() || '');
  return { jobber_job_id: jobId, jobber_visit_id: visitId, jobber_client_id: clientCell.split('|')[0] };
}

function onlineScheduleAssessment_(hold) {
  var lead = onlineLead_(hold);
  var made = jobberEnsureClient_(lead);
  var ev = { start_time: hold.start_at, end_time: hold.end_at, name: 'Gutter assessment' };
  var requestId = jobberCreateAssessmentRequest_(made.clientId, made.propertyId, lead, ev);
  var assessmentId = '';
  try { assessmentId = onlineAssessmentId_(requestId); } catch (e) { /* only needed to move it later */ }
  calendlyLogRow_(lead, ev, requestId, '✅ Request created in Jobber (online booking)');
  return { jobber_request_id: requestId, jobber_assessment_id: assessmentId, jobber_client_id: made.clientId };
}

function onlineFirstVisitId_(jobId) {
  var data = jobberGql_(
    'query($id: EncodedId!) { job(id: $id) { visits(first: 50) { nodes { id startAt } } } }', { id: jobId });
  var nodes = (((data.job || {}).visits || {}).nodes) || [];
  // A repeating job has many visits; the booked one is the earliest.
  nodes.sort(function (a, b) { return new Date(a.startAt) - new Date(b.startAt); });
  return nodes.length ? nodes[0].id : '';
}

function onlineAssessmentId_(requestId) {
  var data = jobberGql_('query($id: EncodedId!) { request(id: $id) { assessment { id } } }', { id: requestId });
  return (((data.request || {}).assessment) || {}).id || '';
}

function onlineReschedule_(hold, prev) {
  if (!prev || !prev.id) return { ok: false, error: 'prev_not_found' };
  var ids = {
    jobber_job_id: prev.jobber_job_id || '', jobber_visit_id: prev.jobber_visit_id || '',
    jobber_request_id: prev.jobber_request_id || '', jobber_assessment_id: prev.jobber_assessment_id || '',
    jobber_client_id: prev.jobber_client_id || '',
  };
  var tz = SCHED.timeZone;
  var start = new Date(hold.start_at), end = new Date(hold.end_at);
  var at = function (d) {
    return { date: Utilities.formatDate(d, tz, 'yyyy-MM-dd'), time: Utilities.formatDate(d, tz, 'HH:mm:ss'), timezone: tz };
  };
  if (ids.jobber_visit_id) {
    var d1 = jobberGql_(
      'mutation($id: EncodedId!, $input: VisitEditScheduleInput!) {' +
      '  visitEditSchedule(id: $id, input: $input) { visit { id } userErrors { message path } }' +
      '}', { id: ids.jobber_visit_id, input: { startAt: at(start), endAt: at(end) } });
    jobberCheckErrors_(d1.visitEditSchedule, 'visitEditSchedule');
    // The new time may only be open on the other cleaning lane. Never blocks
    // the move itself: the office sees the visit either way.
    if (hold.lane && JOBBER_LANE_USER_IDS[hold.lane] && hold.lane !== (prev.lane || 'GC1')) {
      try {
        var d1b = jobberGql_(
          'mutation($id: EncodedId!, $input: VisitEditAssignedUsersInput!) {' +
          '  visitEditAssignedUsers(visitId: $id, input: $input) { visit { id } userErrors { message path } }' +
          '}', { id: ids.jobber_visit_id, input: { assignedUserIds: jobberAssignIds_(hold.lane) } });
        jobberCheckErrors_(d1b.visitEditAssignedUsers, 'visitEditAssignedUsers');
      } catch (e) {
        console.error('reschedule lane: ' + e);
        try { onlineHoldUpdate_(hold.id, { error: 'lane: ' + String(e).slice(0, 200) }); } catch (e2) { /* note only */ }
      }
    }
    onlineRetitleJob_(ids.jobber_job_id, start);
  } else if (ids.jobber_assessment_id) {
    var d2 = jobberGql_(
      'mutation($id: EncodedId!, $input: AssessmentEditInput!) {' +
      '  assessmentEdit(assessmentId: $id, input: $input) { assessment { id } userErrors { message path } }' +
      '}', { id: ids.jobber_assessment_id, input: { schedule: { startAt: at(start), endAt: at(end), notifyTeam: true } } });
    jobberCheckErrors_(d2.assessmentEdit, 'assessmentEdit');
  } else {
    // The first booking never made it into Jobber: schedule the new time fresh.
    return onlineSchedule_(hold);
  }
  var patch = { status: 'booked' };
  Object.keys(ids).forEach(function (k) { if (ids[k]) patch[k] = ids[k]; });
  onlineHoldUpdate_(hold.id, patch);
  hold.status = 'booked';
  onlineSendCustomerEmail_(hold, 'rescheduled');
  onlineNotifyOffice_(hold, 'rescheduled', ids, prev);
  onlineClientNote_(hold, 'rescheduled', ids, prev);
  return { ok: true };
}

// Jobber keeps the job so the deposit stays attached to something; the
// office moves or cancels it by hand (same rule as the Calendly days).
function onlineCancel_(hold) {
  onlineNotifyOffice_(hold, 'cancelled', hold, null);
  onlineSendCustomerEmail_(hold, 'cancelled');
  onlineClientNote_(hold, 'cancelled', hold, null);
  return { ok: true };
}

// Vicki (2026-11-06): "could we have AI put this in the notes so it is
// visible to anyone pulling up the account?" Every online booking, move and
// cancellation leaves a plain note on the Jobber client — the same What /
// When / Arrival window / Where block the customer's email shows.
function onlineClientNote_(hold, kind, ids, prev) {
  try {
    var clientId = (ids && ids.jobber_client_id) || hold.jobber_client_id || (prev && prev.jobber_client_id) || '';
    if (!clientId) return;
    var title = ONLINE_TITLES[hold.service] || 'Appointment';
    var head = kind === 'cancelled' ? '📅 Online booking CANCELLED by the customer'
             : kind === 'rescheduled' ? '📅 Online booking MOVED by the customer'
             : '📅 Booked online at book.cvillegutterpros.com';
    var lines = [head, 'What: ' + title];
    if (kind === 'cancelled') {
      lines.push('Was: ' + onlineDay_(hold) + ', ' + onlineWindow_(hold) + ' arrival window (Eastern)');
    } else {
      if (kind === 'rescheduled' && prev && prev.start_at) {
        lines.push('Was: ' + onlineDay_(prev) + ', ' + onlineWindow_(prev));
      }
      lines.push('When: ' + onlineDay_(hold));
      lines.push('Arrival window: ' + onlineWindow_(hold) + ' (Eastern)');
    }
    if (hold.address) lines.push('Where: ' + hold.address + (hold.zip && hold.address.indexOf(hold.zip) === -1 ? ' ' + hold.zip : ''));
    if (hold.phone) lines.push('Phone: ' + hold.phone);
    if (hold.notes) lines.push('They told us: ' + String(hold.notes).trim());
    if (kind !== 'cancelled') lines.push('Customer can reschedule or cancel: ' + ONLINE_MANAGE_URL + hold.id);
    var data = jobberGql_(
      'mutation($id: EncodedId!, $input: ClientCreateNoteInput!) {' +
      '  clientCreateNote(clientId: $id, input: $input) { clientNote { id } userErrors { message } }' +
      '}', { id: clientId, input: { message: lines.join('\n'), pinned: false } });
    jobberCheckErrors_(data.clientCreateNote, 'clientCreateNote');
  } catch (e) {
    // The booking is already on the calendar; a missing note must never fail it.
    try { onlineHoldUpdate_(hold.id, { error: ('client note: ' + String(e)).slice(0, 400) }); } catch (e2) {}
  }
}

// ----- emails ---------------------------------------------------------------

// Customer-facing time = an ARRIVAL WINDOW (Adam, 2026-11-04): the crew can
// show up any time between start and end, never "at" the start.
function onlineDay_(hold) {
  return Utilities.formatDate(new Date(hold.start_at), SCHED.timeZone, 'EEEE, MMMM d, yyyy');
}
function onlineWindow_(hold) {
  var tz = SCHED.timeZone, s = new Date(hold.start_at), e = new Date(hold.end_at);
  return Utilities.formatDate(s, tz, 'h:mm a').toLowerCase() + ' to ' + Utilities.formatDate(e, tz, 'h:mm a').toLowerCase();
}
function onlineWhen_(hold) {
  return onlineDay_(hold) + ' · ' + onlineWindow_(hold) + ' arrival window (Eastern)';
}

function onlineGoogleCalLink_(hold, title) {
  var f = function (d) { return Utilities.formatDate(new Date(d), 'UTC', "yyyyMMdd'T'HHmmss'Z'"); };
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
    '&text=' + encodeURIComponent(title + ' - ' + FROM_NAME) +
    '&dates=' + f(hold.start_at) + '/' + f(hold.end_at) +
    '&location=' + encodeURIComponent(hold.address || '') +
    '&details=' + encodeURIComponent('We will arrive any time between ' + onlineWindow_(hold) + '. We will call or text on the way. Reschedule or cancel: ' + ONLINE_MANAGE_URL + hold.id);
}

// A real calendar invitation (METHOD:REQUEST), so Gmail / Apple Mail show the
// "add to calendar" card the way Calendly's did.
function onlineIcs_(hold, title) {
  var f = function (d) { return Utilities.formatDate(new Date(d), 'UTC', "yyyyMMdd'T'HHmmss'Z'"); };
  var esc = function (s) {
    return String(s || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/[,;]/g, function (c) { return '\\' + c; });
  };
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Charlottesville Gutter Pros//Booking//EN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:' + hold.id + '@cvillegutterpros.com',
    'DTSTAMP:' + f(new Date()), 'DTSTART:' + f(hold.start_at), 'DTEND:' + f(hold.end_at),
    'SUMMARY:' + esc(title + ' - ' + FROM_NAME),
    'LOCATION:' + esc(hold.address),
    'DESCRIPTION:' + esc('We will arrive any time between ' + onlineWindow_(hold) + '. We will call or text on the way. Reschedule or cancel: ' + ONLINE_MANAGE_URL + hold.id),
    'ORGANIZER;CN=' + esc(FROM_NAME) + ':mailto:' + FROM_ADDRESS,
    'ATTENDEE;CN=' + esc(hold.name) + ';RSVP=FALSE:mailto:' + hold.email,
    'STATUS:CONFIRMED', 'SEQUENCE:0',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
}

function onlineSendCustomerEmail_(hold, kind, lead) {
  if (!hold.email) return;
  var title = ONLINE_TITLES[hold.service] || 'Appointment';
  var first = escapeHtml(String(hold.name || 'there').split(' ')[0]);
  var tz = SCHED.timeZone, start = new Date(hold.start_at);
  var short = Utilities.formatDate(start, tz, 'EEE, MMM d') + ', ' + onlineWindow_(hold);
  var manage = ONLINE_MANAGE_URL + hold.id;
  var btn = function (href, label, solid) {
    return '<a href="' + href + '" style="display:inline-block;margin:0 8px 8px 0;padding:11px 18px;border-radius:999px;font-weight:700;text-decoration:none;' +
      (solid ? 'background:#1d4ed8;color:#fff;' : 'border:1px solid #1d4ed8;color:#1d4ed8;') + '">' + label + '</a>';
  };
  var inner = '', subject;
  if (kind === 'cancelled') {
    subject = 'Cancelled: ' + title + ' on ' + Utilities.formatDate(start, tz, 'MMM d');
    inner += '<h2 style="margin:0 0 8px;color:#101828;">Your ' + title.toLowerCase() + ' is cancelled</h2>';
    inner += '<p style="margin:0 0 18px;color:#475467;line-height:1.5;">Hi ' + first + ', we\'ve taken <strong>' + escapeHtml(onlineWhen_(hold)) + '</strong> off the calendar. ' +
             'Want a different day? Reply to this email or call/text <a href="tel:+14344224700">434-422-4700</a>.</p>';
  } else {
    subject = (kind === 'rescheduled' ? 'Rescheduled: ' : 'Confirmed: ') + title + ' with ' + FROM_NAME + ' on ' + short;
    inner += '<h2 style="margin:0 0 8px;color:#1d4ed8;">' + (kind === 'rescheduled' ? 'You\'re rescheduled' : 'You\'re scheduled') + ', ' + first + '!</h2>';
    inner += '<p style="margin:0 0 18px;color:#475467;line-height:1.5;">A calendar invitation is attached. Our crew can arrive <strong>any time in your arrival window</strong>, and your technician will call or text on the way.</p>';
    inner += '<table style="border-collapse:collapse;width:100%;">';
    inner += rowBold('What', escapeHtml(title));
    inner += rowBold('When', escapeHtml(onlineDay_(hold)));
    inner += rowBold('Arrival window', escapeHtml(onlineWindow_(hold)) + ' (Eastern)');
    if (hold.address) inner += row('Where', escapeHtml(hold.address));
    inner += '</table>';
    if (lead && Number(lead.total || 0) > 0) {
      // Paid cleaning: fold the deposit receipt in so this is their one email.
      var paidAll = depositRateFor(lead.plan) >= 1;
      inner += sectionHead('Your quote');
      inner += '<table style="border-collapse:collapse;width:100%;">' +
        quoteSummaryRows({ houseType: lead.house, sqft: lead.sqft, stories: lead.stories, planName: lead.plan, plan: lead.plan,
                           finalPrice: lead.total, deposit: lead.deposit, outsideArea: lead.outside, fee: lead.fee }) + '</table>';
      inner += '<p style="margin:10px 0 0;color:#475467;font-size:13px;">' + (paidAll ? 'Paid in full — nothing due after the job.' : 'Your $' + escapeHtml(String(lead.deposit)) + ' deposit is in; the rest is due when the job is done.') + '</p>';
    }
    inner += '<p style="margin:18px 0 6px;">' + btn(onlineGoogleCalLink_(hold, title), 'Add to Google Calendar', true) + btn(manage, 'Reschedule or cancel', false) + '</p>';
    inner += '<p style="margin-top:14px;font-size:13px;color:#475467;line-height:1.5;">You\'ll get a reminder the day before. Please be home for the appointment — ' +
             (hold.service === 'assessment' ? 'your service consultant will walk the property with you.' : 'we\'ll knock when we arrive and again when we\'re done.') + '</p>';
  }
  inner += '<p style="margin-top:22px;font-size:13px;color:#475467;line-height:1.5;">Questions? Just reply to this email — it goes straight to our office.</p>';
  inner += '<p style="margin-top:22px;font-size:12px;color:#98a2b3;">' + FROM_NAME + ' · 434-422-4700</p>';
  var options = { to: hold.email, subject: subject, htmlBody: emailShell(inner), name: FROM_NAME };
  if (kind !== 'cancelled') options.attachments = [Utilities.newBlob(onlineIcs_(hold, title), 'text/calendar', 'invite.ics')];
  sendFromOffice_(options);
}

// Appointment emails to the customer come from the office, not from Adam
// (Adam, 2026-12-21). MailApp can only send as the account that owns this
// script, so these go through Missive, the way the follow-up emails do. Needs
// the Script Property MISSIVE_TOKEN. Without it, or if Missive refuses, the
// email goes out the old way so a customer is never left without one; either
// way replies now go to the office inbox. Returns which road it took.
const OFFICE_FROM_ADDRESS = 'office@cvillegutterpros.com';
function sendFromOffice_(options) {
  var token = '';
  try { token = PropertiesService.getScriptProperties().getProperty('MISSIVE_TOKEN') || ''; } catch (e) {}
  if (token) {
    try {
      var draft = {
        send: true, subject: options.subject, body: options.htmlBody,
        from_field: { address: OFFICE_FROM_ADDRESS, name: options.name || FROM_NAME },
        to_fields: [{ address: options.to }],
      };
      if (options.attachments && options.attachments.length) {
        draft.attachments = options.attachments.map(function (b) {
          return { base64_data: Utilities.base64Encode(b.getBytes()), filename: b.getName() };
        });
      }
      var resp = UrlFetchApp.fetch('https://public.missiveapp.com/v1/drafts', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + token },
        payload: JSON.stringify({ drafts: draft }),
      });
      if (resp.getResponseCode() < 300) return 'office';
      console.error('sendFromOffice_: Missive ' + resp.getResponseCode() + ': ' + resp.getContentText().slice(0, 200));
    } catch (e) {
      console.error('sendFromOffice_: ' + e);
    }
  }
  options.replyTo = OFFICE_FROM_ADDRESS;
  options.from = FROM_ADDRESS;
  MailApp.sendEmail(options);
  return token ? 'owner (Missive refused)' : 'owner (MISSIVE_TOKEN not set)';
}

// Run by hand from the editor: sends one sample to Adam by the same road the
// customer emails take, and logs which road it took. (Not to the office
// address: Missive files mail an inbox sends to itself under Sent.)
function officeSenderCheck() {
  var road = sendFromOffice_({
    to: NOTIFICATION_EMAIL, name: FROM_NAME, subject: 'Test: online booking emails now come from the office',
    htmlBody: emailShell('<h2 style="margin:0 0 8px;color:#1d4ed8;">Sender test</h2><p style="color:#475467;line-height:1.5;">This is a test of the online booking emails. No customer received it.</p>'),
    attachments: [Utilities.newBlob('test', 'text/plain', 'test.txt')],
  });
  console.log('officeSenderCheck: sent by ' + road);
  return road;
}

// Address copied on every PAID office email (sendPaidEmail in apps_script.gs). Kept in Script Properties (ONLINE_DEPOSIT_CC), not here: this repo
// is public and the address is a private inbox. Empty = nobody is copied.
function onlineDepositCc_() {
  try { return String(PropertiesService.getScriptProperties().getProperty('ONLINE_DEPOSIT_CC') || '').trim(); }
  catch (e) { return ''; }
}

function onlineJobberLink_(encodedId, kind) {
  try {
    var raw = Utilities.newBlob(Utilities.base64Decode(encodedId)).getDataAsString();   // gid://Jobber/Job/123
    var n = raw.split('/').pop();
    return n ? 'https://secure.getjobber.com/' + kind + '/' + n : '';
  } catch (e) { return ''; }
}

// depositToRecord = the deposit paid online; the email says it is already on
// the client's Jobber account (Chief records it) and links the client.
function onlineNotifyOffice_(hold, kind, ids, prev, depositToRecord) {
  var title = ONLINE_TITLES[hold.service] || 'Appointment';
  var colors = { booked: '#15803d', rescheduled: '#1d4ed8', cancelled: '#f59e0b' };
  var words = { booked: '📅 New online booking', rescheduled: '🔁 Online booking moved', cancelled: '❌ Online booking cancelled' };
  var inner = (typeof officeBanner_ === 'function' ? officeBanner_(hold) : '') + statusBanner(colors[kind] || '#475467', words[kind] + ' — ' + title);
  inner += '<h2 style="margin:0 0 16px;color:#1d4ed8;">' + escapeHtml(hold.name || 'Unknown') + ' · ' + escapeHtml(onlineWhen_(hold)) + '</h2>';
  if (prev) inner += '<p style="margin:0 0 12px;color:#475467;">Was: ' + escapeHtml(onlineWhen_(prev)) + '</p>';
  inner += '<table style="border-collapse:collapse;width:100%;">' + contactRows(hold.name, hold.phone, hold.email, hold.address) + '</table>';
  inner += '<table style="border-collapse:collapse;width:100%;margin-top:10px;">';
  if (hold.zip) inner += row('ZIP', escapeHtml(hold.zip));
  if (hold.miles != null && hold.miles !== '') inner += row('Crew that day', 'about ' + Math.round(Number(hold.miles)) + ' mi away' + (Number(hold.miles) > 12 ? ' ⚠️ across town' : ''));
  if (hold.notes) inner += row('Notes', escapeHtml(hold.notes));
  var jobLink = ids && ids.jobber_job_id ? onlineJobberLink_(ids.jobber_job_id, 'work_orders') : '';
  var reqLink = ids && ids.jobber_request_id ? onlineJobberLink_(ids.jobber_request_id, 'requests') : '';
  if (jobLink) inner += row('Jobber job', '<a href="' + jobLink + '">' + jobLink + '</a>');
  if (reqLink) inner += row('Jobber request', '<a href="' + reqLink + '">' + reqLink + '</a>');
  var clientLink = Number(depositToRecord) > 0 && ids && ids.jobber_client_id ? onlineJobberLink_(ids.jobber_client_id, 'clients') : '';
  if (clientLink) inner += row('Jobber client', '<a href="' + clientLink + '">' + clientLink + '</a>');
  inner += '</table>';
  if (clientLink) {
    inner += '<p style="margin:16px 0 0;padding:12px 14px;background:#f0fdf4;border-radius:8px;line-height:1.5;">$' + Number(depositToRecord) + ' deposit: ' + ONLINE_DEPOSIT_APPLIED + '</p>';
  }
  if (kind === 'cancelled') {
    inner += '<p style="margin:16px 0 0;line-height:1.5;">Their Jobber ' + (hold.jobber_job_id ? 'job' : 'request') +
      ' was <strong>not</strong> changed' + (hold.jobber_job_id ? ' — the deposit is still attached to it' : '') + '. Move or cancel it by hand once they rebook.</p>';
  }
  inner += '<p style="margin-top:16px;font-size:12px;color:#98a2b3;">Change or cancel link (same one the customer has): ' + ONLINE_MANAGE_URL + hold.id + '</p>';
  try {
    var mail = { to: NOTIFICATION_EMAIL, subject: words[kind] + ': ' + (hold.name || hold.email) + ' · ' + Utilities.formatDate(new Date(hold.start_at), SCHED.timeZone, 'EEE MMM d h:mm a'),
                 htmlBody: emailShell(inner), from: FROM_ADDRESS, name: FROM_NAME };
    // The deposit inbox is copied on the PAID email (sendPaidEmail), not this one,
    // so it gets exactly one email per payment.
    MailApp.sendEmail(mail);
  } catch (e) { /* never let the notification break the booking */ }
}

// ----- pick-then-pay (2026-10-22) ---------------------------------------------
// The cleaning flow is now price → details → pick a time → deposit. The time is
// a 30-minute hold in booking_holds; the checkout request carries its id and we
// pin it to the sheet row. When the deposit lands, the payment checker calls
// onlineAfterPaid_: confirm the hold (it may have expired if they paid slowly),
// schedule the Jobber job for exactly that time, and send the confirmation.

function onlineRememberHold_(holdId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(holdId || ''))) return;
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var row = sheet.getLastRow();           // logLead() just appended this booking
  if (row < 2) return;
  sheet.getRange(row, JCOL.HOLD).setValue(String(holdId));
}

function onlineAfterPaid_(sheetRow, receiptUrl) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var holdId = String(sheet.getRange(sheetRow, JCOL.HOLD).getValue() || '');
  if (!holdId) return;                                   // skipped the picker: schedule.html handles it later
  if (String(sheet.getRange(sheetRow, JCOL.JOB).getValue() || '')) return;   // already on the calendar
  var lead = rowToLead(sheet.getRange(sheetRow, 1, 1, LAST_COL).getValues()[0]);
  var hold = onlineHold_(holdId);
  if (!hold || !hold.id) {
    jobberHoldingQuote_(sheetRow, lead, receiptUrl);
    jobberNotifyFailure_(lead, new Error('hold ' + holdId + ' not found'), 'finding the time they picked');
    return;
  }
  try {
    var confirmed = onlineRpc_('booking_hold_confirm', { p_id: holdId });
    if (!confirmed || !confirmed.id) {
      // The hold expired while they paid and the time is gone. Money is in,
      // so the office picks a new time with them; the customer is told.
      onlineHoldUpdate_(holdId, { status: 'cancelled', error: 'slot lost before the deposit landed' });
      sheet.getRange(sheetRow, JCOL.SYNC).setValue('⚠️ paid, but their picked time was taken — call to reschedule');
      onlineSlotLostEmails_(hold, lead, jobberHoldingQuote_(sheetRow, lead, receiptUrl));
      return;
    }
    hold = confirmed;
    var jobId = scheduleBookingInJobber_(sheetRow, hold.start_at, hold.end_at, receiptUrl, hold.lane);
    var visitId = '';
    try { visitId = onlineFirstVisitId_(jobId); } catch (e) { /* only needed to move it later */ }
    var clientCell = String(sheet.getRange(sheetRow, JCOL.CLIENT).getValue() || '');
    var ids = { jobber_job_id: jobId, jobber_visit_id: visitId, jobber_client_id: clientCell.split('|')[0] };
    var patch = { status: 'booked' };
    Object.keys(ids).forEach(function (k) { if (ids[k]) patch[k] = ids[k]; });
    onlineHoldUpdate_(holdId, patch);
    hold.status = 'booked';
    onlineSendCustomerEmail_(hold, 'booked', lead);
    onlineNotifyOffice_(hold, 'booked', ids, null, Number(lead.deposit || 0));
    onlineClientNote_(hold, 'booked', ids, null);
  } catch (err) {
    onlineHoldUpdate_(holdId, { error: String(err).slice(0, 400) });
    jobberNotifyFailure_(lead, err, 'scheduling the time they picked before paying');
  }
}

function onlineSlotLostEmails_(hold, lead, hasQuote) {
  var when = onlineWhen_(hold);
  try {
    MailApp.sendEmail({ to: NOTIFICATION_EMAIL, from: FROM_ADDRESS, name: FROM_NAME,
      subject: '⚠️ Paid, but their time slot was lost: ' + (hold.name || hold.email),
      htmlBody: emailShell(statusBanner('#f59e0b', '⚠️ Deposit received, but the time they picked (' + escapeHtml(when) + ') was taken while they paid.') +
        '<table style="border-collapse:collapse;width:100%;">' + contactRows(hold.name, hold.phone, hold.email, hold.address) + '</table>' +
        '<p style="margin:16px 0 0;line-height:1.5;">' + (hasQuote
          ? 'A quote with their price is in Jobber, with no visit yet. Call them to set a new time, then convert that quote to a job.'
          : 'Only their client record is in Jobber. Call them to set a new time, then create the job by hand (the paid email has the price).') + '</p>') });
  } catch (e) { /* never block */ }
  if (!hold.email) return;
  try {
    MailApp.sendEmail({ to: hold.email, replyTo: NOTIFICATION_EMAIL, from: FROM_ADDRESS, name: FROM_NAME,
      subject: 'Your deposit is in — one quick thing about the date',
      htmlBody: emailShell('<h2 style="margin:0 0 8px;color:#1d4ed8;">Thanks, ' + escapeHtml(String(hold.name || 'there').split(' ')[0]) + '! Your deposit is in.</h2>' +
        '<p style="margin:0 0 14px;color:#475467;line-height:1.5;">The time you picked (' + escapeHtml(when) + ') filled up in the few minutes it took to pay — sorry about that. ' +
        'Our office will call you today to set a new time that works. Or reply to this email with a couple of options.</p>' +
        '<p style="margin-top:22px;font-size:12px;color:#98a2b3;">' + FROM_NAME + ' · 434-422-4700</p>') });
  } catch (e) { /* never block */ }
}


// ===== Photo emails =====
// Every evening at 8pm Eastern, email each client whose visit was completed in
// Jobber that day the CompanyCam timeline (the public photo page) for their
// property. One batch a day, by Adam's choice (2026-11-10).
//   PHOTO_EMAIL_MODE script property: off (default) | test (every email goes
//   to the office instead of the client) | live.
// Completed visits come from the Supabase mirror (refreshed every 5 min); the
// client's email comes from Jobber; the project is matched by street address.
// Every decision is one row on the "Photo Emails" tab, which is also the
// "already handled" list.
const PHOTO_EMAIL_SHEET = 'Photo Emails';
const PHOTO_EMAIL_HOUR = 20;        // the daily run, Eastern
const PHOTO_EMAIL_MAX_AGE_H = 25;   // since last night's run, with a little overlap
const PHOTO_EMAIL_MIN_PHOTOS = 3;

function photoEmailSweep() {
  var mode = PropertiesService.getScriptProperties().getProperty('PHOTO_EMAIL_MODE') || 'off';
  if (mode !== 'live' && mode !== 'test') return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try { photoEmailRun_(mode, 60, true); } finally { lock.releaseLock(); }
}

// Editor check: sends up to 2 of the latest real ones to the office only and
// writes nothing to the sheet, so it can be run again and again.
function photoEmailTest() {
  Logger.log(JSON.stringify(photoEmailRun_('test', 2, false), null, 1));
}

// Run once from the editor: installs the daily 8pm Eastern run.
function photoEmailSetup() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'photoEmailSweep') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('photoEmailSweep').timeBased().atHour(PHOTO_EMAIL_HOUR).nearMinute(0)
    .everyDays(1).inTimezone(SCHED.timeZone).create();
  photoEmailSheet_();
  Logger.log('Photo email run installed, daily at 8pm Eastern. Mode: ' +
    (PropertiesService.getScriptProperties().getProperty('PHOTO_EMAIL_MODE') || 'off'));
}
function photoEmailModeTest() { photoEmailSetMode_('test'); }
function photoEmailModeLive() { photoEmailSetMode_('live'); }
function photoEmailModeOff() { photoEmailSetMode_('off'); }
function photoEmailSetMode_(m) {
  PropertiesService.getScriptProperties().setProperty('PHOTO_EMAIL_MODE', m);
  Logger.log('PHOTO_EMAIL_MODE = ' + m);
}

function photoEmailSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(PHOTO_EMAIL_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(PHOTO_EMAIL_SHEET);
    sheet.appendRow(['Logged', 'Visit id', 'Client', 'Address', 'Completed', 'Status', 'Sent to', 'Photos', 'Link']);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, 9).setFontWeight('bold').setFontColor('#ffffff').setBackground('#1d4ed8');
  }
  return sheet;
}

function photoEmailRun_(mode, max, keepLog) {
  var props = PropertiesService.getScriptProperties();
  var ccToken = props.getProperty('CC_ACCESS_TOKEN');
  if (!ccToken) throw new Error('CC_ACCESS_TOKEN is not set');
  var tz = SCHED.timeZone, now = new Date();
  var sheet = keepLog ? photoEmailSheet_() : null;
  var seen = {}, sentKeys = {};
  if (sheet && sheet.getLastRow() > 1) {
    var from = Math.max(2, sheet.getLastRow() - 1500);
    sheet.getRange(from, 1, sheet.getLastRow() - from + 1, 9).getValues().forEach(function (r) {
      seen[r[1]] = 1;
      if (String(r[5]).indexOf('sent') === 0) sentKeys[r[6] + '|' + r[8]] = 1;
    });
  }
  var out = [];
  var visits = photoEmailCompletedVisits_(now);
  if (!keepLog) visits.reverse();   // the editor test wants the newest ones
  for (var i = 0; i < visits.length && out.length < max; i++) {
    var v = visits[i];
    if (seen[v.visit_id]) continue;
    var done = new Date(v.completed_at);
    var res;
    try {
      res = photoEmailOne_(v, done, mode, ccToken, sentKeys, tz, now);
    } catch (e) {
      res = { status: 'error: ' + String(e && e.message || e).slice(0, 120) };
    }
    out.push({ client: v.client_name, status: res.status, to: res.to || '', photos: res.photos || 0 });
    if (sheet) {
      sheet.appendRow([now, v.visit_id, v.client_name || '', v.property_street || '',
        Utilities.formatDate(done, tz, 'yyyy-MM-dd HH:mm'), res.status, res.to || '', res.photos || '', res.link || '']);
    }
  }
  return out;
}

function photoEmailCompletedVisits_(now) {
  var props = PropertiesService.getScriptProperties();
  var base = String(props.getProperty('SUPABASE_URL') || '').replace(/\/$/, '');
  var key = props.getProperty('SUPABASE_SERVICE_KEY');
  if (!base || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY not set');
  var since = new Date(now.getTime() - PHOTO_EMAIL_MAX_AGE_H * 3600000).toISOString();
  var resp = UrlFetchApp.fetch(base + '/rest/v1/visits_mirror' +
    '?select=visit_id,client_name,property_street,property_postal,completed_at' +
    '&is_complete=is.true&deleted_at=is.null&completed_at=gte.' + encodeURIComponent(since) +
    '&order=completed_at.asc&limit=200', {
    muteHttpExceptions: true, headers: { apikey: key, Authorization: 'Bearer ' + key } });
  if (resp.getResponseCode() >= 300) {
    throw new Error('Supabase visits_mirror -> ' + resp.getResponseCode() + ' ' + resp.getContentText().slice(0, 200));
  }
  return JSON.parse(resp.getContentText() || '[]');
}

// One visit -> { status, to, photos, link }.
function photoEmailOne_(v, done, mode, ccToken, sentKeys, tz, now) {
  var data = jobberGql_(
    'query($id: EncodedId!) { visit(id: $id) { isComplete ' +
    'client { firstName isCompany isArchived emails { address primary } } ' +
    'property { address { street1 postalCode } } } }', { id: v.visit_id });
  var visit = data && data.visit;
  if (!visit || !visit.isComplete) return { status: 'skipped: no longer completed in Jobber' };
  var client = visit.client || {};
  var emails = client.emails || [];
  var pick = emails.filter(function (e) { return e.primary; })[0] || emails[0];
  var email = pick && String(pick.address || '').trim();
  if (!email) return { status: 'skipped: no email on the client' };
  if (/@cvillegutterpros\.com$/i.test(email)) return { status: 'skipped: internal client' };

  var addr = (visit.property && visit.property.address) || {};
  var street = addr.street1 || v.property_street, postal = addr.postalCode || v.property_postal;
  var key = ccAddrKey_(street, postal);
  var project = key ? ccFindProject_(ccToken, key) : null;
  if (!project) return { status: 'skipped: no CompanyCam project at this address' };

  // Photos taken on the day the visit was completed (Eastern), client-safe only.
  var day = Utilities.formatDate(done, tz, 'yyyy-MM-dd');
  var start = Math.floor(Utilities.parseDate(day + ' 00:00', tz, 'yyyy-MM-dd HH:mm').getTime() / 1000);
  var photos = ccRequest_(ccToken, 'get', '/projects/' + project.id + '/photos?per_page=50&start_date=' +
    start + '&end_date=' + (start + 86400), null) || [];
  var count = photos.filter(function (p) { return !p.internal; }).length;
  if (count < PHOTO_EMAIL_MIN_PHOTOS) {
    return { status: 'skipped: only ' + count + ' photos that day', photos: count };
  }
  if (!project.public || !project.public_url) {
    return { status: 'skipped: timeline is not public in CompanyCam', photos: count };
  }
  var link = project.public_url;
  if (sentKeys[email + '|' + link + '|' + day]) return { status: 'skipped: already sent for this day', to: email, photos: count };

  var first = client.isCompany ? '' : String(client.firstName || '').trim();
  var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd') === day;
  var when = today ? 'today' : 'on ' + Utilities.formatDate(done, tz, 'EEEE');
  var shortStreet = String(street || '').trim();
  var inner =
    '<h2 style="margin:0 0 8px;color:#1d4ed8;">Your photos are ready' + (first ? ', ' + escapeHtml(first) : '') + '</h2>' +
    '<p style="margin:0 0 18px;color:#475467;line-height:1.5;">We finished up at <strong>' + escapeHtml(shortStreet) + '</strong> ' + when +
    '. Our crew took photos while they worked so you can see exactly what we did, including the spots you can\'t see from the ground.</p>' +
    '<p style="margin:0 0 6px;"><a href="' + link + '" style="display:inline-block;padding:12px 22px;border-radius:999px;font-weight:700;' +
    'text-decoration:none;background:#1d4ed8;color:#fff;">See your photos</a></p>' +
    '<p style="margin-top:22px;font-size:13px;color:#475467;line-height:1.5;">Questions about anything you see? Just reply to this email. It goes straight to our office.</p>' +
    '<p style="margin-top:22px;font-size:12px;color:#98a2b3;">' + FROM_NAME + ' · 434-422-4700</p>';
  var subject = 'Photos from your service at ' + shortStreet;
  var to = email;
  if (mode !== 'live') {
    to = NOTIFICATION_EMAIL;
    subject = '[TEST, would go to ' + email + '] ' + subject;
  }
  MailApp.sendEmail({ to: to, subject: subject, htmlBody: emailShell(inner),
                      replyTo: NOTIFICATION_EMAIL, from: FROM_ADDRESS, name: FROM_NAME });
  sentKeys[email + '|' + link + '|' + day] = 1;
  return { status: mode === 'live' ? 'sent' : 'sent (test, to office)', to: email, photos: count, link: link + '|' + day };
}

// ===========================================================================
// WEBSITE LEAD (cvillegutterpros.com contact / quote forms)
// ===========================================================================
// Replaces the agency's GoHighLevel form + Zapier (2026-11-13). The Elementor
// form's Webhook action posts here with ?action=website_lead&key=<secret>.
// Jobber (client + request) goes first and Jobber's own notification alerts
// the office. The office email is the safety net: it is sent only when the
// lead did not reach Jobber. Then the customer text and email. Switches in
// Script Properties:
//   WEBSITE_LEAD_OFFICE_EMAIL_ON  '1' = also email the office every lead
//   WEBSITE_LEAD_KEY        shared secret that must match ?key= (required)
//   WEBSITE_LEAD_JOBBER_ON  '1' = create the Jobber client + request
//   WEBSITE_LEAD_TEXT_ON    '1' = text the customer from Quo
//   WEBSITE_LEAD_EMAIL_ON   '1' = email the customer a short confirmation
//   QUO_API_KEY, QUO_FROM_NUMBER (E.164)   needed only for the text
// Every submission, spam included, lands on the "Website Leads" tab.
var WEBSITE_LEAD_OFFICE_EMAIL = 'office@cvillegutterpros.com';
var WEBSITE_LEAD_SHEET = 'Website Leads';
var WEBSITE_LEAD_SOURCE = 'Website form (cvillegutterpros.com)';
var WEBSITE_LEAD_TEXT = 'Hi {first}, this is Charlottesville Gutter Pros. We got your request and will be in touch shortly. You can reply to this text with any questions.';
var WEBSITE_LEAD_EMAIL_SUBJECT = 'We got your request';
var WEBSITE_LEAD_EMAIL_BODY = 'Hi {first},\n\nThanks for reaching out to Charlottesville Gutter Pros. We got your request and someone from our office will contact you shortly.\n\nIf it is easier, call or text us at 434-422-4700.\n\nCharlottesville Gutter Pros';
var WEBSITE_LEAD_DEDUPE_MIN = 10;   // same phone twice inside this window = a double click, handled once

function websiteProp_(k) { return PropertiesService.getScriptProperties().getProperty(k) || ''; }

// Elementor sends either plain "Label=value" pairs or, with Advanced Data on,
// fields[<id>][value]. Both collapse to one lowercase key -> value map.
function websiteFields_(p) {
  var out = {};
  Object.keys(p || {}).forEach(function (k) {
    var m = /^fields\[([^\]]+)\]\[value\]$/.exec(k);
    var key = m ? m[1] : (/^(fields|meta|form)\[/.test(k) ? '' : k);
    if (!key) return;
    out[String(key).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()] = String(p[k] || '').trim();
  });
  var meta = /^meta\[page_url\]\[value\]$/;
  Object.keys(p || {}).forEach(function (k) { if (meta.test(k)) out['page url'] = String(p[k] || ''); });
  return out;
}

// used (optional) collects the keys that were read, so whatever is left over
// (a landing page's own questions, the referral form's "your name") can be
// written on the request instead of being dropped.
function websitePick_(f, patterns, used) {
  var keys = Object.keys(f);
  for (var i = 0; i < patterns.length; i++) {
    for (var j = 0; j < keys.length; j++) {
      if (patterns[i].test(keys[j]) && f[keys[j]]) { if (used) used[keys[j]] = 1; return f[keys[j]]; }
    }
  }
  return '';
}

function websiteParseLead_(p) {
  var f = websiteFields_(p);
  var used = {};
  var first = websitePick_(f, [/^first/], used);
  var last = websitePick_(f, [/^last/], used);
  var lead = {
    name: (first || last) ? (first + ' ' + last).trim() : websitePick_(f, [/^(full )?name$/, /name/], used),
    email: websitePick_(f, [/e ?mail/], used),
    phone: websitePick_(f, [/phone/, /^num/, /mobile|cell/], used),
    address: websitePick_(f, [/^(street )?address/, /street/, /address/], used),
    problem: websitePick_(f, [/problem/, /^message/, /comment/, /detail/, /how can we/], used),
    city: websitePick_(f, [/^city/], used),
    consent: websitePick_(f, [/consent/], used),
    heard: websitePick_(f, [/hear/], used),
    service: websitePick_(f, [/service/], used),
    page: websitePick_(f, [/page url/, /referr?er/], used) || String(p.page || ''),
    form: String(p.form_name || p['form[name]'] || p.form || ''),
  };
  // The Referral form (cvillegutterpros.com/referral/): the lead is the person
  // being referred, and these three boxes say who sent them. Adam, 2026-12-09:
  // the office took Elizabeth West for an ordinary lead because nothing said
  // otherwise, so the referrer now rides in the request title, the note, the
  // client's lead source and the office email.
  lead.referrer = {
    name: websitePick_(f, [/^referred by$/, /^your name/], used),
    phone: websitePick_(f, [/^referred by (number|phone)/, /^your phone/], used),
    email: websitePick_(f, [/^referred by (contact|e ?mail)/, /^your e ?mail/], used),
  };
  lead.isReferral = !!(lead.referrer.name || lead.referrer.phone || lead.referrer.email) || /referral/i.test(lead.form);
  if (lead.isReferral) {
    lead.referralLabel = 'Referral from ' + (lead.referrer.name || 'someone who left no name');
    // The form's hidden Services box only says "Referral"; the label says more.
    if (/^referral$/i.test(lead.service)) lead.service = '';
  }
  // Jobber gets "street, city" with the ZIP on its own field; the office email
  // and the sheet keep exactly what the customer typed.
  // The long contact form asks for street, city and postal code separately;
  // the short quote form has one address box. Both end up as one line here.
  var zipBox = websitePick_(f, [/postal/, /zip/], used).replace(/[^0-9-]/g, '');
  if (lead.city && lead.address.toLowerCase().indexOf(lead.city.toLowerCase()) === -1) lead.address += ', ' + lead.city;
  if (zipBox && lead.address.indexOf(zipBox) === -1) lead.address += ' ' + zipBox;
  var zip = /\b(\d{5})(?:-\d{4})?\s*$/.exec(lead.address);
  lead.zip = zip ? zip[1] : '';
  lead.addressTyped = lead.address;
  lead.consent = /^(on|yes|true|1)$/i.test(lead.consent) ? 'yes' : 'no';
  lead.address = lead.address.replace(/[\s,]*\b\d{5}(?:-\d{4})?\s*$/, '').replace(/[\s,]+(VA|Virginia)\.?\s*$/i, '').trim();
  // Everything the form sent that no rule above read, as "Label: answer" lines.
  lead.extras = Object.keys(f).filter(function (k) {
    return !used[k] && f[k] && !/^(page url|website url|recaptcha|g recaptcha response|form heading|form intro|promo banner|promo terms|services label)$/.test(k);
  }).map(function (k) { return k.charAt(0).toUpperCase() + k.slice(1) + ': ' + f[k]; });
  lead.sourceText = lead.isReferral ? (lead.referralLabel + ' (website referral form)').slice(0, 250) : WEBSITE_LEAD_SOURCE;
  lead.skipBookingTag = true;
  return lead;
}

function websitePhone10_(raw) {
  var d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? d : '';
}

// Why a submission is not treated as a lead ('' = it is one). The site's old
// quote forms drew a bot a day: no real phone, dropdown left on its
// placeholder, links in the message.
function websiteSpamReason_(lead) {
  var d = websitePhone10_(lead.phone);
  if (!lead.name) return 'no name';
  if (!d) return 'no 10-digit phone';
  if (/^[01]/.test(d) || /^[01]/.test(d.slice(3))) return 'not a real US number';
  if (/\?\s*$/.test(lead.service)) return 'service left on the placeholder';
  if (/https?:\/\/|www\.|\[url/i.test(lead.problem + ' ' + lead.name)) return 'link in the message';
  return '';
}

function websiteLead_(p) {
  var key = websiteProp_('WEBSITE_LEAD_KEY');
  if (!key || String(p.key || '') !== key) return { ok: false, error: 'bad key' };

  // Job applications (the Careers form) are not leads: no Jobber, just an
  // email to whoever handles hiring, with the resume.
  if (/career|resume|application/i.test(String(p['form[name]'] || p.form_name || ''))) return websiteCareer_(p);

  var lead = websiteParseLead_(p);
  var spam = websiteSpamReason_(lead);
  var digits = websitePhone10_(lead.phone);
  var res = { office: '', jobber: '', text: '', email: '' };
  if (lead.isReferral) res.referral = lead.referralLabel;

  if (!spam && digits) {
    var cache = CacheService.getScriptCache();
    if (cache.get('wl:' + digits)) spam = 'duplicate inside ' + WEBSITE_LEAD_DEDUPE_MIN + ' min';
    else cache.put('wl:' + digits, '1', WEBSITE_LEAD_DEDUPE_MIN * 60);
  }

  if (spam) {
    websiteLogRow_(lead, 'skipped: ' + spam, res);
    return { ok: true, skipped: spam };
  }

  // 1. Jobber client + request. Jobber's own "new request" notification is
  // the office's alert (Adam, 2026-11-13: a second email per lead is redundant).
  var jobberErr = null;
  if (websiteProp_('WEBSITE_LEAD_JOBBER_ON') === '1') {
    var lock = LockService.getScriptLock();
    try {
      lock.waitLock(30000);
      var made = jobberEnsureClient_(lead);
      res.jobber = websiteCreateRequest_(made.clientId, made.propertyId, lead);
    } catch (err) {
      jobberErr = err;
      res.jobber = 'error: ' + String(err).slice(0, 300);
    } finally {
      try { lock.releaseLock(); } catch (ignore) {}
    }
  } else { res.jobber = 'off'; }

  // 2. Office email: only when the lead did NOT reach Jobber (step off or
  // failed), or when WEBSITE_LEAD_OFFICE_EMAIL_ON = '1'. So nothing is ever
  // lost, and nothing extra is sent on a normal day.
  var inJobber = res.jobber && res.jobber !== 'off' && !jobberErr;
  // A referral always gets the email too, so the inbox says who sent them.
  if (!inJobber || lead.isReferral || websiteProp_('WEBSITE_LEAD_OFFICE_EMAIL_ON') === '1') {
    try { websiteOfficeEmail_(lead, jobberErr); res.office = 'sent'; }
    catch (err) { res.office = 'error: ' + String(err).slice(0, 200); }
  } else { res.office = 'off (in Jobber)'; }

  // 3. Text the customer from Quo.
  var firstName = jobberSplitName_(lead.name).first || 'there';
  if (websiteProp_('WEBSITE_LEAD_TEXT_ON') === '1') {
    try { res.text = websiteQuoText_('+1' + digits, WEBSITE_LEAD_TEXT.replace('{first}', firstName)); }
    catch (err) { res.text = 'error: ' + String(err).slice(0, 200); }
  } else { res.text = 'off'; }

  // 4. Short confirmation email to the customer.
  if (websiteProp_('WEBSITE_LEAD_EMAIL_ON') === '1' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(lead.email)) {
    try {
      MailApp.sendEmail({ to: lead.email, subject: WEBSITE_LEAD_EMAIL_SUBJECT,
        body: WEBSITE_LEAD_EMAIL_BODY.replace('{first}', firstName),
        replyTo: WEBSITE_LEAD_OFFICE_EMAIL, from: FROM_ADDRESS, name: FROM_NAME });
      res.email = 'sent';
    } catch (err) { res.email = 'error: ' + String(err).slice(0, 200); }
  } else { res.email = 'off'; }

  websiteLogRow_(lead, 'lead', res);
  return { ok: true, result: res };
}

function websiteOfficeEmail_(lead, jobberErr) {
  var inner = '';
  var inJobberNote = !jobberErr && websiteProp_('WEBSITE_LEAD_JOBBER_ON') === '1';
  if (jobberErr) {
    inner += statusBanner('#dc2626', 'This website request did NOT reach Jobber. Please enter it in Jobber by hand.') +
      '<p style="margin:0 0 12px;font-size:12px;color:#b42318;white-space:pre-wrap;">' + escapeHtml(String(jobberErr).slice(0, 400)) + '</p>';
  }
  if (lead.isReferral) {
    inner += statusBanner('#15803d', lead.referralLabel.toUpperCase() + '. This is a referral, not an ordinary website lead.') +
      '<p style="margin:0 0 14px;line-height:1.5;">' + escapeHtml(lead.name) + ' did not fill out this form. <b>' + escapeHtml(lead.referrer.name || 'The referrer') +
      '</b> sent us their name, so mention ' + escapeHtml(lead.referrer.name || 'the referrer') + ' when you reach out.' +
      (inJobberNote ? ' The Jobber request is titled "' + escapeHtml(websiteRequestTitle_(lead)) + '".' : '') + '</p>';
  }
  inner += '<h2 style="margin:0 0 16px;color:#1d4ed8;">' + (lead.isReferral ? 'Referred person: ' : 'New website request: ') + escapeHtml(lead.name) + '</h2>';
  inner += '<table style="border-collapse:collapse;width:100%;">' +
    contactRows(lead.name, lead.phone, lead.email, lead.addressTyped || lead.address);
  if (lead.service) inner += row('Services needed', escapeHtml(lead.service));
  if (lead.heard) inner += row('How they heard', escapeHtml(lead.heard));
  if (lead.isReferral) {
    inner += row('Referred by', escapeHtml(lead.referrer.name || 'not given'));
    if (lead.referrer.phone) inner += row('Referrer phone', escapeHtml(lead.referrer.phone));
    if (lead.referrer.email) inner += row('Referrer email', escapeHtml(lead.referrer.email));
  }
  inner += '</table>';
  if (lead.problem) {
    inner += sectionHead('What problems are you having');
    inner += '<p style="margin:0;line-height:1.5;white-space:pre-wrap;">' + escapeHtml(lead.problem) + '</p>';
  }
  if (lead.extras && lead.extras.length) inner += '<p style="margin:12px 0 0;line-height:1.5;white-space:pre-wrap;">' + escapeHtml(lead.extras.join('\n')) + '</p>';
  if (lead.page) inner += '<p style="margin-top:18px;font-size:12px;color:#667085;">Sent from ' + escapeHtml(lead.page) + '</p>';
  var opts = { to: WEBSITE_LEAD_OFFICE_EMAIL, subject: (jobberErr ? 'NOT IN JOBBER: ' : '') +
      (lead.isReferral ? lead.referralLabel + ': ' + lead.name : 'New Webform Submitted ' + lead.name),
    htmlBody: emailShell(inner), from: FROM_ADDRESS, name: FROM_NAME };
  if (lead.email) opts.replyTo = lead.email;
  MailApp.sendEmail(opts);
}

// One request per lead, titled by the service asked for; what the customer
// wrote goes on as a pinned note (requestDetails only takes a job form).
// "Referral from Zach Pinninger (Website)" for a referral, else the service asked for.
function websiteRequestTitle_(lead) {
  if (lead.isReferral) return (lead.referralLabel + (lead.service ? ': ' + lead.service : '') + ' (Website)').slice(0, 250);
  return ((lead.service || 'Quote request') + ' (Website)').slice(0, 250);
}

function websiteCreateRequest_(clientId, propertyId, lead) {
  var title = websiteRequestTitle_(lead);
  var data = jobberGql_(
    'mutation($input: RequestCreateInput!) {' +
    '  requestCreate(input: $input) { request { id } userErrors { message path } }' +
    '}',
    { input: { clientId: clientId, propertyId: propertyId, title: title } }
  );
  var requestId = jobberCheckErrors_(data.requestCreate, 'requestCreate').request.id;
  var note = [];
  if (lead.isReferral) {
    note.push(lead.referralLabel.toUpperCase());
    note.push('This person was referred to us and did not fill out the form themselves. Mention ' + (lead.referrer.name || 'the referrer') + ' when you reach out.');
    note.push('Referrer: ' + [lead.referrer.name, lead.referrer.phone, lead.referrer.email].filter(function (x) { return x; }).join(' · '));
    note.push('');
  }
  note.push('Website form' + (lead.form ? ': ' + lead.form : '') + (lead.page ? ' (' + lead.page + ')' : ''));
  if (lead.service) note.push('Services needed: ' + lead.service);
  if (lead.problem) note.push('What problems are you having: ' + lead.problem);
  if (lead.heard) note.push('How Did You Hear About CGP: ' + lead.heard);
  (lead.extras || []).forEach(function (line) { note.push(line); });
  note.push('Agreed to text messages on the form: ' + (lead.consent || 'no'));
  try {
    jobberGql_(
      'mutation($requestId: EncodedId!, $input: RequestCreateNoteInput!) {' +
      '  requestCreateNote(requestId: $requestId, input: $input) { userErrors { message } }' +
      '}',
      { requestId: requestId, input: { message: note.join('\n'), pinned: true } }
    );
  } catch (err) {
    Logger.log('Website request note failed (request still created): ' + err);
  }
  return requestId;
}

// Quo takes the raw API key in the Authorization header, not Bearer.
function websiteQuoText_(toE164, content) {
  var key = websiteProp_('QUO_API_KEY'), from = websiteProp_('QUO_FROM_NUMBER');
  if (!key || !from) throw new Error('QUO_API_KEY / QUO_FROM_NUMBER missing');
  var resp = UrlFetchApp.fetch('https://api.quo.com/v1/messages', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: key },
    payload: JSON.stringify({ from: from, to: [toE164], content: content })
  });
  var code = resp.getResponseCode();
  if (code !== 200 && code !== 201 && code !== 202) {
    throw new Error('Quo ' + code + ': ' + resp.getContentText().slice(0, 200));
  }
  var body = {};
  try { body = JSON.parse(resp.getContentText()); } catch (ignore) {}
  return (body.data || body).id || 'sent';
}

function websiteLogRow_(lead, status, res) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(WEBSITE_LEAD_SHEET);
    if (!sheet) {
      sheet = ss.insertSheet(WEBSITE_LEAD_SHEET);
      sheet.appendRow(['Received', 'Status', 'Name', 'Phone', 'Email', 'Address', 'Service', 'Problem',
        'How heard', 'Page', 'Office email', 'Jobber request', 'Text', 'Customer email', 'Text consent']);
      sheet.setFrozenRows(1);
    }
    sheet.appendRow([new Date(), status, lead.name, lead.phone, lead.email, lead.addressTyped || lead.address, lead.service || lead.referralLabel || '',
      lead.problem, lead.heard, lead.page, res.office, res.jobber, res.text, res.email, lead.consent]);
  } catch (err) {
    Logger.log('Website lead log failed: ' + err);
  }
}

// ---- Booking page "Request a callback": name + phone, no address ----
// Posted as JSON by book.cvillegutterpros.com (no key, like the page's other
// actions; the spam rules and the 10-minute repeat guard still apply).
// No address is asked for, so this never goes through jobberEnsureClient_
// (which would add an "Address not provided" property to an existing client):
// an existing client is reused as is, a new one is created without a property.
function websiteCallback_(d) {
  if (String(d.website || '').trim()) return { ok: true };   // the hidden trap field: a bot
  var lead = {
    name: String(d.name || '').trim().slice(0, 120), email: String(d.email || '').trim().slice(0, 160),
    phone: String(d.phone || '').trim().slice(0, 40), address: '', addressTyped: '',
    problem: String(d.note || '').trim().slice(0, 1500), heard: '', service: 'Callback request',
    page: 'book.cvillegutterpros.com (Request a callback)', form: 'Callback', consent: 'no',
  };
  var res = { office: '', jobber: '', text: 'off', email: 'off' };
  var spam = websiteSpamReason_(lead);
  var digits = websitePhone10_(lead.phone);
  if (!spam) {
    var cache = CacheService.getScriptCache();
    if (cache.get('wl:' + digits)) spam = 'duplicate inside ' + WEBSITE_LEAD_DEDUPE_MIN + ' min';
    else cache.put('wl:' + digits, '1', WEBSITE_LEAD_DEDUPE_MIN * 60);
  }
  if (spam) {
    websiteLogRow_(lead, 'skipped: ' + spam, res);
    // A real person who mistyped still sees "we got it"; only a repeat is told so.
    return { ok: true, skipped: spam };
  }
  var jobberErr = null;
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var found = null;
    if (lead.email) found = jobberFindClient_(lead.email, 'PRIMARY_EMAIL') || jobberFindClient_(lead.email, 'EMAILS');
    if (!found) found = jobberFindClient_(lead.phone, 'PHONES');
    var clientId = found ? found.id : websiteCreateClientNoProperty_(lead);
    var data = jobberGql_(
      'mutation($input: RequestCreateInput!) {' +
      '  requestCreate(input: $input) { request { id } userErrors { message path } }' +
      '}',
      { input: { clientId: clientId, title: 'Callback request (Website)' } }
    );
    res.jobber = jobberCheckErrors_(data.requestCreate, 'requestCreate').request.id;
    try {
      jobberGql_(
        'mutation($requestId: EncodedId!, $input: RequestCreateNoteInput!) {' +
        '  requestCreateNote(requestId: $requestId, input: $input) { userErrors { message } }' +
        '}',
        { requestId: res.jobber, input: { pinned: true, message:
          'Asked for a callback on the booking page.\nCall: ' + lead.phone + (lead.problem ? '\nThey wrote: ' + lead.problem : '') } }
      );
    } catch (err) { Logger.log('Callback note failed (request still created): ' + err); }
  } catch (err) {
    jobberErr = err;
    res.jobber = 'error: ' + String(err).slice(0, 300);
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
  if (jobberErr || websiteProp_('WEBSITE_LEAD_OFFICE_EMAIL_ON') === '1') {
    try { websiteOfficeEmail_(lead, jobberErr); res.office = 'sent'; }
    catch (err) { res.office = 'error: ' + String(err).slice(0, 200); }
  } else { res.office = 'off (in Jobber)'; }
  websiteLogRow_(lead, 'callback', res);
  return { ok: true, result: res };
}

function websiteCreateClientNoProperty_(lead) {
  var names = jobberSplitName_(lead.name);
  var create = function (sms) {
    var data = jobberGql_(
      'mutation($input: ClientCreateInput!) {' +
      '  clientCreate(input: $input) { client { id } userErrors { message path } }' +
      '}',
      { input: {
        firstName: names.first, lastName: names.last,
        emails: lead.email ? [{ description: 'MAIN', address: lead.email, primary: true }] : [],
        phones: [{ description: 'MOBILE', number: lead.phone, primary: true, smsAllowed: sms }],
        sourceAttribution: { sourceText: 'Callback request (book.cvillegutterpros.com)' },
      } }
    );
    return jobberCheckErrors_(data.clientCreate, 'clientCreate').client.id;
  };
  try { return create(true); }
  catch (err) {
    if (!/cannot receive text/i.test(String(err))) throw err;
    return create(false);   // a landline: keep the client, drop the text toggle
  }
}

// ---- Careers form: email the application to hiring, resume attached ----
var WEBSITE_CAREERS_EMAIL = 'farrell.long@cvillegutterpros.com';   // Adam, 2026-11-13

function websiteCareer_(p) {
  var lead = websiteParseLead_(p);
  var f = websiteFields_(p);
  var resume = websitePick_(f, [/resume/, /upload/, /file/]);
  var links = String(resume || '').split(/[\s,]+/).filter(function (u) { return /^https?:\/\//.test(u); });
  var res = { office: '', jobber: 'careers', text: '', email: '' };
  if (!lead.name || !(lead.email || websitePhone10_(lead.phone))) {
    websiteLogRow_(lead, 'skipped: careers form without a name or a way to reach them', res);
    return { ok: true, skipped: 'incomplete application' };
  }
  var inner = '<h2 style="margin:0 0 16px;color:#1d4ed8;">New job application: ' + escapeHtml(lead.name) + '</h2>';
  inner += '<table style="border-collapse:collapse;width:100%;">' +
    contactRows(lead.name, lead.phone, lead.email, lead.addressTyped || lead.address) + '</table>';
  var files = [];
  links.forEach(function (u) {
    inner += '<p style="margin:14px 0 0;"><a href="' + escapeHtml(u) + '">Open the resume</a></p>';
    // Attaching is a nicety: the link above always works even when the fetch is refused.
    try {
      var r = UrlFetchApp.fetch(u, { muteHttpExceptions: true });
      if (r.getResponseCode() === 200) files.push(r.getBlob());
    } catch (err) { Logger.log('Resume fetch failed (link still in the email): ' + err); }
  });
  if (!links.length) inner += '<p style="margin:14px 0 0;color:#b42318;">No resume file came with this application.</p>';
  if (lead.page) inner += '<p style="margin-top:18px;font-size:12px;color:#667085;">Sent from ' + escapeHtml(lead.page) + '</p>';
  var opts = { to: WEBSITE_CAREERS_EMAIL, subject: 'New job application: ' + lead.name,
    htmlBody: emailShell(inner), from: FROM_ADDRESS, name: FROM_NAME };
  if (lead.email) opts.replyTo = lead.email;
  if (files.length) opts.attachments = files;
  try { MailApp.sendEmail(opts); res.office = 'sent to ' + WEBSITE_CAREERS_EMAIL + (files.length ? ' (resume attached)' : ' (resume as a link)'); }
  catch (err) { res.office = 'error: ' + String(err).slice(0, 200); }
  lead.service = 'Job application';
  lead.problem = links.join(' ');
  websiteLogRow_(lead, 'careers', res);
  return { ok: res.office.indexOf('sent') === 0, result: res };
}

// Editor test: runs the parser + spam rules on sample posts, sends nothing.
function testWebsiteLeadParse() {
  var real = websiteParseLead_({ Name: 'Test Person', Email: 'test@example.com', Phone: '(434) 555-0142',
    Address: '123 Main St, Charlottesville 22901', 'What problems are you having': 'Gutters overflow',
    'How did you hear about us': 'Online search', 'Services Needed': 'Gutter Cleaning' });
  var bot = websiteParseLead_({ 'fields[name][value]': 'David Brown', 'fields[num_field][value]': '2025550101',
    'fields[email][value]': 'x@gmail.com', 'fields[services][value]': 'Services Needed?' });
  Logger.log(JSON.stringify(real) + ' -> "' + websiteSpamReason_(real) + '"');
  Logger.log(JSON.stringify(bot) + ' -> "' + websiteSpamReason_(bot) + '"');
}
