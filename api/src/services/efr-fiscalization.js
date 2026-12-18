'use strict';

/*
 * FISCALIZATION THROUGH THE efsta FISCAL REGISTER - the part the rest of
 * Posnic calls.
 *
 *   afterSaleSaved(saleId, context)       a sale was added or edited
 *   afterSalesDeleted(sales, context)     sales were deleted (voided)
 *   afterSaleReturned(saleId, context)    lines of a sale were returned
 *   recordEvent(context, event)           opening balance, pay-in/out, Z/X
 *                                         report, login/logout, zero receipt
 *   reprint(saleId, context, actor)       a receipt is printed again (FR, SE)
 *   retry(db, scope)                      resend what is waiting
 *
 * OFF UNTIL THE SHOP TURNS IT ON (AGENTS.md, Optional features). With no
 * settings row, or `enabled` false, every call returns null and touches
 * nothing - not even the journal.
 *
 * NEVER FAILS A SALE. The sale is committed before any of this runs; an EFR
 * that is down, slow or refusing must not turn a paid sale into an error on
 * the till. What happens instead is recorded on the sale as `efr` (status
 * registered / pending / rejected, with the EFR's own message), returned to
 * the caller so the till can tell the cashier, and retried in the
 * background.
 *
 * THE COUNTRY decides which extra fields and procedures apply (see
 * services/efr-countries.js): the German TSE start, operator tax numbers in
 * Belgium, Croatia and Slovenia, reprint registration in France and Sweden,
 * fiscal printers in Italy, Poland, Slovakia, Lithuania and Hungary ...
 *
 * Settings live in `efr_settings`, one row per shop branch, local-only: the
 * EFR runs on (or next to) the till, so its address and terminal number are
 * facts about this installation, like a printer.
 */

const {
  createEfrClient,
  DEFAULT_URL,
  DEFAULT_TIMEOUT_MS,
  normalizeBaseUrl,
} = require('./efr-client');
const receipt = require('./efr-receipt');
const { AUTO, COUNTRIES, countryProfile } = require('./efr-countries');
const { buildConfig } = require('./efr-config');
const journal = require('./efr-fiscal-journal');
const { installationTag, adoptUnresolved } = require('../utils/installation-tag');
const { fiscalWritePipeline, saleBusinessDateBetween } = require('../helpers/sale-business-date');
const LATEST_DATE = new Date(8640000000000000);

const { PAYMENT_GROUPS, DEFAULT_PAYMENT_GROUP, DEFAULT_NON_TAXABLE_GROUP } = receipt;
/* The sale's own operator: id and name of one person (efr-receipt.saleActor). */
const { saleActor } = receipt;

const SETTINGS = 'efr_settings';
const RETRY_INTERVAL_MS = 60 * 1000;
/* How long a checkout waits for the EFR before the till gets "pending" and the
   drain carries on in the background. */
const CHECKOUT_BUDGET_MS = Number(process.env.EFR_CHECKOUT_BUDGET_MS) || 20 * 1000;
/* Deleting, cancelling, refunding and the cash register wait no longer than this. */
const HOOK_BUDGET_MS = Number(process.env.EFR_HOOK_BUDGET_MS) || 5 * 1000;
/* How far back the sweep looks for sales of this till deleted on another one. */
const DELETED_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const DELETED_PAGE = 200;

const DEFAULTS = Object.freeze({
  enabled: false,
  country: '',
  url: DEFAULT_URL,
  timeout_ms: DEFAULT_TIMEOUT_MS,
  tl: '1',
  tt: '1',
  tax_id: '',
  test: false,
  tax_groups: {},
  payment_groups: {},
  default_payment_group: DEFAULT_PAYMENT_GROUP,
  non_taxable_group: DEFAULT_NON_TAXABLE_GROUP,
  operator_tins: {},
  operator_ssns: {},
  // This till registers sales that carry no till stamp (see ownerOf).
  claim_unstamped: true,
  // Operators (user id or name) whose receipts are training receipts (ESR.Test).
  training_operators: [],
  // POST /cfg (company, location, terminal, DE input devices) from Posnic's data.
  send_config: false,
  // Cmp.TIN (DE Steuernummer) or Cmp.Org (SE organisation number) for /cfg.
  company_number: '',
});

/* How often a till on "country: AUTO" asks the EFR again which country it is for. */
const COUNTRY_CHECK_MS = 10 * 60 * 1000;

function isTrue(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function scopeOf(context = {}) {
  const license = context.licenseId || context.license;
  const branchId = context.branchId || context.branch_id;
  if (!license || !branchId) {
    return null;
  }
  return { license: String(license), branchId: String(branchId) };
}

/* "20=A, 10=B" or { "20": "A" } -> { "20": "A" } */
function parseMap(value, normalizeValue) {
  let entries = [];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    entries = Object.entries(value);
  } else if (typeof value === 'string') {
    entries = value
      .split(/[,;\n]/)
      .map((part) => part.split('='))
      .filter((pair) => pair.length === 2);
  }
  const out = {};
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey).trim().replace(/%$/, '');
    const mapped = normalizeValue(String(rawValue).trim());
    if (key && mapped) {
      out[key] = mapped;
    }
  }
  return out;
}

function normalizeTaxKey(map) {
  const out = {};
  for (const [key, value] of Object.entries(map)) {
    const rate = Number(key);
    out[Number.isFinite(rate) ? String(Math.round(rate * 100) / 100) : key] = value;
  }
  return out;
}

function validationError(message) {
  return Object.assign(new Error(message), { code: 'efr_settings_invalid', status: 400 });
}

function identifier(value) {
  if (/^[A-Za-z0-9 ./-]{1,40}$/.test(value)) {
    return value;
  }
  return '';
}

/** Clean, validated settings from a form or API body. Throws on bad input. */
function normalizeSettings(input = {}, previous = DEFAULTS) {
  const merged = { ...DEFAULTS, ...previous, ...input };
  const url = normalizeBaseUrl(merged.url);
  const timeout = Number(merged.timeout_ms);
  if (!Number.isFinite(timeout) || timeout < 1000 || timeout > 120000) {
    throw validationError('EFR timeout must be between 1000 and 120000 ms');
  }
  const country = String(merged.country || '')
    .trim()
    .toUpperCase();
  if (country && country !== AUTO && !COUNTRIES[country]) {
    throw validationError('Unknown EFR country');
  }
  const tl = String(merged.tl ?? '').trim();
  const tt = String(merged.tt ?? '').trim();
  if (!/^[A-Za-z0-9_./-]{1,40}$/.test(tl)) {
    throw validationError('Location number (TL) is required');
  }
  if (!/^[A-Za-z0-9_./-]{1,40}$/.test(tt)) {
    throw validationError('Terminal number (TT) is required');
  }
  const defaultGroup = String(merged.default_payment_group || DEFAULT_PAYMENT_GROUP).trim();
  if (!PAYMENT_GROUPS.includes(defaultGroup)) {
    throw validationError('Unknown default payment group');
  }
  const nonTaxable = String(merged.non_taxable_group || DEFAULT_NON_TAXABLE_GROUP).trim();
  if (!/^[A-Za-z0-9]{1,10}$/.test(nonTaxable)) {
    throw validationError('Tax group for pay-in/out must be letters or digits');
  }
  return {
    enabled: isTrue(merged.enabled),
    country,
    url,
    timeout_ms: Math.round(timeout),
    tl,
    tt,
    tax_id: String(merged.tax_id || '')
      .trim()
      .slice(0, 40),
    test: isTrue(merged.test),
    tax_groups: normalizeTaxKey(
      parseMap(merged.tax_groups, (group) => (/^[A-Za-z0-9 ]{1,10}$/.test(group) ? group : ''))
    ),
    payment_groups: parseMap(merged.payment_groups, (group) =>
      PAYMENT_GROUPS.includes(group) ? group : ''
    ),
    default_payment_group: defaultGroup,
    non_taxable_group: nonTaxable,
    operator_tins: parseMap(merged.operator_tins, identifier),
    operator_ssns: parseMap(merged.operator_ssns, identifier),
    claim_unstamped: merged.claim_unstamped === undefined ? true : isTrue(merged.claim_unstamped),
    training_operators: operatorList(merged.training_operators),
    send_config: isTrue(merged.send_config),
    company_number: identifier(String(merged.company_number || '').trim()),
  };
}

/* "anna, 64f0..." or ["anna"] -> ["anna", "64f0..."]: user names or ids. */
function operatorList(value) {
  const parts = Array.isArray(value) ? value : String(value || '').split(/[,;\n]/);
  const out = [];
  for (const part of parts) {
    const entry = String(part ?? '')
      .trim()
      .slice(0, 80);
    if (entry && !out.some((known) => known.toLowerCase() === entry.toLowerCase())) {
      out.push(entry);
    }
    if (out.length >= 100) {
      break;
    }
  }
  return out;
}

/*
 * "AUTO" follows the country the EFR reports (GET /state), stored as
 * efr_country. Everything below works with the resolved country; the choice
 * itself is kept in country_choice for the settings page.
 */
