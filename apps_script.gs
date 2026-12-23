// To add your admin, make this a comma-separated list:
// 'adam@cvillegutterpros.com, admin@cvillegutterpros.com'
const NOTIFICATION_EMAIL = 'adam@cvillegutterpros.com';
const FROM_ADDRESS = 'adam@cvillegutterpros.com';
const FROM_NAME = 'Charlottesville Gutter Pros';
// Where a paid customer picks their cleaning date (our own scheduler since
// 2026-10-22; Calendly before that). thanks.html sends them there.
const SCHEDULE_URL = 'https://book.cvillegutterpros.com/schedule.html?service=cleaning';
// Deposit = 25% of the quoted total, rounded to a whole dollar...
const DEPOSIT_RATE = 0.25;
// ...except these plans, which are paid 100% up front (2026-10-20: the
// Gutter Protection Plan is prepaid in full, so no balance on completion).
const FULL_PAY_PLANS = { protection: true };
// "Make it recurring?" Since 2026-11-19 the price list carries singleMarkup
// (Adam sets it on the admin prices card): the list price IS the recurring
// price, and a one-time cleaning costs that much more (0.15 = 15% more). A
// price list without singleMarkup uses the old rule below: one-time = list
// price, recurring = this much off. Same rule in index.html (planPrices).
const RECURRING_DISCOUNT = 0.10;

// The three plan prices for one list price. `regular` is the one-time price.
function planPrices_(listPrice, PRICING) {
  var m = PRICING.singleMarkup;
  var legacy = !(typeof m === 'number' && isFinite(m));
  var basic = legacy ? listPrice : Math.round(listPrice * (1 + m));
  return {
    basic: basic,
    recurring: legacy ? Math.round(listPrice * (1 - RECURRING_DISCOUNT)) : listPrice,
    // "4 cleanings for the price of 3": a multiple of the one-time price.
    protection: Math.round(basic * PRICING.protectionMultiplier),
  };
}

// The percent a recurring customer saves against the one-time price. Worked
// out from the lead's own numbers when it has them, so a booking made under
// an older rate still reads correctly.
function recurringPct_(regular, recurringPrice) {
  regular = Number(regular || 0); recurringPrice = Number(recurringPrice || 0);
  if (regular > 0 && recurringPrice > 0 && recurringPrice < regular) return Math.round((1 - recurringPrice / regular) * 100);
  var m = livePricing_().singleMarkup;
  if (typeof m === 'number' && isFinite(m)) return Math.round((1 - 1 / (1 + m)) * 100);
  return Math.round(RECURRING_DISCOUNT * 100);
}
// True for the plan key ('recurring') and for the label the sheet stores.
function isRecurringPlan_(plan) {
  return String(plan || '').toLowerCase().indexOf('recurring') !== -1;
}

function depositRateFor(plan) {
  return FULL_PAY_PLANS[String(plan || '')] ? 1 : DEPOSIT_RATE;
}
// "Deposit (25%)" or "Paid in full (100%)" — the label every email/note uses.
function depositLabel(plan) {
  var rate = depositRateFor(plan);
  return rate >= 1 ? 'Paid in full (100%)' : 'Deposit (' + Math.round(rate * 100) + '%)';
}
// A checkout still unpaid after this many minutes is marked Abandoned and the
// office gets a follow-up email (once). If they pay later it flips to PAID.
const ABANDONED_AFTER_MIN = 45;
// The payment checker only looks at pending rows newer than this.
const PENDING_MAX_AGE_DAYS = 7;

// ===== Square =====
// The access token lives in Script Properties (key: SQUARE_ACCESS_TOKEN).
// The location ID is fetched from Square once and cached in Script Properties.
const SQUARE_API_BASE = 'https://connect.squareup.com';
const SQUARE_VERSION = '2025-01-23';
// Where Square sends the customer after paying (then thanks.html -> schedule.html).
const AFTER_PAYMENT_URL = 'https://book.cvillegutterpros.com/thanks.html';

// ===== Server-side pricing (AUTHORITATIVE) =====
// The prices live in ONE place since 2026-11-16: the Supabase row
// booking_pricing (id 1), edited from the admin app (Online booking tab,
// "Online booking prices" card). The booking page, this server and the admin
// quote tool (?pricing=1) all read that row, so a price change needs no code
// change and no redeploy. The server recomputes every quote from raw inputs
// and charges ITS number; the browser's number only detects mismatches.
//
// DEFAULT_PRICING is only the safety net for a first run with Supabase
// unreachable. After the first good read, the last good copy is kept in
// Script Properties (PRICING_LAST_GOOD) and used instead if a read fails.
//   Regular homes: price = max(floor, modifier[stories] x square footage)
//   Townhomes:     flat price
const DEFAULT_PRICING = {
  protectionMultiplier: 3,
  outsideAreaFee: 50,
  houses: {
    simple:    { floor: 111, modifier: { '1': 0.0788, '2': 0.1012, '3': 0.1238 } },
    standard:  { floor: 168, modifier: { '1': 0.1012, '2': 0.1575, '3': 0.2138 } },
    complex:   { floor: 258, modifier: { '1': 0.1238, '2': 0.1913, '3': 0.2588 } },
    townhome2: { flat: 219 },
    townhome3: { flat: 366 },
  },
};

// A config we are willing to charge cards from: every house present, every
// number inside a sane range. Same limits as the database check
// (booking_pricing_ok) and the admin card.
function pricingOk_(c) {
  function between(v, lo, hi) { return typeof v === 'number' && isFinite(v) && v >= lo && v <= hi; }
  if (!c || !c.houses) return false;
  if (!between(c.protectionMultiplier, 1, 10) || !between(c.outsideAreaFee, 0, 500)) return false;
  if (c.singleMarkup != null && !between(c.singleMarkup, 0, 1)) return false;
  return Object.keys(DEFAULT_PRICING.houses).every(function (k) {
    var h = c.houses[k];
    if (!h) return false;
    if (DEFAULT_PRICING.houses[k].flat != null) return between(h.flat, 25, 5000);
    return between(h.floor, 25, 5000) && h.modifier &&
      ['1', '2', '3'].every(function (s) { return between(h.modifier[s], 0.01, 2); });
  });
}

