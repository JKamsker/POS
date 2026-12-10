'use strict';

/*
 * FISCALIZATION THROUGH THE efsta FISCAL REGISTER - the part the rest of
 * Posnic calls.
 *
 *   afterSaleSaved(saleId, context)    a sale was added or edited
 *   afterSalesDeleted(sales, context)  sales were deleted (voided)
 *   retry(context)                     resend what is waiting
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
const { PAYMENT_GROUPS, DEFAULT_PAYMENT_GROUP } = require('./efr-receipt');
const journal = require('./efr-fiscal-journal');

const SETTINGS = 'efr_settings';
const RETRY_INTERVAL_MS = 60 * 1000;

const DEFAULTS = Object.freeze({
  enabled: false,
  url: DEFAULT_URL,
  timeout_ms: DEFAULT_TIMEOUT_MS,
  tl: '1',
  tt: '1',
  tax_id: '',
  test: false,
  tax_groups: {},
  payment_groups: {},
  default_payment_group: DEFAULT_PAYMENT_GROUP,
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

/** Clean, validated settings from a form or API body. Throws on bad input. */
function normalizeSettings(input = {}, previous = DEFAULTS) {
  const merged = { ...DEFAULTS, ...previous, ...input };
  const url = normalizeBaseUrl(merged.url);
  const timeout = Number(merged.timeout_ms);
  if (!Number.isFinite(timeout) || timeout < 1000 || timeout > 120000) {
    throw validationError('EFR timeout must be between 1000 and 120000 ms');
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
  return {
    enabled: isTrue(merged.enabled),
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
  return settings;
}

function receiptSettings(settings, branch = {}) {
  const digits = require('../utils/currency').policy(branch || {}).currencyDigits;
  return {
    tl: settings.tl,
    tt: settings.tt,
    taxId: settings.tax_id,
    test: settings.test,
    taxGroups: settings.tax_groups,
    paymentGroups: settings.payment_groups,
    defaultPaymentGroup: settings.default_payment_group,
    currencyDigits: digits,
  };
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

function remember(db, scope, settings) {
  known.set(`${scope.license}:${scope.branchId}`, { db, scope, settings });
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

async function writeSnapshots(db, rows) {
  for (const row of rows) {
    if (row.kind !== 'sale') {
      continue;
    }
    const filter = require('mongodb').ObjectId.isValid(row.sale_id)
      ? { _id: new (require('mongodb').ObjectId)(row.sale_id) }
      : { _id: row.sale_id };
    await db.collection('sales').updateOne(filter, { $set: { efr: journal.saleSnapshot(row) } });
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
      $or: [{ updated_date: { $gte: since } }, { created_date: { $gte: since } }],
    })
    .sort({ updated_date: 1, _id: 1 })
    .limit(100)
    .toArray();
  let queued = 0;
  for (const sale of missing.filter(isCompleted)) {
    try {
      await journal.queueSale(db, scope, sale, receiptSettings(settings, branch));
      queued += 1;
    } catch (error) {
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
  const client = createEfrClient({ url: settings.url, timeoutMs: settings.timeout_ms });
  const touched = await journal.drain(db, scope, client);
  await writeSnapshots(db, touched);
  return touched;
}

async function retryScope(db, scope) {
  const settings = await readSettings(db, scope);
  if (!settings.enabled) {
    return [];
  }
  return serialized(scope, async () => {
    await sweep(db, scope, settings, await loadBranch(db, scope));
    return drainScope(db, scope, settings);
  });
}

async function loadSale(db, saleId) {
  const { ObjectId } = require('mongodb');
  const id = ObjectId.isValid(String(saleId)) ? new ObjectId(String(saleId)) : saleId;
  return db.collection('sales').findOne({ _id: id });
}

async function loadBranch(db, scope) {
  const { ObjectId } = require('mongodb');
  if (!ObjectId.isValid(scope.branchId)) {
    return {};
  }
  return (await db.collection('branches').findOne({ _id: new ObjectId(scope.branchId) })) || {};
}

/**
 * A sale was added or edited. Registers it (or its correction) when the shop
 * fiscalizes and the sale is finished.
 *
 * @returns {Promise<object|null>} the sale's `efr` snapshot, or null when
 *   fiscalization is off or the sale is not finished yet
 */
async function afterSaleSaved(saleId, context = {}, { db: givenDb } = {}) {
  const scope = scopeOf(context);
  if (!scope || !saleId) {
    return null;
  }
  const db = givenDb || (await require('../models/base.model').getDb());
  const settings = await readSettings(db, scope);
  if (!settings.enabled) {
    return null;
  }
  remember(db, scope, settings);
  return serialized(scope, async () => {
    const sale = await loadSale(db, saleId);
    if (!isCompleted(sale)) {
      return null;
    }
    const branch = context.branchSettings || (await loadBranch(db, scope));
    let row;
    try {
      row = await journal.queueSale(db, scope, sale, receiptSettings(settings, branch));
    } catch (error) {
      return markUnconvertible(db, sale, error);
    }
    await sweep(db, scope, settings, branch);
    const touched = await drainScope(db, scope, settings);
    const mine = touched.filter((entry) => entry._id === row._id).pop();
    const snapshot = journal.saleSnapshot(mine || row);
    if (!mine) {
      await db.collection('sales').updateOne({ _id: sale._id }, { $set: { efr: snapshot } });
    }
    return snapshot;
  });
}

/** Sales were deleted: void every one that was registered. */
async function afterSalesDeleted(sales, context = {}, { db: givenDb } = {}) {
  const scope = scopeOf(context);
  if (!scope || !Array.isArray(sales) || !sales.length) {
    return [];
  }
  const db = givenDb || (await require('../models/base.model').getDb());
  const settings = await readSettings(db, scope);
  if (!settings.enabled) {
    return [];
  }
  remember(db, scope, settings);
  return serialized(scope, async () => {
    for (const sale of sales) {
      if (sale && sale._id) {
        await journal.queueVoid(db, scope, String(sale._id));
      }
    }
    return drainScope(db, scope, settings);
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

async function status(db, scope) {
  const settings = await readSettings(db, scope);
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
    efr,
    pending,
    recent: recent.map((row) => ({
      id: row._id,
      kind: row.kind,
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
  normalizeSettings,
  readSettings,
  writeSettings,
  isCompleted,
  afterSaleSaved,
  afterSalesDeleted,
  retry: retryScope,
  status,
  scopeOf,
  withFiscalization,
};