function resolveCountry(values) {
  const choice = String(values.country || '').toUpperCase();
  /* A country the EFR at another address reported says nothing about this
     one: the detection counts only for the URL it was asked at. */
  const detected =
    values.efr_country_url === values.url ? String(values.efr_country || '').toUpperCase() : '';
  const country = choice === AUTO ? (COUNTRIES[detected] ? detected : '') : choice;
  return { ...values, country, country_choice: choice };
}

async function readSettings(db, scope) {
  if (!scope) {
    return resolveCountry({ ...DEFAULTS });
  }
  const row = await db
    .collection(SETTINGS)
    .findOne({ license: scope.license, branch_id: scope.branchId });
  if (!row) {
    return resolveCountry({ ...DEFAULTS });
  }
  const { _id, license, branch_id, updated_at, updated_by, ...values } = row;
  return resolveCountry({ ...DEFAULTS, ...values });
}

async function writeSettings(db, scope, input, { userId = '' } = {}) {
  const stored = await readSettings(db, scope);
  // The choice (AUTO or a code) is what the form edits, not the resolved country.
  const previous = { ...stored, country: stored.country_choice };
  const settings = normalizeSettings(input, previous);
  /* From this moment on every finished sale must reach the EFR - also those
     written by paths that never call afterSaleSaved. The sweep reads it. */
  if (!settings.enabled) {
    settings.enabled_at = null;
  } else if (previous.enabled && previous.enabled_at) {
    settings.enabled_at = previous.enabled_at;
  } else {
    settings.enabled_at = new Date();
  }
  await db.collection(SETTINGS).updateOne(
    { license: scope.license, branch_id: scope.branchId },
    {
      $set: { ...settings, updated_at: new Date(), updated_by: String(userId || '') },
      $setOnInsert: { license: scope.license, branch_id: scope.branchId },
    },
    { upsert: true }
  );
  if (settings.enabled) {
    remember(db, scope);
  } else {
    forget(scope);
  }
  countryChecked.delete(scopeKey(scope));
  configSent.delete(scopeKey(scope));
  let saved = await readSettings(db, scope);
  if (saved.enabled) {
    // AUTO: which country the EFR is for, before the next sale needs it.
    if (saved.country_choice === AUTO) {
      await quietly('country check', () => checkCountry(db, scope, saved, { force: true }));
      saved = await readSettings(db, scope);
    }
    // The receipt header, when the shop asked Posnic to send it.
    if (saved.send_config) {
      await quietly('config', () => sendConfig(db, scope, saved, { force: true }));
      saved = await readSettings(db, scope);
    }
  }
  return saved;
}

const countryChecked = new Map();

/*
 * Ask the EFR which country it is for. Stored as efr_country: AUTO follows it,
 * a fixed country is compared with it on the settings page. Returns the
 * country, or '' when the EFR did not say.
 */
async function checkCountry(db, scope, settings, { force = false, state = null } = {}) {
  const key = scopeKey(scope);
  const last = countryChecked.get(key) || 0;
  if (!state && !force && Date.now() - last < COUNTRY_CHECK_MS) {
    return settings.efr_country || '';
  }
  countryChecked.set(key, Date.now());
  const answer =
    state ||
    (await createEfrClient({
      url: settings.url,
      timeoutMs: Math.min(settings.timeout_ms, 5000),
    }).state());
  const country = answer && answer.reachable ? String(answer.country || '') : '';
  const sameUrl = settings.efr_country_url === settings.url;
  if (country && (country !== settings.efr_country || !sameUrl)) {
    /* Only while the branch still points at the EFR that answered: a late
       answer from the previous address must not come back as this one's. */
    await db.collection(SETTINGS).updateOne(
      { license: scope.license, branch_id: scope.branchId, url: settings.url },
      {
        $set: { efr_country: country, efr_country_url: settings.url, efr_country_at: new Date() },
      }
    );
  }
  // A failed check keeps the country this same EFR reported before.
  return country || (sameUrl ? settings.efr_country || '' : '');
}

const configSent = new Map();
const configSending = new Map();

async function branchHandsets(db, scope) {
  const { ObjectId } = require('mongodb');
  const ids = [scope.branchId];
  if (ObjectId.isValid(scope.branchId)) {
    ids.push(new ObjectId(scope.branchId));
  }
  return db
    .collection('handsets')
    .find({ branch_id: { $in: ids }, revoked: { $ne: true } })
    .limit(200)
    .toArray();
}

/* Which EFR terminal a Cfg went to. */
function configTarget(settings) {
  return `${settings.url}|${settings.tl}|${settings.tt}`;
}

function sameDevices(a, b) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/*
 * POST /cfg with what Posnic knows about the branch, once per process start,
 * on every settings save, and again when the paired handhelds change. The
 * outcome is kept for the settings page and names the devices the EFR knows.
 */
async function sendConfig(db, scope, settings, { force = false } = {}) {
  if (!settings.send_config) {
    return null;
  }
  const key = scopeKey(scope);
  // One submission at a time: a second caller waits for the first.
  const running = configSending.get(key);
  if (running) {
    return running;
  }
  const attempt = (async () => {
    const body = buildConfig(
      settings,
      await loadBranch(db, scope),
      await branchHandsets(db, scope)
    );
    const devices = (body.Cfg.Dev || []).map((dev) => dev.Id);
    const target = configTarget(settings);
    const done = configSent.get(key);
    if (!force && done && done.target === target && sameDevices(done.devices, devices)) {
      return done;
    }
    const client = createEfrClient({ url: settings.url, timeoutMs: effectiveTimeout(settings) });
    const outcome = await client.config(body);
    const record = {
      ok: outcome.ok,
      at: new Date(),
      warnings: outcome.warnings,
      errors: outcome.errors,
      devices,
      target,
    };
    if (outcome.status === 0) {
      // Not reachable: tried again on the next drain.
      configSent.delete(key);
    } else {
      configSent.set(key, record);
    }
    await db
      .collection(SETTINGS)
      .updateOne(
        { license: scope.license, branch_id: scope.branchId },
        { $set: { config_result: record } }
      );
    return record;
  })();
  configSending.set(key, attempt);
  try {
    return await attempt;
  } finally {
    configSending.delete(key);
  }
}

/* DE Pos.Dev: only devices the EFR accepted with the last Cfg to this terminal. */
function acceptedDevices(settings) {
  if (!settings.send_config || !countryProfile(settings.country).inputDevice) {
    return false;
  }
  const result = settings.config_result;
  if (!result || !result.ok || result.target !== configTarget(settings)) {
    return false;
  }
  return Array.isArray(result.devices) ? result.devices : [];
}

function receiptSettings(settings, branch = {}) {
  const digits = require('../utils/currency').policy(branch || {}).currencyDigits;
  return {
    country: settings.country,
    tl: settings.tl,
    tt: settings.tt,
    taxId: settings.tax_id,
    test: settings.test,
    taxGroups: settings.tax_groups,
    paymentGroups: settings.payment_groups,
    defaultPaymentGroup: settings.default_payment_group,
    nonTaxableGroup: settings.non_taxable_group,
    operatorTins: settings.operator_tins,
    operatorSsns: settings.operator_ssns,
    trainingOperators: settings.training_operators || [],
    // DE Pos.Dev only for devices the EFR knows (accepted with Cfg.Dev).
    inputDevices: acceptedDevices(settings),
    currencyDigits: digits,
    timeZone: (branch && branch.time_zone) || '',
  };
}

/* Fiscal printers can need 30 s and more; never wait less than the country needs. */
function effectiveTimeout(settings) {
  return Math.max(Number(settings.timeout_ms) || 0, countryProfile(settings.country).timeoutMs);
}

/*
 * Is this sale a finished receipt? Held bills and table orders still being
 * served are not: they are fiscalized when they are settled. An unpaid sale
 * on account IS finished - it is registered with an open balance.
 */
function isCompleted(sale) {
  if (!sale) {
    return false;
  }
  const process = String(sale.sale_process || '');
  if (process === 'Hold') {
    return false;
  }
  // A customer's cancellation keeps the lines but is no receipt (sale.repository cancelOrder).
  if (process.toLowerCase() === 'cancelled') {
    return false;
  }
  if (process === 'KOT' && String(sale.payment_status || '') !== 'Paid') {
    return false;
  }
  return true;
}

/* One drain at a time per shop branch, so receipts leave in order. */
const queues = new Map();
function serialized(scope, task) {
  const key = `${scope.license}:${scope.branchId}`;
  const previous = queues.get(key) || Promise.resolve();
  const next = previous.then(task, task);
  queues.set(
    key,
    next.catch(() => {})
  );
  return next;
}

/* Where a retry has to go: remembered per shop branch for the timer. */
const known = new Map();
let timer = null;

function scopeKey(scope) {
  return `${scope.license}:${scope.branchId}`;
}

function forget(scope) {
  known.delete(scopeKey(scope));
}

/*
 * Background recovery must not depend on a sale being saved first: after an API
 * restart, waiting rows would otherwise sit until the next hooked sale. Every
 * entry point calls this; the first call loads all enabled branches.
 */