// The live prices. Read once per run (a checkout is one run), straight from
// Supabase with no cache, so a change in the admin app is charged on the very
// next checkout.
var _pricing = null;
function livePricing_() {
  if (_pricing) return _pricing;
  var props = PropertiesService.getScriptProperties();
  try {
    var base = String(props.getProperty('SUPABASE_URL') || '').replace(/\/$/, '');
    var key = props.getProperty('SUPABASE_SERVICE_KEY');
    if (!base || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY not set');
    var res = UrlFetchApp.fetch(base + '/rest/v1/booking_pricing?id=eq.1&select=config', {
      headers: { 'Authorization': 'Bearer ' + key, 'apikey': key },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) throw new Error('HTTP ' + res.getResponseCode());
    var rows = JSON.parse(res.getContentText());
    var cfg = rows && rows[0] && rows[0].config;
    if (!pricingOk_(cfg)) throw new Error('row missing or failed the sanity check');
    var text = JSON.stringify(cfg);
    if (props.getProperty('PRICING_LAST_GOOD') !== text) props.setProperty('PRICING_LAST_GOOD', text);
    _pricing = cfg;
  } catch (err) {
    console.error('livePricing_: ' + err + ' (using the last good copy)');
    var last = null;
    try { last = JSON.parse(props.getProperty('PRICING_LAST_GOOD') || 'null'); } catch (e2) {}
    _pricing = pricingOk_(last) ? last : DEFAULT_PRICING;
  }
  return _pricing;
}

// The trip fee for one lead or checkout. A lead read back from the sheet
// carries the fee it was charged ("Yes (+$50)"), so an old lead keeps its own
// number after the fee changes; a fresh checkout uses the live fee.
function tripFee_(o) {
  var own = o ? Number(o.fee) : NaN;
  return own > 0 ? own : livePricing_().outsideAreaFee;
}

// Charlottesville + Albemarle ZIPs (no trip fee). Mirrors index.html.
const IN_AREA_ZIPS = {
  '22901': 1, '22902': 1, '22903': 1, '22904': 1, '22905': 1, '22906': 1,
  '22907': 1, '22908': 1, '22909': 1, '22910': 1, '22911': 1,
  '22924': 1, '22931': 1, '22932': 1, '22936': 1, '22937': 1, '22940': 1,
  '22943': 1, '22945': 1, '22946': 1, '22947': 1, '22959': 1, '22987': 1,
  '24590': 1,
};

// ===== Sheet columns (1-based) =====
const COL = {
  TIMESTAMP: 1, NAME: 2, PHONE: 3, EMAIL: 4, ADDRESS: 5, HOUSE: 6, SQFT: 7,
  STORIES: 8, PLAN: 9, OUTSIDE: 10, NOTES: 11, BASE: 12, TOTAL: 13,
  USER_AGENT: 14, PAGE: 15, ZIP: 16, DEPOSIT: 17, STATUS: 18, ORDER_ID: 19,
  PAID_AT: 20, PAYMENT_LINK: 21, PRICE_CHECK: 22,
};
const LAST_COL = 22;

const STATUS = {
  STARTED: '⏳ Checkout started',
  PAID: '✅ PAID',
  ABANDONED: '📞 Abandoned — follow up',
  FALLBACK: '⚠️ Sent to flat $25 link',
};

// Map the form's houseType codes to friendly labels.
const HOUSE_LABELS = {
  simple: 'Simple house',
  standard: 'Standard house',
  complex: 'Complex house',
  townhome2: '2-Story Townhome',
  townhome3: '3-Story Townhome',
};

function houseLabel(code) {
  return HOUSE_LABELS[code] || (code || '');
}

// ===== Pricing engine =====

// Returns {base, total, deposit, fee} or null if the inputs don't add up.
// `base` is what the emails and Jobber lines call the base cleaning: the
// one-time price.
function computeServerPrice(data) {
  var PRICING = livePricing_();
  var cfg = PRICING.houses[data.houseType];
  if (!cfg) return null;

  var listPrice;
  if (cfg.flat != null) {
    listPrice = cfg.flat;
  } else {
    var sqft = Number(data.sqft);
    var rate = cfg.modifier[String(data.stories)];
    if (!sqft || sqft <= 0 || !rate) return null;
    listPrice = Math.max(cfg.floor, Math.round(rate * sqft));
  }

  var prices = planPrices_(listPrice, PRICING);
  var base = prices.basic;
  var subtotal = prices.basic;
  if (data.plan === 'protection') subtotal = prices.protection;
  if (data.plan === 'recurring') subtotal = prices.recurring;

  var zip = String(data.zip || '').replace(/\D/g, '');
  var fee = IN_AREA_ZIPS[zip] ? 0 : PRICING.outsideAreaFee;

  var total = subtotal + fee;
  return { base: base, total: total, fee: fee, deposit: Math.round(total * depositRateFor(data.plan)) };
}

function depositFor(data) {
  var explicit = Number(data.deposit);
  if (explicit > 0) return Math.round(explicit);
  return Math.round(Number(data.finalPrice || 0) * depositRateFor(data.plan));
}

// ===== Web app entry points =====

function doPost(e) {
  try {
    // Website forms (Elementor's Webhook action) post form-encoded fields, not
    // JSON, and mark themselves with ?action=website_lead on the URL. Handled
    // before the JSON parse below, which would throw on that body.
    if (e && e.parameter && e.parameter.action === 'website_lead') {
      return jsonOutput(typeof websiteLead_ === 'function'
        ? websiteLead_(e.parameter)
        : { ok: false, error: 'jobber_sync.gs missing' });
    }

    var data = JSON.parse(e.postData.contents);

    // Calendly posts its own payload shape (no "action"), so it's recognized by
    // its event field rather than by us adding one.
    if (data.event && data.payload) {
      return jsonOutput(handleCalendlyWebhook_(data, (e && e.parameter) || {}));
    }

    var action = data.action || 'lead';

    // "Request a callback" on the booking page (replaced the GoHighLevel form
    // 2026-11-13). Self-contained: lives in jobber_sync.gs with the website
    // lead intake and never touches the checkout path.
    if (action === 'callback') {
      return jsonOutput(typeof websiteCallback_ === 'function'
        ? websiteCallback_(data)
        : { ok: false, error: 'jobber_sync.gs missing' });
    }

    // Funnel analytics. Deliberately first and self-contained: a tracking
    // failure must never touch checkout, so it can't throw past this block.
    if (action === 'event') {
      try { logEvent_(data); } catch (err) { /* analytics is never load-bearing */ }
      try { if (data.event === 'deposit_paid' && String(data.orphan) === '1') orphanDepositEmail_(data); } catch (err) { /* never block */ }
      return jsonOutput({ ok: true });
    }

    // CompanyCam booking snapshots. Self-contained like analytics: a snapshot
    // failure must never touch checkout. The payload deliberately carries no
    // name/email/phone, so a deployment older than this code ignores it via
    // the lead guard below instead of fabricating a lead row.
    if (action === 'snapshot') {
      try {
        return jsonOutput(ccSaveSnapshot_(data));
      } catch (err) {
        return jsonOutput({ ok: false, error: String(err) });
      }
    }

    if (action === 'confirm') {
      sendBuyerConfirmationEmail(data);
      return jsonOutput({ ok: true });
    }

    // Our own scheduler (replaced Calendly 2026-10-22). The body carries only
    // a booking_holds id; everything about the booking is read back from
    // Supabase. Lives in jobber_sync.gs; the typeof guard keeps checkout
    // working if that file is ever removed.
    if (action === 'online_schedule' || action === 'online_reschedule' || action === 'online_cancel') {
      return jsonOutput(typeof onlineAction_ === 'function'
        ? onlineAction_(action, data)
        : { ok: false, error: 'jobber_sync.gs missing' });
    }

    // Day-before reminder, fired by Postgres (booking_queue_reminders) with
    // only the hold id, so the email leaves from THIS account like every
    // other booking email (Adam, 2026-10-22: everything from adam@cvillegutterpros.com).
    if (action === 'reminder') {
      return jsonOutput(onlineReminder(data));
    }

    // Card paid right on the page (Square Web Payments SDK, 2026-10-22).
    if (action === 'pay') {
      return jsonOutput(squarePayInline(data));
    }

    // The page calls this in the background the moment a card charge succeeds
    // (2026-11-17), so Jobber + the confirmation email start right away
    // instead of waiting up to a minute for the checker. Carries only the
    // hold id; the checker stays as the safety net.
    if (action === 'after_paid') {
      return jsonOutput(squareAfterPaidNow_(data));
    }

    if (action === 'checkout') {
      // Server recomputes the price from raw inputs and charges ITS number.
      var priced = computeServerPrice(data);
      if (priced) data.fee = priced.fee;
      var priceCheck;
      if (!priced) {
        priceCheck = '⚠️ could not verify (bad inputs) — charged client price';
      } else if (Number(data.finalPrice) === priced.total && depositFor(data) === priced.deposit) {
        priceCheck = '✓ verified';
      } else {
        priceCheck = '⚠️ MISMATCH: client sent $' + data.finalPrice +
                     ', server computed $' + priced.total + ' — charged server price';
        data.finalPrice = priced.total;
        data.deposit = priced.deposit;
        data.basePrice = priced.base;
        data.outsideArea = priced.fee > 0;
      }

      try {
        var link = createSquareCheckout(data);
        logLead(data, STATUS.STARTED, link.orderId, priceCheck);
        // Pick-then-pay: remember the held time on the row so the deposit
        // can schedule exactly that slot (onlineAfterPaid_ in jobber_sync.gs).
        if (data.hold && typeof onlineRememberHold_ === 'function') {
          try { onlineRememberHold_(data.hold); } catch (e) { /* never block checkout */ }
        }
        sendCheckoutStartedEmail(data, priceCheck);
        return jsonOutput({ ok: true, checkoutUrl: link.url });
      } catch (err) {
        // Square failed — log it so the row still exists, page falls back to
        // the flat $25 link.
        logLead(data, STATUS.FALLBACK, '', priceCheck);
        sendCheckoutStartedEmail(data, priceCheck + ' · Square link failed, customer sent to flat $25 link');
        return jsonOutput({ ok: false, error: String(err) });
      }
    }

    // 'lead' — fallback beacon fired when the page couldn't reach this script.
    // Guard: only an actual lead gets logged and emailed. Without this, ANY
    // unrecognised action (e.g. a newer page sending an action this deployment
    // doesn't know yet) falls in here and fabricates a lead row plus an email.
    // That is exactly what happens during the window where the site has been
    // updated but this script hasn't — so fail quietly instead.
    if (!data.name && !data.email && !data.phone) {
      return jsonOutput({ ok: false, ignored: String(action || '').slice(0, 40) });
    }
    logLead(data, STATUS.FALLBACK, '', '');
    sendCheckoutStartedEmail(data, 'Fallback path — customer sent to flat $25 link');
    return jsonOutput({ ok: true });
  } catch (err) {
    return jsonOutput({ ok: false, error: String(err) });
  }
}

function doGet(e) {
  // The card box on the page needs the Square location id (not a secret).
  if (e && e.parameter && e.parameter.square) {
    try {
      var env = squareEnv_({ env: e.parameter.square === 'sandbox' ? 'sandbox' : 'production' });
      return jsonOutput({ ok: true, locationId: getSquareLocationId(env.token, env.base, env.locationKey), sandbox: env.sandbox });
    } catch (err) { return jsonOutput({ ok: false, error: String(err) }); }
  }
  var p = (e && e.parameter) || {};

  // Read the funnel events. The leads spreadsheet stays PRIVATE — it holds
  // customer names, emails, phones and addresses — so the dashboard can't use
  // the public-CSV trick the other sheets use. It asks this endpoint instead,
  // which only ever exposes the Events tab (counts and drop-off, no people).
  if (p.events === '1' || p.action === 'events') {
    try {
      return jsonOutput(readEvents_(p));
    } catch (err) {
      return jsonOutput({ ok: false, error: String(err) });
    }
  }

  // Read-only pricing config for the admin quote calculator in the team app.
  // No PII — the same tables the page and the checkout verifier already use.
  // Same live row the checkout charges from (booking_pricing), so the admin
  // tool follows a price change on its next load.
  if (p.pricing === '1' || p.action === 'pricing') {
    return jsonOutput({
      ok: true,
      pricing: { protectionMultiplier: livePricing_().protectionMultiplier,
                 recurringDiscount: RECURRING_DISCOUNT,
                 // null = old rule (recurring is recurringDiscount off the list price)
                 singleMarkup: (typeof livePricing_().singleMarkup === 'number') ? livePricing_().singleMarkup : null,
                 seasonalMultiplier: 1,   // the old busy-season bump is baked into the prices now
                 houses: livePricing_().houses },
      inAreaZips: Object.keys(IN_AREA_ZIPS),
      depositRate: DEPOSIT_RATE,
      fullPayPlans: Object.keys(FULL_PAY_PLANS),
      outsideAreaFee: livePricing_().outsideAreaFee,
      houseLabels: HOUSE_LABELS,
      planLabels: { basic: 'Basic Cleaning',
                    protection: 'Gutter Protection Plan',
                    recurring: 'Recurring Cleaning (every 6 months)' },
    });
  }

  return ContentService.createTextOutput('CGP booking endpoint is alive.');
}

// Optional lock: set Script Property EVENTS_READ_KEY and callers must pass
// ?key=... . Left unset it stays open, which is fine for counts with no PII —
// this exists so it can be hardened later without a code change.
function readEvents_(p) {
  var wanted = PropertiesService.getScriptProperties().getProperty('EVENTS_READ_KEY');
  if (wanted && String(p.key || '') !== wanted) return { ok: false, error: 'bad_key' };

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EVENTS_SHEET_NAME);
  if (!sheet) return { ok: true, columns: [], rows: [] };

  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return { ok: true, columns: [], rows: [] };

  // Newest-last. Cap the payload so a busy month can't time the request out.
  var limit = Math.min(Number(p.limit) || EVENTS_MAX_ROWS, EVENTS_MAX_ROWS);
  var firstRow = Math.max(2, lastRow - limit + 1);
  var width = sheet.getLastColumn();

  var header = sheet.getRange(1, 1, 1, width).getValues()[0];
  var vals = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, width).getValues();

  var since = null;
  if (p.since) {
    var d = new Date(p.since);
    if (!isNaN(d)) since = d;
  }

  var rows = [];
  for (var i = 0; i < vals.length; i++) {
    var ts = vals[i][0];
    if (since && ts instanceof Date && ts < since) continue;
    rows.push([
      ts instanceof Date ? Utilities.formatDate(ts, SCHED_TZ_FOR_EVENTS, "yyyy-MM-dd'T'HH:mm:ss") : String(ts),
      String(vals[i][1] || ''), String(vals[i][2] || ''), String(vals[i][3] || ''),
      String(vals[i][4] || ''), String(vals[i][5] || ''), String(vals[i][6] || ''),
      String(vals[i][7] || ''), vals[i][8] === '' ? null : Number(vals[i][8]),
      String(vals[i][9] || ''),
    ]);
  }
  return { ok: true, columns: header, rows: rows, returned: rows.length, sheetRows: lastRow - 1 };
}

