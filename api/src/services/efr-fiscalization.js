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
const { COUNTRIES, countryProfile } = require('./efr-countries');
const journal = require('./efr-fiscal-journal');

const { PAYMENT_GROUPS, DEFAULT_PAYMENT_GROUP, DEFAULT_NON_TAXABLE_GROUP } = receipt;

const SETTINGS = 'efr_settings';
const RETRY_INTERVAL_MS = 60 * 1000;
/* How long a checkout waits for the EFR before the till gets "pending" and the
   drain carries on in the background. */
const CHECKOUT_BUDGET_MS = Number(process.env.EFR_CHECKOUT_BUDGET_MS) || 20 * 1000;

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
});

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
  if (country && !COUNTRIES[country]) {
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
  };
}

async function readSettings(db, scope) {
  if (!scope) {
    return { ...DEFAULTS };
  }
  const row = await db
    .collection(SETTINGS)
    .findOne({ license: scope.license, branch_id: scope.branchId });
  if (!row) {
    return { ...DEFAULTS };
  }
  const { _id, license, branch_id, updated_at, updated_by, ...values } = row;
  return { ...DEFAULTS, ...values };
}

async function writeSettings(db, scope, input, { userId = '' } = {}) {
  const previous = await readSettings(db, scope);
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
  return settings;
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
    currencyDigits: digits,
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
let recovered = false;
async function startBackgroundRecovery(givenDb) {
  if (recovered) {
    return;
  }
  recovered = true;
  try {
    const db = givenDb || (await require('../models/base.model').getDb());
    const rows = await db.collection(SETTINGS).find({ enabled: true }).toArray();
    for (const row of rows) {
      remember(db, { license: String(row.license), branchId: String(row.branch_id) });
    }
  } catch (error) {
    recovered = false;
    console.warn('[efr] could not load branches for background retry:', error.message);
  }
}

function remember(db, scope) {
  known.set(scopeKey(scope), { db, scope });
  if (!timer) {
    timer = setInterval(() => {
      for (const { db: knownDb, scope: knownScope } of known.values()) {
        retryScope(knownDb, knownScope).catch((error) => {
          console.warn('[efr] background retry failed:', error.message);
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

async function writeSnapshots(db, scope, rows, settings) {
  const fiscalPrinter = countryProfile(settings.country).fiscalPrinter;
  for (const row of rows) {
    if (!row.sale_id) {
      continue;
    }
    const snapshot = journal.saleSnapshot(row);
    if (row.kind === 'sale') {
      // An older registration must not replace the snapshot of a newer (pending) correction.
      if (await journal.isCurrentSaleRow(db, scope, row)) {
        if (fiscalPrinter) {
          snapshot.fiscal_printer = true;
        }
        await db
          .collection('sales')
          .updateOne(saleFilter(row.sale_id), { $set: { efr: snapshot } });
      }
    } else if (row.kind === 'return' && row.return_id) {
      await db.collection('sales').updateOne(saleFilter(row.sale_id), {
        $set: { [`efr_returns.${row.return_id}`]: snapshot },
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
 * branch, saved since fiscalization was switched on, that carry no `efr`
 * yet, and queues them.
 */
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
  const missing = await db
    .collection('sales')
    .find({
      branch_id: { $in: branchIds },
      efr: { $exists: false },
      // The completion filter belongs in the query: unfinished sales must not fill the limit.
      sale_process: { $ne: 'Hold' },
      $nor: [{ sale_process: 'KOT', payment_status: { $ne: 'Paid' } }],
      $or: [{ updated_date: { $gte: since } }, { created_date: { $gte: since } }],
    })
    .sort({ updated_date: 1, _id: 1 })
    .limit(100)
    .toArray();
  const prepared = receiptSettings(settings, branch);
  let queued = 0;
  for (const sale of missing.filter(isCompleted)) {
    try {
      await ensureLoggedIn(db, scope, prepared, saleActor(sale));
      await journal.queueSale(db, scope, sale, prepared);
      queued += 1;
    } catch (error) {
      if (!error.efrConversion) {
        // A database hiccup: leave the sale without `efr` so the next sweep tries again.
        console.warn('[efr] sweep stopped:', error.message);
        break;
      }
      await markUnconvertible(db, sale, error);
    }
  }
  return queued;
}

async function markUnconvertible(db, sale, error) {
  console.error('[efr] sale could not be converted:', error.message);
  const snapshot = {
    status: 'rejected',
    error_code: error.code || '#MAPPING',
    message: error.message,
  };
  await db.collection('sales').updateOne({ _id: sale._id }, { $set: { efr: snapshot } });
  return snapshot;
}

async function drainScope(db, scope, settings) {
  const client = createEfrClient({ url: settings.url, timeoutMs: effectiveTimeout(settings) });
  const touched = await journal.drain(db, scope, client);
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
    // Switched off while this waited in the queue: start nothing new.
    const settings = await readSettings(db, scope);
    if (!settings.enabled) {
      return [];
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
    // Switched off while this waited in the queue: start nothing new.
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

/**
 * A sale was added or edited. Registers it (or its correction) when the shop
 * fiscalizes and the sale is finished. In Germany an order that is still
 * being served starts its TSE transaction here.
 *
 * @returns {Promise<object|null>} the sale's `efr` snapshot, or null when
 *   fiscalization is off or the sale is not finished yet
 */
async function afterSaleSaved(
  saleId,
  context = {},
  { db: givenDb, budgetMs = CHECKOUT_BUDGET_MS } = {}
) {
  if (!saleId) {
    return null;
  }
  const work = saveTask(saleId, context, givenDb);
  const printer = await fiscalPrinterIn(context, givenDb);
  /* A fiscal printer prints while the till waits; past the budget the till
     would print its own receipt next to the fiscal one. Wait as long as the
     EFR may take there, and say who prints in the pending answer. */
  const outcome = await withinBudget(
    work,
    printer ? Math.max(budgetMs, printer + 5000) : budgetMs,
    printer
  );
  if (printer && outcome && typeof outcome === 'object') {
    outcome.fiscal_printer = true;
  }
  return outcome;
}

/* The EFR timeout of a fiscal-printer country, or 0 elsewhere. Never throws. */
async function fiscalPrinterIn(context, givenDb) {
  try {
    const scope = scopeOf(context);
    if (!scope) {
      return 0;
    }
    const db = givenDb || (await require('../models/base.model').getDb());
    const settings = await readSettings(db, scope);
    if (!settings.enabled || !countryProfile(settings.country).fiscalPrinter) {
      return 0;
    }
    return effectiveTimeout(settings);
  } catch (error) {
    return 0;
  }
}

/*
 * The till waits for the fiscal work only for so long. Past the budget it gets
 * a pending snapshot at once while the same ordered drain carries on.
 */
function withinBudget(work, budgetMs, printer) {
  return new Promise((resolve, reject) => {
    let late = false;
    const timeout = setTimeout(() => {
      late = true;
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

function saveTask(saleId, context, givenDb) {
  return whenEnabled(context, givenDb, null, async ({ db, scope, settings }) => {
    const sale = await loadSale(db, saleId);
    if (!sale) {
      return null;
    }
    const branch = context.branchSettings || (await loadBranch(db, scope));
    if (!isCompleted(sale)) {
      if (countryProfile(settings.country).startTransaction && sale.items?.length) {
        await journal.queueStart(db, scope, sale, receiptSettings(settings, branch));
        await drainScope(db, scope, settings);
      }
      return null;
    }
    const prepared = receiptSettings(settings, branch);
    // Older finished sales nobody queued (captain payments ...) go in first, so they leave first.
    await sweep(db, scope, settings, branch);
    let row;
    try {
      await ensureLoggedIn(db, scope, prepared, saleActor(sale));
      row = await journal.queueSale(db, scope, sale, prepared);
    } catch (error) {
      if (!error.efrConversion) {
        throw error;
      }
      return markUnconvertible(db, sale, error);
    }
    const touched = await drainScope(db, scope, settings);
    const { snapshot, sent } = snapshotOf(row, touched);
    if (!sent) {
      await db.collection('sales').updateOne({ _id: sale._id }, { $set: { efr: snapshot } });
    }
    return snapshot;
  });
}

function saleActor(sale) {
  return {
    id: sale.updated_by_id || sale.user_id || sale.created_by_id,
    name: sale.user_name || sale.updated_by || sale.created_by,
  };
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

/**
 * Sales are about to be deleted: write the void of every registered one now,
 * held until the sale is really gone, so a stop in between cannot lose it.
 *
 * @returns {Promise<string[]>} the held journal rows, for cancelSalesDeletion
 */
async function beforeSalesDeleted(sales, context = {}, { db: givenDb } = {}) {
  if (!Array.isArray(sales) || !sales.length) {
    return [];
  }
  return whenEnabled(context, givenDb, [], async ({ db, scope, settings }) => {
    const prepared = receiptSettings(settings, await loadBranch(db, scope));
    const held = [];
    for (const sale of sales) {
      if (sale && sale._id) {
        const row = await journal.queueVoid(db, scope, String(sale._id), {
          settings: prepared,
          hold: true,
        });
        if (row) {
          held.push(row._id);
        }
      }
    }
    return held;
  });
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
async function afterSalesDeleted(sales, context = {}, { db: givenDb } = {}) {
  if (!Array.isArray(sales) || !sales.length) {
    return [];
  }
  return whenEnabled(context, givenDb, [], async ({ db, scope, settings }) => {
    const branch = await loadBranch(db, scope);
    for (const sale of sales) {
      if (sale && sale._id) {
        await journal.queueVoid(db, scope, String(sale._id), {
          settings: receiptSettings(settings, branch),
        });
      }
    }
    return drainScope(db, scope, settings);
  });
}

/**
 * Lines of a sale were returned (Posnic's refund screen). Every return the
 * sale carries is queued once; one that is already queued is left alone.
 *
 * @returns the `efr` snapshot of the newest return, or null
 */
async function afterSaleReturned(saleId, context = {}, { db: givenDb } = {}) {
  return whenEnabled(context, givenDb, null, async ({ db, scope, settings }) => {
    const sale = await loadSale(db, saleId);
    const entries = (Array.isArray(sale?.items_return) ? sale.items_return : [])
      .map((entry) => entry && entry.returnArray)
      .filter(Boolean);
    if (!entries.length) {
      return null;
    }
    const prepared = receiptSettings(settings, await loadBranch(db, scope));
    let last = null;
    for (const entry of entries) {
      const row = await journal.queueReturn(db, scope, sale, entry, prepared);
      if (row) {
        last = row;
      }
    }
    const touched = await drainScope(db, scope, settings);
    if (!last) {
      return null;
    }
    return snapshotOf(last, touched).snapshot;
  });
}

const EVENT_KINDS = ['opening', 'cash_in', 'cash_out', 'z', 'x', 'login', 'logout', 'null'];

/**
 * A fiscal event without a sale.
 *
 * @param {object} event { type: opening|cash_in|cash_out|z|x|login|logout|null,
 *                         amount, description, reason, actor: { id, name } }
 * @returns the journal outcome { status, fn, message ... } or null when off
 */
async function recordEvent(context, event = {}, { db: givenDb } = {}) {
  if (!EVENT_KINDS.includes(event.type)) {
    throw Object.assign(new Error('Unknown EFR event'), { status: 400 });
  }
  return whenEnabled(context, givenDb, null, async ({ db, scope, settings }) => {
    const prepared = receiptSettings(settings, await loadBranch(db, scope));
    const actor = event.actor || {};
    if (event.type !== 'login' && event.type !== 'logout') {
      await ensureLoggedIn(db, scope, prepared, actor);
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
          reason: event.reason || cashReason(settings.country, event.type),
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
    const row = await journal.queueEvent(db, scope, {
      kind,
      label: event.type,
      body,
      settings: prepared,
    });
    const touched = await drainScope(db, scope, settings);
    return snapshotOf(row, touched).snapshot;
  });
}

/* HU needs a coded reason on every pay-in/out; elsewhere it is optional. */
function cashReason(country, type) {
  if (String(country).toUpperCase() !== 'HU') {
    return '';
  }
  if (type === 'cash_in') {
    return '08';
  }
  if (type === 'cash_out') {
    return '41';
  }
  return '';
}

/**
 * A receipt is printed again. Registered as a duplicate where the law asks
 * for it (FR, SE); elsewhere nothing to do.
 */
async function reprint(saleId, context = {}, actor = null, { db: givenDb, reason } = {}) {
  return whenEnabled(context, givenDb, null, async ({ db, scope, settings }) => {
    if (!countryProfile(settings.country).reprint) {
      return null;
    }
    const row = await journal.queueReprint(db, scope, saleId, { actor, reason });
    if (!row) {
      return null;
    }
    const touched = await drainScope(db, scope, settings);
    return snapshotOf(row, touched).snapshot;
  });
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

async function status(db, scope) {
  const settings = await readSettings(db, scope);
  const profile = countryProfile(settings.country);
  const client = createEfrClient({
    url: settings.url,
    timeoutMs: Math.min(settings.timeout_ms, 5000),
  });
  const [efr, pending, recent] = await Promise.all([
    settings.enabled ? client.state() : Promise.resolve(null),
    journal.pendingCount(db, scope),
    journal.recent(db, scope, { limit: 20 }),
  ]);
  return {
    enabled: settings.enabled,
    url: settings.url,
    country: settings.country,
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
  afterSaleReturned,
  recordEvent,
  reprint,
  quietly,
  retry: retryScope,
  status,
  scopeOf,
  withFiscalization,
};