const recovered = new WeakSet();
/* A failed discovery (MongoDB not up yet ...) is tried again, waiting longer each time. */
const DISCOVERY_RETRY_MS = 15 * 1000;
const DISCOVERY_RETRY_MAX_MS = 10 * 60 * 1000;
const discoveryFailures = new WeakMap();
async function startBackgroundRecovery(givenDb) {
  let db = givenDb;
  try {
    db = db || (await require('../models/base.model').getDb());
    // Once per database: a shard serves many shops, each with its own.
    if (!db || recovered.has(db) || !mayRecover(db)) {
      return;
    }
    recovered.add(db);
    const rows = await db.collection(SETTINGS).find({ enabled: true }).toArray();
    discoveryFailures.delete(db);
    for (const row of rows) {
      remember(db, { license: String(row.license), branchId: String(row.branch_id) });
    }
  } catch (error) {
    console.warn('[efr] could not load branches for background retry:', error.message);
    if (db) {
      recovered.delete(db);
      scheduleDiscovery(db);
    }
  }
}

function scheduleDiscovery(db) {
  const failures = (discoveryFailures.get(db) || 0) + 1;
  discoveryFailures.set(db, failures);
  const wait = Math.min(DISCOVERY_RETRY_MS * 2 ** (failures - 1), DISCOVERY_RETRY_MAX_MS);
  const retry = setTimeout(() => {
    startBackgroundRecovery(db);
  }, wait);
  if (typeof retry.unref === 'function') {
    retry.unref();
  }
}

/*
 * SHARD: only shops that are served may send. The registry refresh passes the
 * databases of the active (not suspended, not removed) shops; any other shop's
 * retries stop, and none start, until it is active again. A single-shop
 * server never calls this, and everything may recover there.
 */
let activeDatabases = null;
function mayRecover(db) {
  return !activeDatabases || activeDatabases.has(db);
}

function reconcileRecovery(databases) {
  const previous = activeDatabases || new Set();
  activeDatabases = new Set((databases || []).filter(Boolean));
  for (const db of previous) {
    if (!activeDatabases.has(db)) {
      // Discovered again from scratch if the shop comes back.
      recovered.delete(db);
    }
  }
  for (const [key, entry] of known.entries()) {
    if (!activeDatabases.has(entry.db)) {
      known.delete(key);
    }
  }
  for (const db of activeDatabases) {
    startBackgroundRecovery(db);
  }
}

/* Scopes whose timer retry is still queued or running: an EFR that hangs must
   not collect one more queued retry every minute. */
const retrying = new Set();

function remember(db, scope) {
  if (!mayRecover(db)) {
    return;
  }
  known.set(scopeKey(scope), { db, scope });
  if (!timer) {
    timer = setInterval(() => {
      for (const [key, { db: knownDb, scope: knownScope }] of known.entries()) {
        if (retrying.has(key)) {
          continue;
        }
        retrying.add(key);
        retryScope(knownDb, knownScope)
          .catch((error) => {
            console.warn('[efr] background retry failed:', error.message);
          })
          .finally(() => {
            retrying.delete(key);
          });
      }
    }, RETRY_INTERVAL_MS);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }
}

function saleFilter(saleId) {
  const { ObjectId } = require('mongodb');
  if (ObjectId.isValid(String(saleId))) {
    return { _id: new ObjectId(String(saleId)) };
  }
  return { _id: saleId };
}

/*
 * Every write of a fiscal outcome onto a sale moves its updated_date: the
 * sync agent finds changed sales by updated_date, so without it the fiscal
 * number would never reach the cloud or the branch's other tills. The sync
 * outbox (a till-only accelerator) is told as well. The date the sale had
 * before is kept for reports (see helpers/sale-business-date.js), so a late
 * registration does not move the sale to another day's tax report.
 */
async function writeSaleFields(db, saleId, fields) {
  const filter = saleFilter(saleId);
  await db.collection('sales').updateOne(filter, fiscalWritePipeline(fields));
  const { enqueue } = require('../sync/outbox');
  await enqueue({ collection: 'sales', documentId: filter._id, reason: 'efr' }, db);
}

/*
 * CHANGE MARKS. A change the journal still has to take up is marked on the
 * sale's `efr` as `dirty` ('edit' or 'return') with a revision of its own
 * (`dirty_rev`). Writing a new snapshot clears only the mark the writer
 * captured: `clears` is the revision it read before queueing (none: ''). A
 * mark set since then - by an edit here, or on another till - stays for the
 * next sweep. Without `clears` every mark stays (a published result).
 */
const KEEP_EVERY_MARK = Symbol('keep');

function newRevision() {
  const { ObjectId } = require('mongodb');
  return new ObjectId().toHexString();
}

function markOf(sale) {
  return sale && sale.efr && typeof sale.efr === 'object' && sale.efr.dirty
    ? String(sale.efr.dirty_rev || '')
    : '';
}

async function writeSaleEfr(db, saleId, efr, { clears = KEEP_EVERY_MARK } = {}) {
  const filter = saleFilter(saleId);
  const snapshot = { ...(efr || {}) };
  delete snapshot.dirty;
  delete snapshot.dirty_rev;
  const captured = clears === KEEP_EVERY_MARK ? null : String(clears || '');
  const keep =
    captured === null
      ? { $in: ['$_efr_mark.dirty', ['edit', 'return']] }
      : {
          $and: [
            { $in: ['$_efr_mark.dirty', ['edit', 'return']] },
            { $ne: [{ $ifNull: ['$_efr_mark.dirty_rev', ''] }, captured] },
          ],
        };
  const pipeline = [
    { $set: { _efr_mark: { dirty: '$efr.dirty', dirty_rev: '$efr.dirty_rev' } } },
    ...fiscalWritePipeline({ efr: snapshot }),
    {
      $set: {
        efr: {
          $cond: [
            keep,
            {
              $mergeObjects: [
                '$efr',
                { dirty: '$_efr_mark.dirty', dirty_rev: { $ifNull: ['$_efr_mark.dirty_rev', ''] } },
              ],
            },
            '$efr',
          ],
        },
      },
    },
    { $unset: '_efr_mark' },
  ];
  await db.collection('sales').updateOne(filter, pipeline);
  const { enqueue } = require('../sync/outbox');
  await enqueue({ collection: 'sales', documentId: filter._id, reason: 'efr' }, db);
}

/* The sale's `efr` for a sale row: its snapshot, plus who prints. */
function saleEfr(row, settings) {
  const snapshot = journal.saleSnapshot(row);
  if (countryProfile(settings.country).fiscalPrinter) {
    snapshot.fiscal_printer = true;
  }
  // Every print is recorded (FR, SE): the till asks whether a browser print really came out.
  if (countryProfile(settings.country).reprint) {
    snapshot.registers_prints = true;
  }
  return snapshot;
}

/* What a NFS=PAY row paid: its PayA less the cleared open item. */
function payAmount(body) {
  const open = (body?.Tra?.ESR?.PayA || []).find((row) => row.PayG === 'open');
  return open ? String(open.Amt).replace(/^-/, '') : '';
}

async function writeSnapshots(db, scope, rows, settings) {
  for (const row of rows) {
    if (!row.sale_id) {
      continue;
    }
    if (row.kind === 'sale') {
      // An older registration must not replace the snapshot of a newer (pending) correction.
      if (await journal.isCurrentSaleRow(db, scope, row)) {
        // A published result clears no mark: changes made meanwhile still go to the sweep.
        await writeSaleEfr(db, row.sale_id, saleEfr(row, settings));
      }
    } else if (row.kind === 'return' && row.return_id) {
      await writeSaleFields(db, row.sale_id, {
        [`efr_returns.${row.return_id}`]: journal.saleSnapshot(row),
      });
    } else if (row.kind === 'payment') {
      // A later payment of the open balance (NFS=PAY), shown in Sales History.
      await writeSaleFields(db, row.sale_id, {
        [`efr_payments.${row._id}`]: {
          ...journal.saleSnapshot(row),
          amount: payAmount(row.body),
        },
      });
    }
    if (row.state === journal.STATE.REGISTERED || row.state === journal.STATE.REJECTED) {
      await journal.markPublished(db, row);
    }
  }
}

/*
 * THE SAFETY NET. A sale reaches the sales collection by more roads than
 * processSale - the captain app's table payments, mobile tills, extension
 * checkouts - and a table order becomes a finished receipt when somebody
 * else's code marks it paid. Rather than trusting every one of those roads
 * to remember the EFR, each drain first looks for finished sales of this
 * branch that carry no `efr` yet, or whose `efr` is marked dirty (a save
 * that did not finish its fiscal work, or a change made on another till),
 * and queues them.
 *
 * ONLY THIS TILL'S SALES. Sales sync between the tills of a branch and each
 * till may have its own EFR. A sale is registered by the installation that
 * made it (`origin_installation`, utils/installation-tag.js); one without
 * that stamp (written before it existed, or by a path that does not stamp)
 * counts as this till's.
 *
 * SINCE WHEN. `updated_date` is the sale's business date, not when it was
 * written, so "created since fiscalization was switched on" is read from the
 * ObjectId's own time, and a sale settled since then (captain payments move
 * updated_date) is caught by updated_date.
 */
/* Unstamped sales the claiming till may take: not unresolved, no other known till's bill number. */
async function claimableUnstamped(db, scope, mine) {
  const filter = { origin_installation: { $in: [null, ''] }, origin_unresolved: { $ne: true } };
  const others = await foreignCodes(db, scope.branchId, mine);
  if (others.length) {
    filter.sales_id = { $not: codePattern(others) };
  }
  return filter;
}