function jsonOutput(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ===========================================================================
// FUNNEL ANALYTICS
// ===========================================================================
// The leads sheet only gets a row once someone reaches checkout, so it can
// answer "how many bought?" but never "how many looked and left, and where
// did they stop?". These events fill in everything above checkout.
//
// One row per event, stitched by a per-visit session id generated in the
// browser. No names, emails, phones or addresses are recorded here — this
// tab is about counts and drop-off, not people.
const EVENTS_SHEET_NAME = 'Events';
const EVENTS_MAX_ROWS = 5000;
// jobber_sync.gs owns SCHED.timeZone, but this file must work even if that
// file is absent, so the timezone is named here independently.
const SCHED_TZ_FOR_EVENTS = 'America/New_York';

// thanks.html reached with no lead and no hold on the device: someone paid
// through a route our page did not start (2026-11-06: the old flat $25 Square
// link). We cannot know who, so the office looks at Square's newest payment
// and calls them — the scheduler would only tell the customer "not found".
function orphanDepositEmail_(data) {
  MailApp.sendEmail({
    to: NOTIFICATION_EMAIL, from: FROM_ADDRESS, name: FROM_NAME,
    subject: '⚠️ A deposit was paid but we have no booking for it — check Square and call them',
    htmlBody: emailShell(
      statusBanner('#f59e0b', '⚠️ Someone just landed on the thank-you page after paying, but this device had never filled in our form.') +
      '<p style="line-height:1.6;">Most likely they paid through an old Square link, not the booking page, so there is no lead row and no held time. ' +
      'Open <a href="https://app.squareup.com/dashboard/sales/transactions">Square → Transactions</a>, find the newest payment (' +
      escapeHtml(Utilities.formatDate(new Date(), SCHED_TZ_FOR_EVENTS, 'MMM d, h:mm a')) + ' Eastern), and call that customer to set their date and settle the right deposit.</p>' +
      '<table style="border-collapse:collapse;width:100%;">' +
      row('Device', escapeHtml(String(data.device || '—'))) +
      row('Page', escapeHtml(String(data.page || '—'))) +
      '</table>'),
  });
}

function logEvent_(data) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(EVENTS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(EVENTS_SHEET_NAME);
    sheet.appendRow(['Timestamp', 'Event', 'Session', 'Device', 'Page', 'Referrer',
                     'House', 'Plan', 'Price', 'Detail']);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, 10).setFontWeight('bold')
         .setFontColor('#ffffff').setBackground('#0f766e');
    sheet.setColumnWidth(1, 160);
    sheet.setColumnWidth(2, 150);
  }

  sheet.appendRow([
    new Date(),
    String(data.event || '').slice(0, 60),
    String(data.session || '').slice(0, 40),
    String(data.device || '').slice(0, 20),
    String(data.page || '').slice(0, 200),
    String(data.referrer || '').slice(0, 200),
    String(data.house || '').slice(0, 40),
    String(data.plan || '').slice(0, 60),
    data.price === undefined || data.price === null || data.price === '' ? '' : Number(data.price),
    (data.internal ? '[office] ' : '') + String(data.detail || '').slice(0, 200),
  ]);
}

// Staff booking on a customer's behalf (the page's office mode). Flagged in
// the office emails so nobody reads it as a web win; the lead's Page column
// carries "[office]" too, so the sheet can be filtered.
function officeBanner_(x) {
  var office = x && (x.office == 1 || /\[office\]/.test(String(x.page || '')) || x.source === 'office');
  return office ? statusBanner('#6b7280', '🏢 Office booking — a team member entered this for the customer. Not a website lead.') : '';
}

function logLead(data, status, orderId, priceCheck) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  sheet.appendRow([
    data.timestamp || new Date().toISOString(),
    data.name || '',
    data.phone || '',
    data.email || '',
    data.address || '',
    houseLabel(data.houseType),
    data.sqft || '',
    data.stories || '',
    data.planName || data.plan || '',
    data.outsideArea ? 'Yes (+$' + tripFee_(data) + ')' : 'No',
    data.notes || '',
    data.basePrice || '',
    data.finalPrice || '',
    data.userAgent || '',
    data.page || '',
    data.zip || '',
    depositFor(data) || '',
    status || '',
    orderId || '',
    '', // paid at
    '', // payment link
    priceCheck || ''
  ]);
}

// ===== Square checkout =====

// Creates a one-off Square payment link for exactly this customer's deposit.
// Returns { url, orderId }.
function createSquareCheckout(data) {
  var token = PropertiesService.getScriptProperties().getProperty('SQUARE_ACCESS_TOKEN');
  if (!token) throw new Error('SQUARE_ACCESS_TOKEN script property is not set');

  var deposit = depositFor(data);
  if (!(deposit >= 1)) throw new Error('Invalid deposit amount: ' + deposit);

  var body = {
    idempotency_key: Utilities.getUuid(),
    quick_pay: {
      name: (depositRateFor(data.plan) >= 1 ? 'Gutter Cleaning — ' : 'Gutter Cleaning Deposit — ') +
            (data.planName || 'Booking') +
            (depositRateFor(data.plan) >= 1
              ? ' (paid in full, $' + Number(data.finalPrice || 0) + ')'
              : ' (25% of $' + Number(data.finalPrice || 0) + ')'),
      price_money: { amount: deposit * 100, currency: 'USD' },
      location_id: getSquareLocationId(token),
    },
    checkout_options: {
      redirect_url: AFTER_PAYMENT_URL,
      ask_for_shipping_address: false,
    },
  };

  var prePopulated = {};
  if (data.email) prePopulated.buyer_email = String(data.email).trim();
  var phone = toE164(data.phone);
  if (phone) prePopulated.buyer_phone_number = phone;
  if (Object.keys(prePopulated).length) body.pre_populated_data = prePopulated;

  var result = squareRequest(token, 'POST', '/v2/online-checkout/payment-links', body);
  if (!result.payment_link || !result.payment_link.url) {
    throw new Error('Square did not return a payment link URL');
  }
  return { url: result.payment_link.url, orderId: result.payment_link.order_id || '' };
}

// ===== Day-before reminder for an online booking =====
function onlineReminder(data) {
  var holdId = String((data && data.hold) || '');
  if (!/^[0-9a-f-]{36}$/i.test(holdId)) return { ok: false, error: 'bad_hold' };
  if (typeof onlineHold_ !== 'function') return { ok: false, error: 'jobber_sync.gs missing' };
  var hold = onlineHold_(holdId);
  if (!hold || !hold.id) return { ok: false, error: 'hold_not_found' };
  if (hold.status !== 'booked' || !hold.email) return { ok: false, error: 'not_booked' };
  var title = (typeof ONLINE_TITLES !== 'undefined' && ONLINE_TITLES[hold.service]) || 'appointment';
  var tz = 'America/New_York', start = new Date(hold.start_at);
  var first = escapeHtml(String(hold.name || 'there').split(' ')[0]);
  var end = new Date(hold.end_at);
  var when = Utilities.formatDate(start, tz, 'EEEE, MMMM d');
  // Arrival window, not a start time (Adam, 2026-11-04): the crew can show up any time in it.
  var win = Utilities.formatDate(start, tz, 'h:mma').toLowerCase() + (isNaN(end) ? '' : ' to ' + Utilities.formatDate(end, tz, 'h:mma').toLowerCase());
  var manage = (typeof ONLINE_MANAGE_URL !== 'undefined' ? ONLINE_MANAGE_URL : 'https://book.cvillegutterpros.com/manage.html?t=') + hold.id;
  var inner = '<h2 style="margin:0 0 8px;color:#1d4ed8;">See you tomorrow, ' + first + '!</h2>' +
    '<p style="margin:0 0 14px;color:#475467;line-height:1.5;">Just a reminder that your ' + escapeHtml(title.toLowerCase()) + ' is tomorrow, <strong>' + escapeHtml(when) + '</strong>' +
    (hold.address ? ' at ' + escapeHtml(hold.address) : '') + '.</p>' +
    '<p style="margin:0 0 14px;color:#475467;line-height:1.5;">Our crew will arrive <strong>any time between ' + escapeHtml(win) + '</strong>. Your technician will call or text on the way. Please be home for the whole window.</p>' +
    '<p style="margin:18px 0 6px;"><a href="' + manage + '" style="display:inline-block;padding:11px 18px;border-radius:999px;font-weight:700;text-decoration:none;border:1px solid #1d4ed8;color:#1d4ed8;">Need to change it?</a></p>' +
    '<p style="margin-top:22px;font-size:13px;color:#475467;line-height:1.5;">Questions? Just reply to this email — it goes straight to our office.</p>' +
    '<p style="margin-top:22px;font-size:12px;color:#98a2b3;">' + FROM_NAME + ' · 434-422-4700</p>';
  // From the office, like the confirmation (sendFromOffice_ in jobber_sync.gs).
  sendFromOffice_({ to: hold.email, subject: 'Reminder: your ' + title + ' is tomorrow', htmlBody: emailShell(inner), name: FROM_NAME });
  return { ok: true };
}