async function sweep(db, scope, settings, branch) {
  if (!settings.enabled_at) {
    return 0;
  }
  const { ObjectId } = require('mongodb');
  const since = new Date(settings.enabled_at);
  const branchIds = [scope.branchId];
  if (ObjectId.isValid(scope.branchId)) {
    branchIds.push(new ObjectId(scope.branchId));
  }
  const mine = await installationTag(db);
  if (!mine) {
    // Which sales are this till's cannot be told right now: decide nothing.
    return 0;
  }
  // Sales this till wrote while its code could not be read are stamped now, and so found below.
  await adoptUnresolved(db, mine).catch((error) => {
    console.warn('[efr] could not stamp unresolved sales:', error.message);
  });
  const unstamped = { origin_installation: { $in: [null, ''] } };
  const owner = {
    $or: [
      { origin_installation: mine },
      { ...unstamped, sales_id: new RegExp(`(^|-)${escapeRegex(mine)}(-|$)`, 'i') },
      ...(claimsUnstamped(settings) ? [await claimableUnstamped(db, scope, mine)] : []),
    ],
  };
  const missing = await db
    .collection('sales')
    .find({
      branch_id: { $in: branchIds },
      // The completion filter belongs in the query: unfinished sales must not fill the limit.
      sale_process: { $nin: ['Hold', 'cancelled', 'Cancelled'] },
      $nor: [{ sale_process: 'KOT', payment_status: { $ne: 'Paid' } }],
      $and: [
        owner,
        {
          $or: [
            {
              efr: { $exists: false },
              $or: [
                { _id: { $gte: ObjectId.createFromTime(Math.floor(since.getTime() / 1000)) } },
                /* Settled since: by the business date, so a write that only
                   stamps the sale (its owner, adoptUnresolved) is no settlement. */
                saleBusinessDateBetween(since, LATEST_DATE),
              ],
            },
            { 'efr.dirty': { $in: ['edit', 'return'] } },
          ],
        },
      ],
    })
    .sort({ updated_date: 1, _id: 1 })
    .limit(100)
    .toArray();
  const prepared = receiptSettings(settings, branch);
  let queued = 0;
  for (const sale of missing.filter(isCompleted)) {
    try {
      if (!sale.origin_installation && !(await ownSale(db, sale, settings))) {
        continue;
      }
      const dirty = sale.efr && sale.efr.dirty;
      const seen = markOf(sale);
      let row = null;
      if (dirty !== 'return') {
        // A sale captured before a refund is registered as it was then.
        const original = await capturedOriginal(db, scope, sale);
        const body = original ? { ...original, _id: sale._id } : sale;
        await ensureLoggedIn(db, scope, prepared, saleActor(body));
        row = await journal.queueSale(db, scope, body, prepared, { actor: saleActor(body) });
        if (original) {
          await db.collection(CAPTURES).deleteOne({ _id: String(sale._id) });
        }
      }
      /* Returns go right after their sale: also those made before the sale
         itself reached the journal (a return of a sweep-only sale). */
      if (dirty || hasReturns(sale)) {
        await queueReturns(db, scope, sale, prepared);
        row = row || (await journal.activeRegistration(db, scope, sale._id));
      }
      // Written now, not after the send: the sale shows it is waiting, and is not swept again.
      if (row) {
        await writeSaleEfr(db, sale._id, saleEfr(row, settings), { clears: seen });
      } else {
        await writeSaleEfr(db, sale._id, sale.efr || {}, { clears: seen });
      }
      queued += 1;
    } catch (error) {
      if (!error.efrConversion) {
        // A database hiccup: leave the sale as it is so the next sweep tries again.
        console.warn('[efr] sweep stopped:', error.message);
        break;
      }
      await markUnconvertible(db, sale, error, markOf(sale));
    }
  }
  await voidDeletedElsewhere(db, scope, prepared, branchIds, mine, since);
  return queued;
}

/*
 * A sale of this till deleted or cancelled on another till of the branch:
 * that till cannot void it (the registration is on this till's EFR), so the
 * deletion's Recycle Bin copy, which syncs, tells this till to.
 */
async function voidDeletedElsewhere(db, scope, prepared, branchIds, mine, since) {
  if (!mine) {
    return;
  }
  const from = new Date(Math.max(since.getTime(), Date.now() - DELETED_LOOKBACK_MS));
  /* Every copy in the window is looked at, in pages: copies already voided
     must not hide a later one that still needs its void. */
  const copies = db
    .collection('recycle_bin')
    .find(
      {
        document_name: 'sales',
        branch_id: { $in: branchIds },
        origin_installation: mine,
        updated_date: { $gte: from },
      },
      { projection: { _id: 1 } }
    )
    .sort({ _id: 1 })
    .batchSize(DELETED_PAGE);
  let page = [];
  const flush = async () => {
    const ids = page.map((row) => String(row._id));
    page = [];
    /* Registrations not voided yet, and (DE) orders deleted before they were
       paid, whose TSE transaction is still open and must be aborted. */
    const standing = await db.collection(journal.COLLECTION).distinct('sale_id', {
      license: scope.license,
      branch_id: scope.branchId,
      sale_id: { $in: ids },
      state: { $in: [journal.STATE.PENDING, journal.STATE.REGISTERED] },
      $or: [
        { kind: 'sale', voided_by: { $exists: false } },
        { kind: 'start', used_by: { $exists: false } },
      ],
    });
    for (const saleId of standing) {
      if (!(await loadSale(db, saleId))) {
        await journal.queueVoid(db, scope, saleId, { settings: prepared });
      }
    }
  };
  for await (const copy of copies) {
    page.push(copy);
    if (page.length >= DELETED_PAGE) {
      await flush();
    }
  }
  if (page.length) {
    await flush();
  }
}

function hasReturns(sale) {
  return Array.isArray(sale?.items_return) && sale.items_return.some((entry) => entry?.returnArray);
}

/* Every return a sale carries, queued once each (journal.queueReturn is idempotent). */
async function queueReturns(db, scope, sale, prepared) {
  const entries = (Array.isArray(sale?.items_return) ? sale.items_return : [])
    .map((entry) => entry && entry.returnArray)
    .filter(Boolean);
  let last = null;
  for (const entry of entries) {
    /* BE: the return is sent under whoever refunded it (journal.returnActor),
       so that operator is logged in first - the same person, not the
       cashier of the sale. Already queued returns change nothing. */
    if (
      !(await journal.hasReturn(db, scope, entry)) &&
      (await journal.activeRegistration(db, scope, sale._id))
    ) {
      await ensureLoggedIn(
        db,
        scope,
        prepared,
        journal.returnActor(sale, entry) || saleActor(sale)
      );
    }
    const row = await journal.queueReturn(db, scope, sale, entry, prepared);
    if (row) {
      last = row;
    }
  }
  return last;
}

async function markUnconvertible(db, sale, error, clears = markOf(sale)) {
  console.error('[efr] sale could not be converted:', error.message);
  const snapshot = {
    status: 'rejected',
    error_code: error.code || '#MAPPING',
    message: error.message,
  };
  await writeSaleEfr(db, sale._id, snapshot, { clears });
  return snapshot;
}

async function drainScope(db, scope, settings) {
  const client = createEfrClient({ url: settings.url, timeoutMs: effectiveTimeout(settings) });
  const touched = await journal.drain(db, scope, client, { mayContinue: () => mayRecover(db) });
  // Results that were settled but never reached their sale (a stop in between) go first.
  const seen = new Set(touched.map((row) => row._id));
  const stale = (await journal.unpublished(db, scope)).filter((row) => !seen.has(row._id));
  await writeSnapshots(db, scope, [...stale, ...touched], settings);
  return touched;
}

async function retryScope(db, scope) {
  const first = await readSettings(db, scope);
  if (!first.enabled) {
    forget(scope);
    return [];
  }
  remember(db, scope);
  return serialized(scope, async () => {
    // Switched off (or the shop suspended) while this waited in the queue: start nothing new.
    if (!mayRecover(db)) {
      forget(scope);
      return [];
    }
    let settings = await readSettings(db, scope);
    if (!settings.enabled) {
      return [];
    }
    if (settings.country_choice === AUTO) {
      const detected = await quietly('country check', () => checkCountry(db, scope, settings));
      if (detected && detected !== settings.efr_country) {
        settings = await readSettings(db, scope);
      }
    }
    if (settings.send_config) {
      await quietly('config', () => sendConfig(db, scope, settings));
    }
    await sweep(db, scope, settings, await loadBranch(db, scope));
    return drainScope(db, scope, settings);
  });
}

async function loadSale(db, saleId) {
  return db.collection('sales').findOne(saleFilter(saleId));
}

async function loadBranch(db, scope) {
  const { ObjectId } = require('mongodb');
  if (!ObjectId.isValid(scope.branchId)) {
    return {};
  }
  return (await db.collection('branches').findOne({ _id: new ObjectId(scope.branchId) })) || {};
}

/*
 * Everything public below starts the same way: which shop branch, is the EFR
 * on there, and then one task at a time. Returns `fallback` when it is off.
 */
async function whenEnabled(context, givenDb, fallback, task) {
  const scope = scopeOf(context);
  if (!scope) {
    return fallback;
  }
  const db = givenDb || (await require('../models/base.model').getDb());
  const first = await readSettings(db, scope);
  if (!first.enabled) {
    return fallback;
  }
  remember(db, scope);
  startBackgroundRecovery(db);
  return serialized(scope, async () => {
    // Switched off (or the shop suspended) while this waited in the queue: start nothing new.
    if (!mayRecover(db)) {
      return fallback;
    }
    const settings = await readSettings(db, scope);
    if (!settings.enabled) {
      return fallback;
    }
    return task({ db, scope, settings });
  });
}

function snapshotOf(row, touched) {
  const mine = touched.filter((entry) => entry._id === row._id).pop();
  return { snapshot: journal.saleSnapshot(mine || row), sent: Boolean(mine) };
}

/*
 * WHICH TILL REGISTERS A SALE. Exactly one installation may, so:
 *
 *   - a stamped sale (`origin_installation`) belongs to the till that made it;
 *   - an unstamped one whose bill number carries this till's code (every till
 *     puts its code into its bill numbers, SaleRepository.buildSalesId) is
 *     this till's;
 *   - any other unstamped one (written before stamping existed, or by a path
 *     that does not stamp) belongs to the till set to take unstamped sales
 *     (`claim_unstamped`, on by default; switch it off on every other till
 *     of a branch with several fiscal registers). That till stamps it before
 *     registering it, and the stamp syncs, so the others see it as claimed;
 *   - a sale whose stamp could not be read when it was written
 *     (`origin_unresolved`) is never claimed: only its bill number decides.
 *
 * When this till's own code cannot be read right now nothing is decided
 * ('unknown'): the fiscal work waits for the next sweep.
 */
const OWNER = Object.freeze({ MINE: 'mine', FOREIGN: 'foreign', UNKNOWN: 'unknown' });

function billNumberCarries(number, tag) {
  const wanted = String(tag || '').toUpperCase();
  return (
    Boolean(wanted) &&
    String(number || '')
      .toUpperCase()
      .split('-')
      .some((part) => part.trim() === wanted)
  );
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function claimsUnstamped(settings) {
  return Boolean(settings && settings.enabled && settings.claim_unstamped !== false);
}

/*
 * The codes of the branch's other tills, as their stamped sales show them.
 * An unstamped sale whose bill number carries one of them was made by that
 * till: the claiming till must leave it alone. Read at most every few minutes.
 */
const FOREIGN_CODES_TTL_MS = 10 * 60 * 1000;
const foreignCodeCache = new WeakMap();
async function foreignCodes(db, branchId, mine) {
  const key = String(branchId || '');
  let perDb = foreignCodeCache.get(db);
  if (!perDb) {
    perDb = new Map();
    foreignCodeCache.set(db, perDb);
  }
  const cached = perDb.get(key);
  if (cached && cached.mine === mine && Date.now() - cached.at < FOREIGN_CODES_TTL_MS) {
    return cached.codes;
  }
  const { ObjectId } = require('mongodb');
  const branchIds = key ? [key] : [];
  if (key && ObjectId.isValid(key)) {
    branchIds.push(new ObjectId(key));
  }
  const codes = (
    await db.collection('sales').distinct('origin_installation', {
      ...(branchIds.length ? { branch_id: { $in: branchIds } } : {}),
      origin_installation: { $nin: [null, '', mine] },
    })
  ).filter((code) => typeof code === 'string' && code.trim());
  perDb.set(key, { at: Date.now(), mine, codes });
  return codes;
}

function codePattern(codes) {
  return new RegExp(`(^|-)(${codes.map(escapeRegex).join('|')})(-|$)`, 'i');
}

async function ownerOf(db, sale, settings) {
  const mine = await installationTag(db);
  if (!mine) {
    return { owner: OWNER.UNKNOWN, mine };
  }
  if (sale.origin_installation) {
    return { owner: sale.origin_installation === mine ? OWNER.MINE : OWNER.FOREIGN, mine };
  }
  if (billNumberCarries(sale.sales_id, mine)) {
    return { owner: OWNER.MINE, mine, claim: true };
  }
  if (sale.origin_unresolved || !claimsUnstamped(settings)) {
    return { owner: OWNER.FOREIGN, mine };
  }
  // A bill number of another known till: that till's, even when this one takes unstamped sales.
  const others = await foreignCodes(db, sale.branch_id, mine);
  if (others.some((code) => billNumberCarries(sale.sales_id, code))) {
    return { owner: OWNER.FOREIGN, mine };
  }
  return { owner: OWNER.MINE, mine, claim: true };
}

/*
 * Stamp an unstamped sale with this till before registering it. False when
 * another till's stamp got there first (it then registers it).
 */
async function claimSale(db, sale, mine) {
  await db.collection('sales').updateOne(
    {
      _id: sale._id,
      $or: [
        { origin_installation: { $exists: false } },
        { origin_installation: { $in: [null, ''] } },
      ],
    },
    { $set: { origin_installation: mine }, $unset: { origin_unresolved: '' } }
  );
  const stored = await db
    .collection('sales')
    .findOne({ _id: sale._id }, { projection: { origin_installation: 1 } });
  if (!stored || stored.origin_installation !== mine) {
    return false;
  }
  sale.origin_installation = mine;
  return true;
}

/* Is this sale this till's to register (claiming it when unstamped)? */
async function ownSale(db, sale, settings) {
  const decided = await ownerOf(db, sale, settings);
  if (decided.owner !== OWNER.MINE) {
    return false;
  }
  return decided.claim ? claimSale(db, sale, decided.mine) : true;
}

/*
 * A sale another till made was changed here. Its registration lives on that
 * till's EFR, so only that till can correct it: the change is marked on the
 * sale's `efr` (`dirty`), which syncs, and that till's sweep takes it up.
 * A sale without `efr` needs no mark - its till sweeps it anyway.
 */
async function flagForOrigin(db, sale, reason) {
  if (!sale.efr || typeof sale.efr !== 'object') {
    return null;
  }
  const rev = newRevision();
  /* Only the mark: the snapshot read earlier must not replace a newer one.
     Which mark wins is decided on the stored sale, so an 'edit' set since
     the caller read it is kept (with the new revision, so it covers both). */
  const filter = { ...saleFilter(sale._id), efr: { $type: 'object' } };
  const pipeline = fiscalWritePipeline({ 'efr.dirty_rev': rev });
  pipeline.push({
    $set: { 'efr.dirty': { $cond: [{ $eq: ['$efr.dirty', 'edit'] }, 'edit', reason] } },
  });
  const answer = await db
    .collection('sales')
    .findOneAndUpdate(filter, pipeline, { returnDocument: 'after', projection: { efr: 1 } });
  const stored = answer && answer.value !== undefined ? answer.value : answer;
  if (!stored) {
    return null;
  }
  const { enqueue } = require('../sync/outbox');
  await enqueue({ collection: 'sales', documentId: filter._id, reason: 'efr' }, db);
  return { ...sale.efr, dirty: stored.efr.dirty, dirty_rev: rev };
}

/**
 * A sale was added or edited. Registers it (or its correction) when the shop
 * fiscalizes and the sale is finished. In Germany an order that is still
 * being served starts its TSE transaction here.
 *
 * @param {string} [options.paymentMethod] how a later payment of the open
 *   balance was made (an invoice payment), for its NFS=PAY transaction
 * @param {object} [options.actor] who changed it ({ id, name }); defaults to
 *   the sale's own user
 * @returns {Promise<object|null>} the sale's `efr` snapshot, or null when
 *   fiscalization is off or the sale is not finished yet
 */
async function afterSaleSaved(
  saleId,
  context = {},
  { db: givenDb, budgetMs = CHECKOUT_BUDGET_MS, actor = null, paymentMethod = '' } = {}
) {
  const scope = scopeOf(context);
  if (!saleId || !scope) {
    return null;
  }
  const db = givenDb || (await require('../models/base.model').getDb());
  const sale = await loadSale(db, saleId);
  if (!sale) {
    return null;
  }
  const settings = await readSettings(db, scope);
  // Whether or not this till fiscalizes: a registered sale of another till changed.
  const decided = await ownerOf(db, sale, settings);
  if (decided.owner !== OWNER.MINE) {
    return flagForOrigin(db, sale, 'edit');
  }
  if (!settings.enabled) {
    return null;
  }
  // Held bills and open orders: nothing to do outside Germany, so no wait in the queue either.
  if (!isCompleted(sale) && !countryProfile(settings.country).startTransaction) {
    return null;
  }
  const work = saveTask(saleId, context, db, actor, paymentMethod);
  const printer = countryProfile(settings.country).fiscalPrinter ? effectiveTimeout(settings) : 0;
  /* A fiscal printer prints while the till waits; past the budget the till
     would print its own receipt next to the fiscal one. Wait as long as the
     EFR may take there, and say who prints in the pending answer. */
  const outcome = await withinBudget(
    work,
    printer ? Math.max(budgetMs, printer + 5000) : budgetMs,
    {
      printer,
    }
  );
  if (printer && outcome && typeof outcome === 'object') {
    outcome.fiscal_printer = true;
  }
  return outcome;
}

/*
 * The caller waits for the fiscal work only for so long. Past the budget it
 * gets `fallback` (by default a pending snapshot) at once while the same
 * ordered drain carries on.
 */
function withinBudget(work, budgetMs, { printer = 0, fallback } = {}) {
  return new Promise((resolve, reject) => {
    let late = false;
    const timeout = setTimeout(() => {
      late = true;
      if (fallback !== undefined) {
        resolve(fallback);
        return;
      }
      resolve({
        status: 'pending',
        error_code: '#SLOW',
        message: 'The fiscal register is slow; the receipt is sent in the background.',
        ...(printer ? { fiscal_printer: true } : {}),
      });
    }, budgetMs);
    work.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        if (late) {
          console.warn('[efr] background fiscalization failed:', error.message);
        }
        reject(error);
      }
    );
  });
}