// ===== Card paid on the page (Square Web Payments SDK, 2026-10-22) =====
// The card box on book.cvillegutterpros.com tokenizes the card inside Square's
// own iframes; we only ever see a one-time token. This charges it for the
// SERVER-computed deposit, writes the row as PAID at once, and leaves the
// Jobber work (client/quote/job + confirmation) to the minute checker so the
// customer isn't kept waiting on Jobber's API: squareSweepPaidRows_ picks up
// any PAID row that has no Jobber client yet.
//
// env 'sandbox' (page opened with ?squaretest=1) uses SQUARE_SANDBOX_TOKEN and
// Square's sandbox API, so the whole paid path can be rehearsed with test cards.

function squareEnv_(data) {
  var props = PropertiesService.getScriptProperties();
  if (data && data.env === 'sandbox') {
    var st = props.getProperty('SQUARE_SANDBOX_TOKEN');
    if (!st) throw new Error('SQUARE_SANDBOX_TOKEN script property is not set');
    return { token: st, base: 'https://connect.squareupsandbox.com', locationKey: 'SQUARE_SANDBOX_LOCATION_ID', sandbox: true };
  }
  // The card-on-page token and the payment-links token belong to DIFFERENT
  // Square accounts, so each needs its own remembered location. Sharing one
  // (2026-10-22 to 2026-11-09) made Square refuse every card charge with
  // "Not authorized to take payments with location_id".
  var payToken = props.getProperty('SQUARE_PAYMENTS_TOKEN');
  if (payToken) return { token: payToken, base: SQUARE_API_BASE, locationKey: 'SQUARE_PAYMENTS_LOCATION_ID', sandbox: false };
  var token = props.getProperty('SQUARE_ACCESS_TOKEN');
  if (!token) throw new Error('SQUARE_ACCESS_TOKEN script property is not set');
  return { token: token, base: SQUARE_API_BASE, locationKey: 'SQUARE_LOCATION_ID', sandbox: false };
}

function squarePayInline(data) {
  var sourceId = String(data.sourceId || '');
  if (!sourceId) return { ok: false, error: 'missing_token' };
  var priced = computeServerPrice(data);
  if (!priced || !(priced.deposit >= 1)) return { ok: false, error: 'bad_price' };
  var priceCheck = (Number(data.finalPrice) === priced.total && depositFor(data) === priced.deposit)
    ? '✓ verified (card on page)'
    : '⚠️ MISMATCH: client sent $' + data.finalPrice + ', server computed $' + priced.total + ' — charged server price (card on page)';
  data.finalPrice = priced.total;
  data.deposit = priced.deposit;
  data.basePrice = priced.base;
  data.outsideArea = priced.fee > 0;
  data.fee = priced.fee;

  var env;
  try { env = squareEnv_(data); } catch (err) { return { ok: false, error: String(err) }; }

  // One charge per attempt: the page sends the same idempotency key when it
  // retries after a network blip, and Square returns the same payment.
  var idem = /^[0-9a-f-]{36}$/i.test(String(data.idempotency || '')) ? String(data.idempotency) : Utilities.getUuid();
  var locationId;
  try { locationId = getSquareLocationId(env.token, env.base, env.locationKey); }
  catch (err) { return { ok: false, error: 'square_error', detail: String(err).slice(0, 200) }; }
  var body = {
    idempotency_key: idem,
    source_id: sourceId,
    amount_money: { amount: priced.deposit * 100, currency: 'USD' },
    location_id: locationId,
    autocomplete: true,
    note: (depositRateFor(data.plan) >= 1 ? 'Gutter Cleaning — ' : 'Gutter Cleaning Deposit — ') + (data.planName || 'Booking') +
          (depositRateFor(data.plan) >= 1 ? ' (paid in full, $' + priced.total + ')' : ' (25% of $' + priced.total + ')'),
    reference_id: String(data.hold || '').slice(0, 40) || undefined,
  };
  if (data.email) body.buyer_email_address = String(data.email).trim();
  if (data.verificationToken) body.verification_token = String(data.verificationToken);

  var payment;
  try {
    payment = squareRequest(env.token, 'POST', '/v2/payments', body, env.base).payment;
  } catch (err) {
    var msg = String(err);
    var declined = /CARD_DECLINED|INSUFFICIENT_FUNDS|CVV_FAILURE|ADDRESS_VERIFICATION_FAILURE|INVALID_CARD|CARD_EXPIRED|GENERIC_DECLINE|INVALID_EXPIRATION|VERIFY_CVV|VERIFY_AVS|CARD_NOT_SUPPORTED|TRANSACTION_LIMIT|CARD_TOKEN_USED|PAN_FAILURE/.test(msg);
    // `location` is not a secret (the page already carries one); it lets a
    // fake-card probe confirm the page and the server name the same location.
    return { ok: false, error: declined ? 'declined' : 'square_error', detail: msg.slice(0, 200), location: locationId };
  }
  if (!payment || (payment.status !== 'COMPLETED' && payment.status !== 'APPROVED')) {
    return { ok: false, error: 'not_completed', detail: payment ? payment.status : 'no payment' };
  }

  var receiptUrl = payment.receipt_url || '';
  var lock = LockService.getScriptLock();
  lock.tryLock(20000);
  try {
    if (env.sandbox) data.name = 'ZZZ SANDBOX — ' + (data.name || '');
    logLead(data, STATUS.PAID, payment.order_id || payment.id, priceCheck);
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    var row = sheet.getLastRow();
    sheet.getRange(row, COL.PAID_AT).setValue(new Date());
    if (receiptUrl) sheet.getRange(row, COL.PAYMENT_LINK).setValue(receiptUrl);
    if (data.hold && typeof onlineRememberHold_ === 'function') {
      try { onlineRememberHold_(data.hold); } catch (e) { /* the sweep will still schedule from the hold */ }
    }
    SpreadsheetApp.flush();   // the after_paid call arrives within a second and must see this row
  } finally {
    lock.releaseLock();
  }
  try { sendPaidEmail(rowToLead(sheet.getRange(row, 1, 1, LAST_COL).getValues()[0]), receiptUrl); } catch (e) { /* never block */ }
  // Jobber + confirmation: the page fires action 'after_paid' right after this
  // answer (squareAfterPaidNow_), and squareSweepPaidRows_ (every minute) is
  // the safety net. So this answer reaches the customer in seconds.
  return { ok: true, paid: true, paymentId: payment.id, receipt: receiptUrl, sandbox: env.sandbox };
}

// ONE RUN PER PAID ROW. Two things used to let a paid booking be processed
// twice (Barbara Press, 2026-11-16: one payment, two requests, two quotes,
// two jobs, two emails): the minute checker can overlap itself when Jobber is
// slow, and sheet writes are not visible to another run until they are
// flushed. So a run first CLAIMS the row (a 6-minute marker, taken under the
// script lock so two runs cannot both get it), then re-reads the row live.
function paidRowClaim_(sheetRow) {
  var cache = CacheService.getScriptCache();
  var key = 'paidrow_' + sheetRow;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return false;
  try {
    if (cache.get(key)) return false;
    cache.put(key, '1', 360);   // longer than any run can live
    return true;
  } finally {
    lock.releaseLock();
  }
}

function paidRowRelease_(sheetRow) {
  try { SpreadsheetApp.flush(); } catch (e) { /* still release */ }
  CacheService.getScriptCache().remove('paidrow_' + sheetRow);
}

// A PAID row with no Jobber client yet: create the records and schedule the
// held time. Safe to call from anywhere, any number of times.
function processPaidRow_(sheetRow) {
  if (!jobberSyncEnabled_()) return 'sync_off';
  if (!paidRowClaim_(sheetRow)) return 'busy';
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    var rowVals = sheet.getRange(sheetRow, 1, 1, JOBBER_LAST_COL).getValues()[0];   // live, not a stale copy
    if (String(rowVals[COL.STATUS - 1]) !== STATUS.PAID) return 'not_paid';
    if (String(rowVals[JCOL.CLIENT - 1] || '')) return 'already_done';
    var receiptUrl = String(rowVals[COL.PAYMENT_LINK - 1] || '');
    pushBookingToJobber_(rowToLead(rowVals), sheetRow, receiptUrl);
    if (typeof onlineAfterPaid_ === 'function') {
      try { onlineAfterPaid_(sheetRow, receiptUrl); } catch (e) { /* emailed from inside */ }
    }
    return 'done';
  } finally {
    paidRowRelease_(sheetRow);
  }
}

// action 'after_paid': the page says "the payment for this hold just went
// through" (card box, or back from Square's checkout page). Finds that hold's
// row and processes it now.
function squareAfterPaidNow_(data) {
  var holdId = String(data.hold || '');
  if (!/^[0-9a-f-]{36}$/i.test(holdId)) return { ok: false, error: 'bad_hold' };
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return { ok: false, error: 'not_found' };
  var firstRow = Math.max(2, lastRow - 49);
  var holds = sheet.getRange(firstRow, JCOL.HOLD, lastRow - firstRow + 1, 1).getValues();
  for (var i = holds.length - 1; i >= 0; i--) {
    if (String(holds[i][0] || '') !== holdId) continue;
    var sheetRow = firstRow + i;
    // Paid on Square's own checkout page: the row is not PAID yet, so ask
    // Square about this one order now. That marks it PAID and does the Jobber
    // work in one go (claimed, so the minute checker cannot repeat it).
    var status = String(sheet.getRange(sheetRow, COL.STATUS).getValue());
    if (status === STATUS.STARTED || status === STATUS.ABANDONED) {
      try { squareCheckPending_(sheetRow); } catch (e) { return { ok: false, error: String(e).slice(0, 200) }; }
      SpreadsheetApp.flush();
      status = String(sheet.getRange(sheetRow, COL.STATUS).getValue());
      if (status !== STATUS.PAID) return { ok: true, result: 'not_paid' };
    }
    return { ok: true, result: processPaidRow_(sheetRow) };
  }
  return { ok: false, error: 'not_found' };
}

// The safety net (every minute): PAID rows that still have no Jobber client,
// because the page's after_paid call never arrived or Jobber failed earlier.
function squareSweepPaidRows_() {
  if (!jobberSyncEnabled_()) return;
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  var firstRow = Math.max(2, lastRow - 99);
  var vals = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, JOBBER_LAST_COL).getValues();
  var now = new Date();
  vals.forEach(function (rowVals, i) {
    if (String(rowVals[COL.STATUS - 1]) !== STATUS.PAID) return;
    if (String(rowVals[JCOL.CLIENT - 1] || '')) return;
    var paidAt = new Date(rowVals[COL.PAID_AT - 1]);
    if (isNaN(paidAt) || (now - paidAt) > 2 * 86400000) return;
    processPaidRow_(firstRow + i);
  });
}

// First ACTIVE Square location, cached in Script Properties after the first lookup.
function getSquareLocationId(token, base, cacheKey) {
  var props = PropertiesService.getScriptProperties();
  var key = cacheKey || 'SQUARE_LOCATION_ID';
  var cached = props.getProperty(key);
  if (cached) return cached;

  var result = squareRequest(token, 'GET', '/v2/locations', null, base);
  var locations = (result.locations || []).filter(function(loc) {
    return loc.status === 'ACTIVE';
  });
  if (!locations.length) throw new Error('No active Square locations found');

  props.setProperty(key, locations[0].id);
  return locations[0].id;
}

function squareRequest(token, method, path, body, base) {
  var options = {
    method: method.toLowerCase(),
    headers: {
      'Authorization': 'Bearer ' + token,
      'Square-Version': SQUARE_VERSION,
    },
    contentType: 'application/json',
    muteHttpExceptions: true,
  };
  if (body) options.payload = JSON.stringify(body);

  var response = UrlFetchApp.fetch((base || SQUARE_API_BASE) + path, options);
  var code = response.getResponseCode();
  var parsed = JSON.parse(response.getContentText() || '{}');
  if (code < 200 || code >= 300) {
    var detail = parsed.errors && parsed.errors.length
      ? parsed.errors.map(function(e) { return e.code + ': ' + e.detail; }).join('; ')
      : response.getContentText();
    throw new Error('Square API ' + code + ' — ' + detail);
  }
  return parsed;
}

// Square requires E.164 phone numbers (e.g. +14345551234); returns '' if unusable.
function toE164(raw) {
  var digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.charAt(0) === '1') return '+' + digits;
  return '';
}

// ===== Payment checker (runs every minute via time trigger) =====
// Flips pending rows to PAID the moment the deposit lands (with receipt link),
// or to Abandoned after ABANDONED_AFTER_MIN minutes — each with an instant email.

function checkPendingPayments() {
  // Once a day, nag the office about paid bookings whose quote never became a
  // job (customer never picked a date). Lives in jobber_sync.gs; the typeof guard
  // keeps this file working if that file is ever removed.
  if (typeof jobberDailyStuckSweep_ === 'function') {
    try { jobberDailyStuckSweep_(); } catch (e) { /* never block payments */ }
  }

  // Self-installs the hourly CompanyCam snapshot sync the first minute this
  // code runs (property-guarded, so the steady-state cost is one property read).
  try { ccEnsureSnapshotTrigger_(); } catch (e) { /* never block payments */ }

  // Card-on-page payments are already PAID; give them their Jobber records.
  try { squareSweepPaidRows_(); } catch (e) { /* never block payments */ }

  squareCheckPending_(0);
}

// Asks Square whether pending rows have been paid. onlyRow = 0 checks them
// all (the minute checker); a sheet row number checks just that one, right
// now (the thank-you page's after_paid call, 2026-11-17), and never marks
// anything Abandoned.
function squareCheckPending_(onlyRow) {
  var token = PropertiesService.getScriptProperties().getProperty('SQUARE_ACCESS_TOKEN');
  if (!token) return;

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return;

  var firstRow = Math.max(2, lastRow - 249);
  var values = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, LAST_COL).getValues();
  var now = new Date();

  var pending = [];
  values.forEach(function(rowVals, i) {
    var status = String(rowVals[COL.STATUS - 1]);
    var orderId = String(rowVals[COL.ORDER_ID - 1]);
    if (!orderId) return;
    if (onlyRow && firstRow + i !== onlyRow) return;
    if (status !== STATUS.STARTED && status !== STATUS.ABANDONED) return;
    var ts = new Date(rowVals[COL.TIMESTAMP - 1]);
    if (isNaN(ts) || (now - ts) > PENDING_MAX_AGE_DAYS * 86400000) return;
    pending.push({ sheetRow: firstRow + i, vals: rowVals, orderId: orderId, ts: ts, status: status });
  });
  if (!pending.length) return;

  var locationId = getSquareLocationId(token);
  var orders = {};
  for (var i = 0; i < pending.length; i += 100) {
    var ids = pending.slice(i, i + 100).map(function(p) { return p.orderId; });
    var result = squareRequest(token, 'POST', '/v2/orders/batch-retrieve', {
      location_id: locationId,
      order_ids: ids,
    });
    (result.orders || []).forEach(function(o) { orders[o.id] = o; });
  }

  pending.forEach(function(p) {
    var order = orders[p.orderId];
    var tender = order && order.tenders && order.tenders.length ? order.tenders[0] : null;

    if (tender) {
      var paymentId = tender.payment_id || tender.id || '';
      var receiptUrl = paymentId
        ? 'https://squareup.com/dashboard/sales/transactions/' + paymentId
        : '';
      // One run per row (see paidRowClaim_): an overlapping checker run read
      // this row as unpaid too, so claim it and look at the live status.
      if (!paidRowClaim_(p.sheetRow)) return;
      try {
        if (String(sheet.getRange(p.sheetRow, COL.STATUS).getValue()) === STATUS.PAID) return;
        sheet.getRange(p.sheetRow, COL.STATUS).setValue(STATUS.PAID);
        sheet.getRange(p.sheetRow, COL.PAID_AT).setValue(new Date());
        if (receiptUrl) sheet.getRange(p.sheetRow, COL.PAYMENT_LINK).setValue(receiptUrl);
        SpreadsheetApp.flush();
        sendPaidEmail(rowToLead(p.vals), receiptUrl);
        // Real money in -> real records in Jobber. Failures land in the sheet's
        // "Jobber sync" column and email the office; they never block payment.
        if (jobberSyncEnabled_()) {
          pushBookingToJobber_(rowToLead(p.vals), p.sheetRow, receiptUrl);
          // Pick-then-pay: they chose their time before paying — put the job
          // on the calendar now and send the confirmation with the invite.
          if (typeof onlineAfterPaid_ === 'function') {
            try { onlineAfterPaid_(p.sheetRow, receiptUrl); } catch (e) { /* emailed from inside */ }
          }
        }
      } finally {
        paidRowRelease_(p.sheetRow);
      }
    } else if (!onlyRow && p.status === STATUS.STARTED && (now - p.ts) > ABANDONED_AFTER_MIN * 60000) {
      sheet.getRange(p.sheetRow, COL.STATUS).setValue(STATUS.ABANDONED);
      sendAbandonedEmail(rowToLead(p.vals));
    }
  });
}

function rowToLead(vals) {
  return {
    timestamp: vals[COL.TIMESTAMP - 1],
    name: vals[COL.NAME - 1],
    phone: vals[COL.PHONE - 1],
    email: vals[COL.EMAIL - 1],
    address: vals[COL.ADDRESS - 1],
    house: vals[COL.HOUSE - 1],
    sqft: vals[COL.SQFT - 1],
    stories: vals[COL.STORIES - 1],
    plan: vals[COL.PLAN - 1],
    outside: String(vals[COL.OUTSIDE - 1]).indexOf('Yes') === 0,
    fee: Number((String(vals[COL.OUTSIDE - 1]).match(/\+\$(\d+)/) || [])[1]) || 0,   // the fee this lead was charged
    zip: vals[COL.ZIP - 1],
    notes: vals[COL.NOTES - 1],
    base: vals[COL.BASE - 1],
    total: vals[COL.TOTAL - 1],
    deposit: vals[COL.DEPOSIT - 1],
    userAgent: vals[COL.USER_AGENT - 1],
    page: vals[COL.PAGE - 1],
  };
}

// Run this ONCE from the editor to install the every-minute payment checker.
function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'checkPendingPayments') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkPendingPayments').timeBased().everyMinutes(1).create();
  Logger.log('Payment checker installed — runs every minute.');
}

// ===== Emails =====