function saveTask(saleId, context, givenDb, actor, paymentMethod = '') {
  return whenEnabled(context, givenDb, null, async ({ db, scope, settings }) => {
    const before = await loadSale(db, saleId);
    if (!before) {
      return null;
    }
    // Decided again inside the queue, and an unstamped sale is claimed before anything is sent.
    if (!(await ownSale(db, before, settings))) {
      return flagForOrigin(db, before, 'edit');
    }
    const branch = context.branchSettings || (await loadBranch(db, scope));
    if (!isCompleted(before)) {
      if (countryProfile(settings.country).startTransaction && before.items?.length) {
        await journal.queueStart(db, scope, before, receiptSettings(settings, branch));
        await drainScope(db, scope, settings);
      }
      return null;
    }
    const prepared = receiptSettings(settings, branch);
    // Older finished sales nobody queued (captain payments ...) go in first, so they leave first.
    await sweep(db, scope, settings, branch);
    // The sweep may have queued or changed this very sale: go on from what is stored now.
    const sale = await loadSale(db, saleId);
    if (!sale || !isCompleted(sale)) {
      return null;
    }
    /* Until the journal holds this version, the sale says so: a failure in
       between (a correction whose replacement could not be written ...) is
       then found and finished by the sweep instead of being lost. */
    let seen = markOf(sale);
    if (sale.efr && typeof sale.efr === 'object') {
      seen = newRevision();
      await db
        .collection('sales')
        .updateOne({ _id: sale._id }, { $set: { 'efr.dirty': 'edit', 'efr.dirty_rev': seen } });
    }
    const operator = actor && (actor.id || actor.name) ? actor : saleActor(sale);
    let row;
    try {
      await ensureLoggedIn(db, scope, prepared, operator);
      row = await journal.queueSale(db, scope, sale, prepared, {
        actor: operator,
        method: paymentMethod,
      });
      // A return marked for this till (made elsewhere) is taken up with it: the mark is cleared below.
      if (hasReturns(sale)) {
        await queueReturns(db, scope, sale, prepared);
      }
    } catch (error) {
      if (!error.efrConversion) {
        throw error;
      }
      return markUnconvertible(db, sale, error, seen);
    }
    // Pending (or the standing registration) on the sale before the EFR is asked.
    await writeSaleEfr(db, sale._id, saleEfr(row, settings), { clears: seen });
    const touched = await drainScope(db, scope, settings);
    return snapshotOf(row, touched).snapshot;
  });
}

/*
 * BE: the fiscal data module only signs for an operator who is logged in.
 * Rather than relying on every way into Posnic to remember that, the first
 * transaction of an operator who is not logged in logs them in first.
 */
async function ensureLoggedIn(db, scope, prepared, actor) {
  if (!countryProfile(prepared.country).operatorLogin) {
    return null;
  }
  const body = receipt.buildOperatorEvent('login', actor, prepared);
  const operator = body.Tra.ESR.Opr;
  if (!operator) {
    return null;
  }
  const last = await journal.lastOperatorEvent(db, scope, operator);
  if (last && last.label === 'login') {
    return last;
  }
  return journal.queueEvent(db, scope, { label: 'login', body, settings: prepared });
}

function hasActor(actor) {
  return Boolean(actor && (actor.id || actor.name));
}

/* Voids of the given sales, by the acting user (logged in first in BE). */
async function queueVoids(db, scope, sales, prepared, { actor, hold }) {
  const ids = [];
  for (const sale of sales) {
    if (!sale || !sale._id) {
      continue;
    }
    /* A sale stamped by another till is voided by that till. An unstamped one
       is voided here only if this till's journal holds its registration. */
    if (sale.origin_installation) {
      const decided = await ownerOf(db, sale, null);
      if (decided.owner !== OWNER.MINE) {
        continue;
      }
    }
    ids.push(String(sale._id));
  }
  if (ids.length && hasActor(actor)) {
    await ensureLoggedIn(db, scope, prepared, actor);
  }
  const rows = [];
  for (const id of ids) {
    const row = await journal.queueVoid(db, scope, id, {
      settings: prepared,
      hold,
      actor: hasActor(actor) ? actor : null,
    });
    if (row) {
      rows.push(row);
    }
  }
  return rows;
}

/**
 * Sales are about to be deleted: write the void of every registered one now,
 * held until the sale is really gone, so a stop in between cannot lose it.
 * Sales another till made are voided by that till (see voidDeletedElsewhere).
 *
 * @returns {Promise<string[]>} the held journal rows, for cancelSalesDeletion
 */
async function beforeSalesDeleted(
  sales,
  context = {},
  { db: givenDb, actor = null, budgetMs = HOOK_BUDGET_MS } = {}
) {
  if (!Array.isArray(sales) || !sales.length) {
    return [];
  }
  const work = whenEnabled(context, givenDb, [], async ({ db, scope, settings }) => {
    const prepared = receiptSettings(settings, await loadBranch(db, scope));
    const rows = await queueVoids(db, scope, sales, prepared, { actor, hold: true });
    return rows.map((row) => row._id);
  });
  // Past the budget the held void is still written; the drain releases it once the sale is gone.
  return withinBudget(work, budgetMs, { fallback: [] });
}

/** The deletion failed: voids held for sales that still exist are dropped. */
async function cancelSalesDeletion(held, context = {}, { db: givenDb } = {}) {
  if (!Array.isArray(held) || !held.length) {
    return;
  }
  const scope = scopeOf(context);
  if (!scope) {
    return;
  }
  const db = givenDb || (await require('../models/base.model').getDb());
  await serialized(scope, () => journal.dropHeldVoids(db, held));
}

/** Sales were deleted: void every one that was registered. */
async function afterSalesDeleted(
  sales,
  context = {},
  { db: givenDb, actor = null, budgetMs = HOOK_BUDGET_MS } = {}
) {
  if (!Array.isArray(sales) || !sales.length) {
    return [];
  }
  const work = whenEnabled(context, givenDb, [], async ({ db, scope, settings }) => {
    const prepared = receiptSettings(settings, await loadBranch(db, scope));
    await queueVoids(db, scope, sales, prepared, { actor, hold: false });
    return drainScope(db, scope, settings);
  });
  return withinBudget(work, budgetMs, { fallback: [] });
}

/**
 * Lines of a sale are about to be returned. A sale that never reached the
 * journal (saved by a path without the hook, not swept yet) must be
 * registered as it is before the return changes it: the return references
 * the receipt the customer holds. That copy is written now, before the
 * refund may go ahead, to a local collection (`efr_captures`); queueing it
 * and sending happen in the ordered queue, within the hook's budget or in
 * the background, and the sweep uses the copy too. Nothing happens while the
 * EFR is off.
 */
const CAPTURES = 'efr_captures';

async function beforeSaleReturned(
  saleId,
  context = {},
  { db: givenDb, budgetMs = HOOK_BUDGET_MS } = {}
) {
  const scope = scopeOf(context);
  if (!saleId || !scope) {
    return null;
  }
  /* Unreadable settings do not tell that the shop does not fiscalize: the
     error reaches the caller, which asks for the refund to be tried again. */
  const db = givenDb || (await require('../models/base.model').getDb());
  const settings = await readSettings(db, scope);
  if (!settings.enabled || !mayRecover(db)) {
    return null;
  }
  const sale = await loadSale(db, saleId);
  if (!sale || !isCompleted(sale) || (await journal.activeRegistration(db, scope, sale._id))) {
    return null;
  }
  if ((await ownerOf(db, sale, settings)).owner !== OWNER.MINE) {
    return null;
  }
  // The first copy stays: a refund retried after a failure must not capture the changed sale.
  await db
    .collection(CAPTURES)
    .updateOne(
      { _id: String(sale._id) },
      { $setOnInsert: { sale, captured_at: new Date() } },
      { upsert: true }
    );
  const work = whenEnabled(context, db, null, async ({ scope: queued, settings: current }) => {
    const live = await loadSale(db, saleId);
    if (!live || !(await ownSale(db, live, current))) {
      return null;
    }
    const prepared = receiptSettings(current, await loadBranch(db, queued));
    return queueOriginal(db, queued, live, prepared, current);
  }).catch((error) => {
    // The copy is stored: the sweep queues it. Only a failed capture stops the refund.
    console.warn('[efr] queueing the sale before its refund failed:', error.message);
    return null;
  });
  return withinBudget(work, budgetMs, { fallback: null });
}