function escapeHtml(s) {
  var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(s).replace(/[&<>"']/g, function(c) { return map[c]; });
}

function row(label, value) {
  return '<tr><td style="padding:6px 0;color:#475467;width:170px;">' + label + '</td><td style="padding:6px 0;">' + value + '</td></tr>';
}

function rowBold(label, value) {
  return '<tr><td style="padding:6px 0;color:#475467;width:170px;">' + label + '</td><td style="padding:6px 0;"><strong>' + value + '</strong></td></tr>';
}

function statusBanner(color, text) {
  return '<div style="padding:12px 16px;border-radius:12px;background:' + color +
         ';color:#fff;font-weight:700;font-size:15px;margin-bottom:16px;">' + text + '</div>';
}

function quoteSummaryRows(data) {
  var total = Number(data.finalPrice || 0);
  var deposit = depositFor(data);
  var balance = Math.max(0, total - deposit);

  var html = '';
  html += row('Home type', escapeHtml(houseLabel(data.houseType)));
  if (data.sqft) html += row('Square footage', Number(data.sqft).toLocaleString());
  if (data.stories) html += row('Stories', escapeHtml(String(data.stories)));
  html += row('Plan', escapeHtml(data.planName || data.plan || ''));
  if (isRecurringPlan_(data.plan) || isRecurringPlan_(data.planName)) {
    html += row('Recurring', 'We come back every 6 months. ' + recurringPct_(data.basePrice, total - (data.outsideArea ? tripFee_(data) : 0)) + '% off this cleaning and every one after.');
  }
  if (data.zip) html += row('ZIP code', escapeHtml(String(data.zip)));
  if (data.outsideArea) html += row('Trip fee (outside area)', '+$' + tripFee_(data));
  html += rowBold('Total price', '$' + total);
  html += row(depositLabel(data.plan), '$' + deposit);
  html += rowBold('Balance on completion', '$' + balance);
  return html;
}

// Every input + every dollar line, for the office emails. Accepts a normalized
// object: {timestamp, house, sqft, stories, zip, outside, plan, base, total, deposit}.
function fullBreakdownRows(o) {
  var base = Number(o.base || 0);
  var total = Number(o.total || 0);
  var deposit = Number(o.deposit || 0);
  var fee = o.outside ? tripFee_(o) : 0;
  var planUpgrade = total - fee - base;
  var balance = Math.max(0, total - deposit);

  var html = '';
  html += sectionHead('Their inputs') + '<table style="border-collapse:collapse;width:100%;">';
  html += row('Home type', escapeHtml(String(o.house || '')));
  html += row('Square footage', o.sqft ? Number(o.sqft).toLocaleString() : 'n/a (flat-priced townhome)');
  html += row('Stories', o.stories ? escapeHtml(String(o.stories)) : 'n/a (flat-priced townhome)');
  html += row('ZIP code', escapeHtml(String(o.zip || '—')));
  html += row('Service area', o.outside ? 'Outside Cville/Albemarle (trip fee applies)' : 'In service area (no trip fee)');
  html += row('Plan chosen', escapeHtml(String(o.plan || '')));
  if (isRecurringPlan_(o.plan)) {
    html += rowBold('🔁 Recurring', 'YES. Every 6 months, ' + recurringPct_(base, total - fee) + '% off each cleaning. With a time picked, the Jobber job repeats on its own. If there is only a quote, set the repeat when you convert it.');
  }
  html += '</table>';

  html += sectionHead('Price math') + '<table style="border-collapse:collapse;width:100%;">';
  html += row('Base cleaning', '$' + base);
  if (planUpgrade > 0) html += row('Plan upgrade', '+$' + planUpgrade);
  if (planUpgrade < 0) html += row('Recurring discount (' + recurringPct_(base, total - fee) + '%)', '-$' + (-planUpgrade));
  html += row('Trip fee', fee ? '+$' + fee : '$0');
  html += rowBold('Total price', '$' + total);
  html += row(deposit >= total && total > 0 ? 'Paid in full (100%)' : 'Deposit (25%)', '$' + deposit);
  html += rowBold('Balance on completion', '$' + balance);
  html += '</table>';
  return html;
}

// Submission metadata footer (timestamp, device, page).
function metaFooter(o) {
  var device = String(o.userAgent || '');
  var short = /iPhone|iPad/.test(device) ? 'iPhone/iPad' :
              /Android/.test(device) ? 'Android' :
              /Macintosh/.test(device) ? 'Mac' :
              /Windows/.test(device) ? 'Windows PC' : (device ? 'Other' : '');
  var bits = [];
  if (o.timestamp) bits.push('Submitted ' + escapeHtml(String(o.timestamp)));
  if (short) bits.push('Device: ' + short);
  if (o.page) bits.push('Page: ' + escapeHtml(String(o.page)));
  bits.push('Full row in the CGP Booking Leads sheet.');
  return '<p style="margin-top:18px;font-size:12px;color:#667085;">' + bits.join('<br>') + '</p>';
}

function contactRows(name, phone, email, address) {
  var html = '';
  html += rowBold('Name', escapeHtml(name || 'Unknown'));
  html += row('Phone', '<a href="tel:' + escapeHtml(phone || '') + '">' + escapeHtml(phone || '') + '</a>');
  html += row('Email', '<a href="mailto:' + escapeHtml(email || '') + '">' + escapeHtml(email || '') + '</a>');
  if (address) html += row('Address', escapeHtml(address));
  return html;
}

function emailShell(inner) {
  return '<div style="font-family:Arial,sans-serif;color:#101828;max-width:560px;">' + inner + '</div>';
}

function sectionHead(text) {
  return '<h3 style="margin:18px 0 6px;font-size:13px;text-transform:uppercase;letter-spacing:0.08em;color:#475467;">' + text + '</h3>';
}

// --- "Checkout started" (instant, at pay-button click — NOT yet paid) ---
function sendCheckoutStartedEmail(data, priceCheck) {
  var name = data.name || 'Unknown';
  var deposit = depositFor(data);

  var inner = officeBanner_(data);
  var payWord = depositRateFor(data.plan) >= 1 ? ' full payment' : ' deposit';
  inner += statusBanner('#f59e0b', '⏳ Checkout started — NOT paid yet. You\'ll get a ✅ PAID email the moment the $' + deposit + payWord + ' lands.');
  inner += '<h2 style="margin:0 0 16px;color:#1d4ed8;">' + escapeHtml(name) + ' — $' + Number(data.finalPrice || 0) + ' quote</h2>';
  inner += sectionHead('Customer');
  inner += '<table style="border-collapse:collapse;width:100%;">' + contactRows(data.name, data.phone, data.email, data.address) + '</table>';
  inner += fullBreakdownRows({
    house: houseLabel(data.houseType), sqft: data.sqft, stories: data.stories,
    zip: data.zip, outside: !!data.outsideArea, fee: data.fee, plan: data.planName || data.plan,
    base: data.basePrice, total: data.finalPrice, deposit: deposit,
  });
  if (priceCheck) inner += '<p style="margin-top:10px;font-size:13px;color:' + (priceCheck.indexOf('✓') === 0 ? '#15803d' : '#b42318') + ';font-weight:700;">Price check: ' + escapeHtml(priceCheck) + '</p>';
  var notes = (data.notes || '').trim();
  if (notes) {
    inner += sectionHead('Customer notes');
    inner += '<p style="margin:0;line-height:1.5;white-space:pre-wrap;">' + escapeHtml(notes) + '</p>';
  }
  inner += metaFooter(data);

  MailApp.sendEmail({
    to: NOTIFICATION_EMAIL,
    subject: '⏳ Checkout started: ' + name + ' — $' + Number(data.finalPrice || 0) + ' (not paid yet)',
    htmlBody: emailShell(inner),
    replyTo: data.email || undefined,
    from: FROM_ADDRESS,
    name: FROM_NAME
  });
}

// --- "PAID" (instant, from the payment checker) ---
function sendPaidEmail(lead, receiptUrl) {
  var balance = Math.max(0, Number(lead.total || 0) - Number(lead.deposit || 0));
  var paidInFull = balance === 0 && Number(lead.total || 0) > 0;

  var inner = officeBanner_(lead);
  inner += statusBanner('#16a34a', '✅ PAID — $' + lead.deposit + (paidInFull ? ' PAID IN FULL. ' : ' deposit received. ') + 'This booking is real.');
  inner += '<h2 style="margin:0 0 16px;color:#1d4ed8;">' + escapeHtml(lead.name) + ' — $' + lead.total + ' ' + escapeHtml(String(lead.plan)) + '</h2>';
  inner += sectionHead('Customer');
  inner += '<table style="border-collapse:collapse;width:100%;">' + contactRows(lead.name, lead.phone, lead.email, lead.address) + '</table>';
  inner += fullBreakdownRows(lead);
  inner += sectionHead('Money status');
  inner += '<table style="border-collapse:collapse;width:100%;">';
  inner += rowBold(paidInFull ? 'Paid in full today' : 'Deposit paid today', '$' + lead.deposit);
  // Spelled out for the deposit inbox that records this payment in Jobber.
  inner += row('Paid on', Utilities.formatDate(new Date(), 'America/New_York', 'EEE, MMM d, yyyy h:mm a') + ' Eastern');
  var squareId = String(receiptUrl || '').split('?')[0].split('/').pop();
  if (squareId) inner += row('Square payment ID', escapeHtml(squareId));
  inner += rowBold('Balance to collect on completion', '$' + balance);
  inner += '</table>';
  if (receiptUrl) {
    inner += '<p style="margin:16px 0 0;"><a href="' + receiptUrl + '" style="display:inline-block;padding:12px 20px;background:#1d4ed8;color:#fff;text-decoration:none;border-radius:10px;font-weight:700;">View payment in Square</a></p>';
  }
  inner += '<p style="margin-top:16px;font-size:13px;color:#475467;">They picked their date before paying — the 📅 booking email with the time follows in a moment (or, if they skipped the date, when they pick one). ' +
           'Nothing to approve in Jobber: a booking with a time goes straight in as a job. ' +
           'If they skipped the date, a quote holds their price until you set a time with them.</p>';
  // What the customer saw when they paid: the order card and the page
  // screenshot the booking page stored (same images CompanyCam gets).
  var inlineImages = {};
  try {
    var shots = ccSnapshotsFor_(lead);
    var shotHtml = '';
    shots.forEach(function (img, i) {
      var res = UrlFetchApp.fetch(img.u, { muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) return;
      var cid = 'snap' + i;
      inlineImages[cid] = res.getBlob().setName((img.n || cid) + '.jpg');
      shotHtml += '<p style="margin:0 0 12px;"><a href="' + escapeHtml(img.u) + '"><img src="cid:' + cid +
                  '" alt="' + escapeHtml(img.n === 'booking-page' ? 'Booking page screenshot' : 'Order summary') +
                  '" style="display:block;width:100%;max-width:560px;height:auto;border:1px solid #e4e7ec;border-radius:10px;"></a></p>';
    });
    if (shotHtml) inner += sectionHead('What they saw when they paid') + shotHtml;
  } catch (e) { /* pictures are a nice-to-have; the PAID email always goes */ }
  inner += metaFooter(lead);

  var mail = {
    to: NOTIFICATION_EMAIL,
    subject: '✅ PAID: ' + lead.name + ' — $' + lead.deposit + (paidInFull ? ' PAID IN FULL' : ' deposit in ($' + lead.total + ' total)'),
    htmlBody: emailShell(inner),
    replyTo: lead.email || undefined,
    from: FROM_ADDRESS,
    name: FROM_NAME
  };
  // Every real payment is copied to the deposit inbox (Script Property
  // ONLINE_DEPOSIT_CC, 2026-11-18). One email per payment; tests never copy.
  var depositCc = (typeof onlineDepositCc_ === 'function' && !/^\s*ZZZ/i.test(String(lead.name || ''))) ? onlineDepositCc_() : '';
  if (depositCc) mail.cc = depositCc;
  if (Object.keys(inlineImages).length) mail.inlineImages = inlineImages;
  MailApp.sendEmail(mail);
}

// --- "Abandoned" (instant once the 45-minute window passes) ---
function sendAbandonedEmail(lead) {
  var inner = '';
  inner += statusBanner('#dc2626', '📞 Abandoned checkout — quoted but never paid. Worth a follow-up call.');
  inner += '<h2 style="margin:0 0 16px;color:#1d4ed8;">' + escapeHtml(lead.name) + ' — $' + lead.total + ' quote on the table</h2>';
  inner += sectionHead('Customer');
  inner += '<table style="border-collapse:collapse;width:100%;">' + contactRows(lead.name, lead.phone, lead.email, lead.address) + '</table>';
  inner += fullBreakdownRows(lead);
  var notes = String(lead.notes || '').trim();
  if (notes) {
    inner += sectionHead('Their notes');
    inner += '<p style="margin:0;line-height:1.5;white-space:pre-wrap;">' + escapeHtml(notes) + '</p>';
  }
  inner += '<p style="margin-top:16px;font-size:13px;color:#475467;">If they pay later, this flips to ✅ PAID automatically — no action needed on the sheet.</p>';
  inner += metaFooter(lead);

  MailApp.sendEmail({
    to: NOTIFICATION_EMAIL,
    subject: '📞 Follow up: ' + lead.name + ' — quoted $' + lead.total + ', didn\'t pay',
    htmlBody: emailShell(inner),
    replyTo: lead.email || undefined,
    from: FROM_ADDRESS,
    name: FROM_NAME
  });
}

// --- Buyer confirmation (unchanged behavior, fired by thanks.html) ---
function buildBuyerEmailHtml(data) {
  var name = escapeHtml(data.name || 'there');
  var firstName = name.split(' ')[0];
  var deposit = depositFor(data);

  var inner = '';
  inner += '<h2 style="margin:0 0 8px;color:#1d4ed8;">Thanks, ' + firstName + '! Your $' + deposit +
           (depositRateFor(data.plan) >= 1 ? ' payment is in — you\'re paid in full.' : ' deposit is in.') + '</h2>';
  inner += '<p style="margin:0 0 18px;color:#475467;line-height:1.5;">';
  inner += 'You are on the books for your gutter cleaning, and your service date is set. Our crew will take it from there - you will get a reminder before we head your way.';
  inner += '</p>';
  inner += sectionHead('Your quote');
  inner += '<table style="border-collapse:collapse;width:100%;">' + quoteSummaryRows(data) + '</table>';
  inner += '<p style="margin-top:22px;font-size:13px;color:#475467;line-height:1.5;">';
  inner += 'Questions? Just reply to this email - it goes straight to our office.';
  inner += '</p>';
  inner += '<p style="margin-top:22px;font-size:12px;color:#98a2b3;">Charlottesville Gutter Pros</p>';
  return emailShell(inner);
}

function sendBuyerConfirmationEmail(data) {
  var to = data.email;
  if (!to) return;
  MailApp.sendEmail({
    to: to,
    subject: 'Your gutter cleaning booking is confirmed',
    htmlBody: buildBuyerEmailHtml(data),
    replyTo: NOTIFICATION_EMAIL,
    from: FROM_ADDRESS,
    name: FROM_NAME
  });
}

// ===== One-off helpers =====

// Run manually to confirm the Square connection works end-to-end.
// Logs a test payment-link URL (open it, DON'T pay it).
function testSquareConnection() {
  var link = createSquareCheckout({
    planName: 'Connection Test',
    finalPrice: 100,
    deposit: 25,
    email: NOTIFICATION_EMAIL,
  });
  Logger.log('Square OK — test checkout link: ' + link.url + ' (order ' + link.orderId + ')');
}

function setupSheet() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var headers = [
    'Timestamp', 'Name', 'Phone', 'Email', 'Address',
    'Home type', 'Sq ft', 'Stories', 'Plan', 'Outside area',
    'Notes', 'Base price', 'Final price', 'User agent', 'Page',
    'ZIP', 'Deposit', 'Status', 'Square order', 'Paid at',
    'Payment', 'Price check'
  ];

  sheet.getRange(1, 1, 1, LAST_COL).setValues([headers]);
  sheet.setFrozenRows(1);

  var header = sheet.getRange(1, 1, 1, LAST_COL);
  header.setFontWeight('bold');
  header.setFontColor('#ffffff');
  header.setBackground('#1d4ed8');
  header.setHorizontalAlignment('left');
  header.setVerticalAlignment('middle');
  sheet.setRowHeight(1, 36);

  // Base price = L, Final price = M, Deposit = Q.
  ['L', 'M', 'Q'].forEach(function(col) {
    sheet.getRange(col + '2:' + col).setNumberFormat('"$"#,##0');
  });
  sheet.getRange('A2:A').setNumberFormat('yyyy-mm-dd hh:mm');
  sheet.getRange('T2:T').setNumberFormat('yyyy-mm-dd hh:mm');

  var range = sheet.getRange(1, 1, Math.max(2, sheet.getLastRow()), LAST_COL);
  range.getBandings().forEach(function(b) { b.remove(); });
  var banding = range.applyRowBanding(SpreadsheetApp.BandingTheme.BLUE, true, false);
  banding.setHeaderRowColor('#1d4ed8');
  banding.setFirstRowColor('#ffffff');
  banding.setSecondRowColor('#f1f5fb');

  var existing = sheet.getFilter();
  if (existing) existing.remove();
  sheet.getRange(1, 1, sheet.getMaxRows(), LAST_COL).createFilter();

  for (var c = 1; c <= LAST_COL; c++) {
    sheet.autoResizeColumn(c);
  }
}

// ===========================================================================
// COMPANYCAM BOOKING SNAPSHOTS
// ===========================================================================
// At pay-click the booking page captures two images — a literal screenshot of
// the filled-out quote card and a drawn "Order Summary" card — and POSTs them
// here (action:'snapshot'). The images are stored in the public Supabase
// bucket `booking-snapshots` (CompanyCam ingests photos by public URL, and its
// image proxy keeps referencing the source URL afterwards, so objects must
// stay put) and a row is queued in the CC Photo Queue tab.
//
// Every hour ccSyncSnapshots() attaches the queued photos to the customer's
// CompanyCam project — but only once the deposit is PAID (an abandoned
// checkout must never drop "what they ordered" photos into an existing
// client's project) and a CompanyCam project exists at that address.
//
// Script Properties used: SUPABASE_URL (shared with SpecialNotes.gs),
// SUPABASE_SERVICE_KEY, CC_ACCESS_TOKEN.

const CC_API_BASE = 'https://api.companycam.com/v2';
const CC_BUCKET = 'booking-snapshots';
const CC_QUEUE_SHEET_NAME = 'CC Photo Queue';
const CC_QUEUE_MAX_AGE_DAYS = 45;
const CC_QUEUE_SCAN_ROWS = 200;  // pending queue rows examined per hourly run
const CC_LEAD_SCAN_ROWS = 600;   // recent lead rows searched for the PAID match

const CC_STATUS = {
  WAITING: '⏳ Waiting',
  DONE: '✅ Uploaded',
  EXPIRED: '⌛ Expired (never matched)',
};

// Queue sheet columns (1-based).
const CC_QCOL = { TS: 1, ADDRESS: 2, ZIP: 3, IMAGES: 4, STATUS: 5, PROJECT: 6,
                  UPLOADED: 7, NOTE: 8 };

// Street suffixes vary between systems ("Drive" vs "Dr"), so the address key
// drops them: house number + first 6 chars of the street name + ZIP. Ported
// from companycam_labels.py in the jobber-dashboard repo — keep them in step.
const CC_ADDR_SUFFIXES = { street: 1, st: 1, road: 1, rd: 1, drive: 1, dr: 1,
  lane: 1, ln: 1, avenue: 1, ave: 1, court: 1, ct: 1, circle: 1, cir: 1,
  place: 1, pl: 1, trail: 1, trl: 1, boulevard: 1, blvd: 1, highway: 1,
  hwy: 1, way: 1, terrace: 1, ter: 1, run: 1 };

function ccAddrKey_(street, postal) {
  var s = String(street || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ')
            .replace(/ +/g, ' ').trim();
  if (!s) return null;
  var parts = s.split(' ');
  var num = /^\d+$/.test(parts[0]) ? parts[0] : '';
  var words = parts.slice(1).filter(function(w) {
    return !CC_ADDR_SUFFIXES[w] && !/^\d+$/.test(w);
  });
  var stem = words.length ? words[0].slice(0, 6) : '';
  var zip5 = String(postal || '').replace(/[^0-9]/g, '').slice(0, 5);
  return (num && stem) ? num + '|' + stem + '|' + zip5 : null;
}

function ccQueueSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(CC_QUEUE_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(CC_QUEUE_SHEET_NAME);
    sheet.appendRow(['Timestamp', 'Address', 'ZIP', 'Images', 'Status',
                     'CC project', 'Uploaded', 'Note']);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, 8).setFontWeight('bold')
         .setFontColor('#ffffff').setBackground('#1d4ed8');
  }
  return sheet;
}

// doPost action:'snapshot' — store the images, queue the row.
function ccSaveSnapshot_(data) {
  var address = String(data.address || '').trim().slice(0, 200);
  var zip = String(data.zip || '').replace(/\D/g, '').slice(0, 5);
  var images = (data.images || []).slice(0, 2);
  if (!address || !images.length) return { ok: false, error: 'missing address or images' };

  var stored = [];
  for (var i = 0; i < images.length; i++) {
    var img = images[i] || {};
    var m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(img.data || ''));
    if (!m || m[2].length > 4000000) continue; // ~3MB decoded cap per image
    var name = String(img.name || 'photo').replace(/[^a-z0-9-]/gi, '').slice(0, 40) || 'photo';
    var path = Utilities.formatDate(new Date(), SCHED_TZ_FOR_EVENTS, 'yyyy-MM') + '/' +
               Utilities.getUuid() + '-' + name + (m[1] === 'png' ? '.png' : '.jpg');
    var url = ccStorageUpload_(path, Utilities.base64Decode(m[2]), 'image/' + m[1]);
    stored.push({ n: name, u: url });
  }
  if (!stored.length) return { ok: false, error: 'no valid images' };

  ccQueueSheet_().appendRow([new Date(), address, zip, JSON.stringify(stored),
                             CC_STATUS.WAITING, '', 0, '']);
  return { ok: true, saved: stored.length };
}