/* The copy captured before a refund, while the sale has no registration yet. */
async function capturedOriginal(db, scope, sale) {
  const captured = await db.collection(CAPTURES).findOne({ _id: String(sale._id) });
  if (!captured) {
    return null;
  }
  if (await journal.activeRegistration(db, scope, sale._id)) {
    await db.collection(CAPTURES).deleteOne({ _id: String(sale._id) });
    return null;
  }
  return captured.sale || null;
}

/*
 * Queue a sale that has no registration: as captured before a refund when
 * there is such a copy, else as it is. Returns the journal row, or null when
 * it is registered already or cannot become a receipt.
 */
async function queueOriginal(db, scope, live, prepared, settings) {
  const original = await capturedOriginal(db, scope, live);
  if (!original && (await journal.activeRegistration(db, scope, live._id))) {
    return null;
  }
  const body = original ? { ...original, _id: live._id } : live;
  try {
    await ensureLoggedIn(db, scope, prepared, saleActor(body));
    const row = await journal.queueSale(db, scope, body, prepared, { actor: saleActor(body) });
    await writeSaleEfr(db, live._id, saleEfr(row, settings), { clears: markOf(body) });
    await db.collection(CAPTURES).deleteOne({ _id: String(live._id) });
    return row;
  } catch (error) {
    if (!error.efrConversion) {
      throw error;
    }
    await markUnconvertible(db, live, error, markOf(body));
    await db.collection(CAPTURES).deleteOne({ _id: String(live._id) });
    return null;
  }
}

/**
 * Lines of a sale were returned (Posnic's refund screen). Every return the
 * sale carries is queued once; one that is already queued is left alone.
 *
 * @returns the `efr` snapshot of the newest return, or null
 */
async function afterSaleReturned(
  saleId,
  context = {},
  { db: givenDb, budgetMs = HOOK_BUDGET_MS } = {}
) {
  const scope = scopeOf(context);
  if (!saleId || !scope) {
    return null;
  }
  const db = givenDb || (await require('../models/base.model').getDb());
  const sale = await loadSale(db, saleId);
  if (!sale) {
    return null;
  }
  const decided = await ownerOf(db, sale, await readSettings(db, scope));
  if (decided.owner !== OWNER.MINE) {
    await flagForOrigin(db, sale, 'return');
    return null;
  }
  const work = whenEnabled(context, db, null, async ({ settings }) => {
    const fresh = await loadSale(db, saleId);
    if (fresh && !(await ownSale(db, fresh, settings))) {
      await flagForOrigin(db, fresh, 'return');
      return null;
    }
    const branch = await loadBranch(db, scope);
    const prepared = receiptSettings(settings, branch);
    if (fresh && !(await journal.activeRegistration(db, scope, fresh._id))) {
      /* The sale itself never reached the journal (saved by a path without
         the hook): the sweep registers it first and queues this return after it. */
      await sweep(db, scope, settings, branch);
    }
    const last = await queueReturns(db, scope, fresh, prepared);
    // The refund's own mark is taken up now; one set since (or an 'edit') stays.
    await clearReturnMark(db, fresh);
    const touched = await drainScope(db, scope, settings);
    if (!last) {
      return null;
    }
    return snapshotOf(last, touched).snapshot;
  });
  return withinBudget(work, budgetMs);
}

/* Clear a 'return' mark once the journal holds the sale's returns: only the
   mark read with the sale (same revision), never a newer one. */
async function clearReturnMark(db, sale) {
  const efr = sale && sale.efr;
  if (!efr || typeof efr !== 'object' || efr.dirty !== 'return' || !efr.dirty_rev) {
    return;
  }
  const filter = { ...saleFilter(sale._id), 'efr.dirty': 'return', 'efr.dirty_rev': efr.dirty_rev };
  const pipeline = fiscalWritePipeline({});
  pipeline.push({ $unset: ['efr.dirty', 'efr.dirty_rev'] });
  const result = await db.collection('sales').updateOne(filter, pipeline);
  if (result.modifiedCount) {
    const { enqueue } = require('../sync/outbox');
    await enqueue({ collection: 'sales', documentId: filter._id, reason: 'efr' }, db);
  }
}

const EVENT_KINDS = ['opening', 'cash_in', 'cash_out', 'z', 'x', 'login', 'logout', 'null'];

/**
 * A fiscal event without a sale.
 *
 * @param {object} event { type: opening|cash_in|cash_out|z|x|login|logout|null,
 *                         amount, description, reason, actor: { id, name },
 *                         reference: what a pay-in/out belongs to outside the
 *                           journal (a cash entry), to find it again later,
 *                         reverses / reversesReference: the journal id, or the
 *                           reference, of the pay-in/out this undoes }
 * @returns the journal outcome { status, fn, message ... } or null when off
 */
const SWITCHED_OFF = Symbol('efr-off');

async function recordEvent(context, event = {}, { db: givenDb, budgetMs = HOOK_BUDGET_MS } = {}) {
  if (!EVENT_KINDS.includes(event.type)) {
    throw Object.assign(new Error('Unknown EFR event'), { status: 400 });
  }
  const work = whenEnabled(context, givenDb, SWITCHED_OFF, async ({ db, scope, settings }) => {
    const row = await queueFiscalEvent(db, scope, settings, event);
    if (!row) {
      return null;
    }
    const touched = await drainScope(db, scope, settings);
    return snapshotOf(row, touched).snapshot;
  }).then((result) =>
    result === SWITCHED_OFF ? reverseWhileOff(context, event, givenDb) : result
  );
  return withinBudget(work, budgetMs);
}

/*
 * The EFR was switched off after a pay-in/out went to it, and the entry is now
 * deleted. The reversal still belongs on that register: it is queued, and
 * sent once the EFR is switched on again. Anything else is not recorded.
 */
async function reverseWhileOff(context, event, givenDb) {
  const scope = scopeOf(context);
  if (!scope || !(event.reverses || event.reversesReference)) {
    return null;
  }
  const db = givenDb || (await require('../models/base.model').getDb());
  return serialized(scope, async () => {
    const settings = await readSettings(db, scope);
    if (settings.enabled) {
      // Switched on meanwhile: the timer's drain sends it.
      remember(db, scope);
    }
    const row = await queueFiscalEvent(db, scope, settings, event);
    return row ? journal.saleSnapshot(row) : null;
  });
}

/* The fiscal register a branch's settings point at. */
function registerOf(settings) {
  return {
    url: String(settings.url || ''),
    tl: String(settings.tl || ''),
    tt: String(settings.tt || ''),
  };
}

/* Did this journal row go to the register the settings point at now? */
function sameRegister(row, settings) {
  const now = registerOf(settings);
  if (row.register) {
    return row.register.url === now.url && row.register.tl === now.tl && row.register.tt === now.tt;
  }
  // Rows written before the register was noted: their body names the terminal.
  const esr = row.body?.Tra?.ESR || {};
  return String(esr.TL || '') === now.tl && String(esr.TT || '') === now.tt;
}

/*
 * Where the reversal of a pay-in/out would go. `none`: nothing to reverse
 * (the movement never reached a fiscal register, or was refused); `here`:
 * this till's register, as configured now; `elsewhere`: the movement was
 * registered by another till, or by a register this branch no longer points
 * at - the reversal cannot reach it from here.
 */
async function reversalRoute(db, scope, settings, { reverses = '', reversesReference = '' } = {}) {
  if (!reverses && !reversesReference) {
    return { route: 'none' };
  }
  const row = await journal.findRow(db, scope, reverses, reversesReference);
  if (!row) {
    // Noted as fiscal on the entry, yet not in this till's journal: another till registered it.
    return { route: reverses ? 'elsewhere' : 'none' };
  }
  if (
    row.kind !== 'cash' ||
    ![journal.STATE.PENDING, journal.STATE.REGISTERED].includes(row.state)
  ) {
    return { route: 'none' };
  }
  return sameRegister(row, settings) ? { route: 'here', row } : { route: 'elsewhere', row };
}