// The stored images for this lead's address: the newest queue row from the
// last day, whatever its CompanyCam status. [] when the page sent none.
function ccSnapshotsFor_(lead) {
  var key = ccAddrKey_(lead.address, lead.zip);
  if (!key) return [];
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CC_QUEUE_SHEET_NAME);
  if (!sheet) return [];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var firstRow = Math.max(2, lastRow - 49);
  var rows = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, 8).getValues();
  var now = new Date();
  for (var i = rows.length - 1; i >= 0; i--) {
    var ts = new Date(rows[i][CC_QCOL.TS - 1]);
    if (isNaN(ts) || (now - ts) > 86400000) continue;
    if (ccAddrKey_(rows[i][CC_QCOL.ADDRESS - 1], rows[i][CC_QCOL.ZIP - 1]) !== key) continue;
    try { return (JSON.parse(rows[i][CC_QCOL.IMAGES - 1]) || []).filter(function (x) { return x && x.u; }); }
    catch (e) { return []; }
  }
  return [];
}

// Run by hand from the editor: stores two tiny test images for a made-up
// address, then sends the PAID email for it. ZZZ name, so the deposit inbox
// is not copied. Checks the pictures arrive in the email.
function paidEmailSnapshotCheck() {
  var px = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  var saved = ccSaveSnapshot_({ address: '999 Zzztest Lane', zip: '22901',
    images: [{ name: 'order-summary', data: px }, { name: 'booking-page', data: px }] });
  SpreadsheetApp.flush();
  var lead = { name: 'ZZZ Snapshot Test', phone: '434-422-4700', email: '', address: '999 Zzztest Lane',
    house: 'Simple house', sqft: 1200, stories: 2, plan: 'Basic Cleaning', outside: false, fee: 0,
    zip: '22901', notes: '', base: 154, total: 154, deposit: 39, userAgent: '', page: '' };
  var found = ccSnapshotsFor_(lead);
  sendPaidEmail(lead, '');
  Logger.log('saved: ' + JSON.stringify(saved) + ' | found for the email: ' + found.length);
  return found.length;
}