/**
 * May this cash entry be deleted here? Its pay-in/out must be reversible on
 * the fiscal register that recorded it. Never throws.
 *
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function canReverseCash(context, reference, { db: givenDb } = {}) {
  try {
    const scope = scopeOf(context);
    if (!scope) {
      return { ok: true };
    }
    const db = givenDb || (await require('../models/base.model').getDb());
    const settings = await readSettings(db, scope);
    const { route } = await reversalRoute(db, scope, settings, reference);
    return route === 'elsewhere' ? { ok: false, reason: 'elsewhere' } : { ok: true };
  } catch (error) {
    // Unknown is not "nothing to reverse": the caller asks to try again.
    console.warn('[efr] cash reversal route unknown:', error.message);
    return { ok: false, reason: 'unknown' };
  }
}

/* The journal row of a fiscal event, or null when there is nothing to record. */
async function queueFiscalEvent(db, scope, settings, event) {
  const prepared = receiptSettings(settings, await loadBranch(db, scope));
  const actor = event.actor || {};
  let reversed = null;
  if (event.reverses || event.reversesReference) {
    /* Only a movement that went to the fiscal register is reversed there:
       one recorded while the EFR was off, or refused by it, never was. One
       recorded by another register is not sent to this one. */
    const { route, row } = await reversalRoute(db, scope, settings, event);
    if (route === 'elsewhere') {
      console.warn('[efr] a cash reversal belongs to another fiscal register; not sent here');
      return null;
    }
    if (route !== 'here') {
      return null;
    }
    reversed = row;
  }
  let body;
  let kind = 'event';
  if (event.type === 'opening' || event.type === 'cash_in' || event.type === 'cash_out') {
    const amount = Math.abs(Number(event.amount) || 0);
    if (!amount && event.type !== 'opening') {
      return null;
    }
    body = receipt.buildCashTransaction(
      {
        kind: event.type === 'opening' ? 'opening' : 'pay',
        amount: event.type === 'cash_out' ? -amount : amount,
        description: event.description,
        reason: cashReason(settings.country, event.type, event.reason),
        actor,
      },
      prepared
    );
    kind = 'cash';
  } else if (event.type === 'z' || event.type === 'x') {
    body = receipt.buildReportTransaction(event.type.toUpperCase(), actor, prepared);
  } else if (event.type === 'null') {
    body = receipt.buildNullReceipt(actor, prepared);
  } else {
    body = receipt.buildOperatorEvent(event.type, actor, prepared);
  }
  if (event.type !== 'login' && event.type !== 'logout') {
    await ensureLoggedIn(db, scope, prepared, actor);
  }
  return journal.queueEvent(db, scope, {
    kind,
    label: event.type,
    body,
    settings: prepared,
    dependsOn: reversed ? reversed._id : null,
    reference: event.reference || '',
    register: kind === 'cash' ? registerOf(settings) : null,
  });
}

/*
 * HU needs a coded reason on every pay-in/out: 01-08 for a pay-in, 31-41 for
 * a pay-out. A given reason is used when it is a valid code for the
 * direction, else the default (08, 41). Elsewhere it is free text.
 */
const HU_CASH_REASONS = {
  cash_in: { from: 1, to: 8, fallback: '08' },
  cash_out: { from: 31, to: 41, fallback: '41' },
};

function cashReason(country, type, given = '') {
  const text = String(given || '').trim();
  if (String(country).toUpperCase() !== 'HU') {
    return text;
  }
  const codes = HU_CASH_REASONS[type];
  if (!codes) {
    return '';
  }
  const number = /^\d{2}$/.test(text) ? Number(text) : NaN;
  if (number >= codes.from && number <= codes.to) {
    return text;
  }
  return codes.fallback;
}

/**
 * A receipt of a sale was printed. Where the law registers duplicates (FR,
 * SE) the first print of each registration is its original receipt and every
 * later one a registered duplicate; the server decides which (see
 * journal.queueReprint). Elsewhere nothing to do. A second print of the same
 * sale within a few seconds is the same duplicate.
 */
async function reprint(
  saleId,
  context = {},
  actor = null,
  { db: givenDb, reason, requestId = '', printedId = '', budgetMs = HOOK_BUDGET_MS } = {}
) {
  const work = whenEnabled(context, givenDb, null, async ({ db, scope, settings }) => {
    if (!countryProfile(settings.country).reprint) {
      return null;
    }
    const prepared = receiptSettings(settings, await loadBranch(db, scope));
    if (hasActor(actor)) {
      await ensureLoggedIn(db, scope, prepared, actor);
    }
    const queued = await journal.queueReprint(db, scope, saleId, {
      actor,
      reason,
      settings: prepared,
      requestId,
      printedId,
    });
    if (!queued) {
      return null;
    }
    if (queued.stale) {
      // The printed receipt is no longer the sale's registration: nothing to record.
      return { stale_print: true };
    }
    if (queued.first) {
      // The registration's own receipt: printed for the first time, no duplicate.
      return { ...journal.saleSnapshot(queued.first), first_print: true };
    }
    const touched = await drainScope(db, scope, settings);
    return snapshotOf(queued.row, touched).snapshot;
  });
  return withinBudget(work, budgetMs);
}

/**
 * Wrap the sale service's processSale so every caller - the till, the captain
 * app, invoices, paid-bill corrections - fiscalizes the same way. Preview and
 * preparation calls commit nothing and are passed straight through.
 */
function withFiscalization(processSale) {
  return async function processSaleWithFiscalization(data, id, process, context, options) {
    const result = await processSale(data, id, process, context, options);
    const committing =
      !options || (!options.preview && !options.prepareAllocated && !options.preparePaidEdit);
    if (!committing || !result || result.status !== true || !result.data) {
      return result;
    }
    const saleId = result.data._id || result.data.sales_id;
    try {
      const efr = await afterSaleSaved(saleId, context || {});
      if (efr) {
        result.data.efr = efr;
      }
    } catch (error) {
      console.error('[efr] fiscalization failed after a saved sale:', error.message);
      result.data.efr = { status: 'pending', error_code: '#INTERNAL', message: error.message };
    }
    return result;
  };
}

/**
 * Run an EFR hook after something else already succeeded. A failing EFR is
 * logged, never thrown: the cash register keeps working.
 */
async function quietly(label, task) {
  try {
    return await task();
  } catch (error) {
    console.error(`[efr] ${label} failed:`, error.message);
    return null;
  }
}

function countryList() {
  return Object.entries(COUNTRIES).map(([code, profile]) => ({
    code,
    name: profile.name,
  }));
}

/* Only whether the EFR answers: its own /state body is never passed on. */
function reachability(state) {
  const out = { reachable: Boolean(state && state.reachable), status: Number(state?.status) || 0 };
  if (state && state.error) {
    out.error = String(state.error).slice(0, 80);
  }
  return out;
}

async function status(db, scope) {
  const settings = await readSettings(db, scope);
  const client = createEfrClient({
    url: settings.url,
    timeoutMs: Math.min(settings.timeout_ms, 5000),
  });
  const [state, pending, recent] = await Promise.all([
    settings.enabled ? client.state() : Promise.resolve(null),
    journal.pendingCount(db, scope),
    journal.recent(db, scope, { limit: 20 }),
  ]);
  const efr = state ? reachability(state) : null;
  let efrCountry = settings.efr_country_url === settings.url ? settings.efr_country || '' : '';
  if (state && state.reachable) {
    efrCountry =
      (await quietly('country check', () => checkCountry(db, scope, settings, { state }))) ||
      efrCountry;
  }
  const choice = settings.country_choice || '';
  const country = choice === AUTO ? (COUNTRIES[efrCountry] ? efrCountry : '') : settings.country;
  const profile = countryProfile(country);
  return {
    enabled: settings.enabled,
    url: settings.url,
    country,
    country_choice: choice,
    efr_country: efrCountry,
    // A fixed country that is not the one the EFR was built for.
    country_mismatch: Boolean(choice && choice !== AUTO && efrCountry && efrCountry !== choice),
    config: settings.send_config ? settings.config_result || null : null,
    profile: {
      name: profile.name,
      fiscal_printer: profile.fiscalPrinter,
      operator_login: profile.operatorLogin,
      opening_balance: profile.openingBalance,
      reprint: profile.reprint,
      start_transaction: profile.startTransaction,
      operator_tin: profile.operatorTin,
      operator_ssn: profile.operatorSsn,
    },
    countries: countryList(),
    efr,
    pending,
    recent: recent.map((row) => ({
      id: row._id,
      kind: row.kind === 'event' || row.kind === 'cash' ? row.label || row.kind : row.kind,
      sale_id: row.sale_id,
      sale_number: row.sale_number,
      state: row.state,
      attempts: row.attempts,
      fn: row.result?.fn || '',
      error_code: row.result?.errorCode || '',
      message: row.result?.userMessage || (row.result?.warnings || [])[0] || '',
      created_at: row.created_at,
      updated_at: row.updated_at,
    })),
  };
}

/*
 * The receipt prints Fis.Code as a QR code. Rendered here, where the qrcode
 * library already is (helpers/footer-qr.js), so an offline till's browser
 * needs nothing new. Only for registered sales; a failure prints the tags
 * without the code rather than failing the print.
 */
async function decorateForPrint(sale) {
  const efr = sale && sale.efr;
  if (!efr || efr.status !== 'registered' || !efr.code) {
    return sale;
  }
  try {
    efr.qr = await require('qrcode').toDataURL(String(efr.code), {
      errorCorrectionLevel: 'M',
      margin: 1,
      scale: 4,
    });
  } catch (error) {
    console.warn('[efr] fiscal QR code could not be rendered:', error.message);
  }
  return sale;
}

module.exports = {
  // Internals the integration tests drive directly.
  __test: { flagForOrigin, sendConfig },
  decorateForPrint,
  DEFAULTS,
  SETTINGS,
  EVENT_KINDS,
  normalizeSettings,
  readSettings,
  writeSettings,
  isCompleted,
  afterSaleSaved,
  beforeSalesDeleted,
  cancelSalesDeletion,
  afterSalesDeleted,
  startBackgroundRecovery,
  reconcileRecovery,
  beforeSaleReturned,
  afterSaleReturned,
  canReverseCash,
  recordEvent,
  reprint,
  quietly,
  retry: retryScope,
  status,
  scopeOf,
  withFiscalization,
};