// Upload bytes to the public Supabase bucket; returns the public URL.
function ccStorageUpload_(path, bytes, contentType) {
  var props = PropertiesService.getScriptProperties();
  var base = String(props.getProperty('SUPABASE_URL') || '').replace(/\/$/, '');
  var key = props.getProperty('SUPABASE_SERVICE_KEY');
  if (!base || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY not set');

  var res = UrlFetchApp.fetch(base + '/storage/v1/object/' + CC_BUCKET + '/' + path, {
    method: 'post',
    headers: { 'Authorization': 'Bearer ' + key, 'apikey': key },
    contentType: contentType,
    payload: bytes,
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() >= 300) {
    throw new Error('Storage upload failed: ' + res.getResponseCode() + ' ' +
                    res.getContentText().slice(0, 200));
  }
  return base + '/storage/v1/object/public/' + CC_BUCKET + '/' + path;
}

// Hourly trigger: attach queued snapshots to their CompanyCam projects.
function ccSyncSnapshots() {
  var token = PropertiesService.getScriptProperties().getProperty('CC_ACCESS_TOKEN');
  if (!token) return;

  var sheet = ccQueueSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return;

  var firstRow = Math.max(2, lastRow - CC_QUEUE_SCAN_ROWS + 1);
  var rows = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, 8).getValues();
  var paidByKey = null; // built lazily — most runs have nothing waiting
  var now = new Date();

  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][CC_QCOL.STATUS - 1]) !== CC_STATUS.WAITING) continue;
    var sheetRow = firstRow + i;
    var ts = new Date(rows[i][CC_QCOL.TS - 1]);

    var key = ccAddrKey_(rows[i][CC_QCOL.ADDRESS - 1], rows[i][CC_QCOL.ZIP - 1]);
    var tooOld = isNaN(ts) || (now - ts) > CC_QUEUE_MAX_AGE_DAYS * 86400000;
    if (!key || tooOld) {
      sheet.getRange(sheetRow, CC_QCOL.STATUS).setValue(CC_STATUS.EXPIRED);
      if (!key) sheet.getRange(sheetRow, CC_QCOL.NOTE).setValue('unusable address');
      continue;
    }

    if (!paidByKey) paidByKey = ccPaidLeadsByAddrKey_();
    var lead = paidByKey[key];
    if (!lead) {
      sheet.getRange(sheetRow, CC_QCOL.NOTE).setValue('waiting for payment');
      continue;
    }

    var project;
    try {
      project = ccFindProject_(token, key);
    } catch (err) {
      sheet.getRange(sheetRow, CC_QCOL.NOTE).setValue(String(err).slice(0, 200));
      continue;
    }
    if (!project) {
      sheet.getRange(sheetRow, CC_QCOL.NOTE).setValue('paid — waiting for CompanyCam project');
      continue;
    }

    var imgs;
    try { imgs = JSON.parse(rows[i][CC_QCOL.IMAGES - 1]) || []; } catch (e) { imgs = []; }
    var done = Number(rows[i][CC_QCOL.UPLOADED - 1]) || 0;
    var failed = false;
    for (var j = done; j < imgs.length; j++) {
      try {
        // The description goes on the first photo (the Order Summary card)
        // only, so the project feed doesn't show the same text twice.
        ccUploadPhoto_(token, project.id, imgs[j], ts,
                       j === 0 ? ccPhotoDescription_(lead) : '');
        done++;
        sheet.getRange(sheetRow, CC_QCOL.UPLOADED).setValue(done);
      } catch (err) {
        sheet.getRange(sheetRow, CC_QCOL.NOTE).setValue(String(err).slice(0, 200));
        failed = true;
        break;
      }
    }
    if (!failed && done >= imgs.length) {
      sheet.getRange(sheetRow, CC_QCOL.STATUS).setValue(CC_STATUS.DONE);
      sheet.getRange(sheetRow, CC_QCOL.PROJECT)
           .setValue((project.name || '') + ' (' + project.id + ')');
      sheet.getRange(sheetRow, CC_QCOL.NOTE).setValue('');
    }
  }
}

// Newest PAID lead row per address key, from the recent slice of the leads sheet.
function ccPaidLeadsByAddrKey_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var lastRow = sheet.getLastRow();
  var map = {};
  if (lastRow < 2) return map;
  var firstRow = Math.max(2, lastRow - CC_LEAD_SCAN_ROWS + 1);
  var values = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, LAST_COL).getValues();
  values.forEach(function(vals) {
    if (String(vals[COL.STATUS - 1]) !== STATUS.PAID) return;
    var k = ccAddrKey_(vals[COL.ADDRESS - 1], vals[COL.ZIP - 1]);
    if (k) map[k] = rowToLead(vals); // later rows overwrite → newest wins
  });
  return map;
}

// Search CompanyCam for the project at this address. Tries "number stem",
// then the stem alone; candidates are exact-matched on the full address key.
// Multiple projects at one address → the most recently created wins.
function ccFindProject_(token, addrKey) {
  var parts = addrKey.split('|');
  var queries = [parts[0] + ' ' + parts[1], parts[1]];
  for (var q = 0; q < queries.length; q++) {
    var res = ccRequest_(token, 'get',
        '/projects?per_page=50&query=' + encodeURIComponent(queries[q]), null) || [];
    var newest = null;
    for (var i = 0; i < res.length; i++) {
      var a = res[i].address || {};
      if (ccAddrKey_(a.street_address_1, a.postal_code) !== addrKey) continue;
      if (!newest || Number(res[i].created_at || 0) > Number(newest.created_at || 0)) {
        newest = res[i];
      }
    }
    if (newest) return newest;
  }
  return null;
}

function ccUploadPhoto_(token, projectId, img, capturedAt, description) {
  var when = (capturedAt instanceof Date && !isNaN(capturedAt)) ? capturedAt : new Date();
  var body = { photo: {
    uri: img.u,
    captured_at: Math.floor(when.getTime() / 1000),
  } };
  if (description) body.photo.description = description;
  ccRequest_(token, 'post', '/projects/' + projectId + '/photos', body);
}

function ccPhotoDescription_(lead) {
  var deposit = Number(lead.deposit || 0);
  var balance = Math.max(0, Number(lead.total || 0) - deposit);
  var bits = ['Booked online — ' + String(lead.plan || 'gutter cleaning')];
  bits.push(balance === 0 && deposit > 0
    ? '$' + lead.total + ' total · PAID IN FULL online · $0 due on completion'
    : '$' + lead.total + ' total · $' + deposit + ' deposit paid · $' + balance + ' due on completion');
  var home = [String(lead.house || '')];
  if (lead.sqft) home.push(lead.sqft + ' sq ft');
  if (lead.stories) home.push(lead.stories + ' stories');
  bits.push(home.filter(String).join(', '));
  var notes = String(lead.notes || '').trim();
  if (notes) bits.push('Customer notes: ' + notes);
  return bits.join('\n').slice(0, 900);
}

function ccRequest_(token, method, path, body) {
  var options = {
    method: method,
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' },
    muteHttpExceptions: true,
  };
  if (body) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(body);
  }
  var res = UrlFetchApp.fetch(CC_API_BASE + path, options);
  var code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error('CompanyCam API ' + code + ' — ' + res.getContentText().slice(0, 200));
  }
  var text = res.getContentText();
  return text ? JSON.parse(text) : null;
}

// Bootstrap, called from the every-minute payment checker: installs the hourly
// sync trigger the first minute this code is live — no editor visit needed.
function ccEnsureSnapshotTrigger_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('CC_SNAPSHOT_TRIGGER_V1')) return;
  var exists = ScriptApp.getProjectTriggers().some(function(t) {
    return t.getHandlerFunction() === 'ccSyncSnapshots';
  });
  if (!exists) {
    ScriptApp.newTrigger('ccSyncSnapshots').timeBased().everyHours(1).create();
  }
  props.setProperty('CC_SNAPSHOT_TRIGGER_V1', '1');
}
