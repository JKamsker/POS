'use strict';

/*
 * A POSNIC SALE, AS AN efsta SIMPLE RECEIPT (ESR).
 *
 * Pure functions: a saved sale document and the shop's EFR settings in, the
 * body of POST /register out. Nothing here talks to a database or the EFR.
 *
 * The ESR is gross-based (https://docs.efsta.eu/efr/api/rule-set):
 *
 *   PosA  one Pos per sold line, its amount including tax; a line discount
 *         follows as a Mod on that line; a bill-level discount (extra
 *         discount, coupon, loyalty) is one Mod on all positions ("*").
 *   PayA  the means of payment. Cash rounding is a Pay line of its own
 *         (PayG "rounding"), an unpaid remainder is "open", overpayment is
 *         "change".
 *   TaxA  one line per tax group: gross, net and tax. A bill-level discount
 *         is spread over the groups in proportion to their gross, to the
 *         minor unit, so TaxA always adds up to T.
 *   T     the transaction total before cash rounding - what the tax lines
 *         add up to, and what the payments minus rounding add up to.
 *
 * Sale lines store `total` as the line's gross after its own discount, for
 * both tax-inclusive and tax-exclusive items (see services/tax-engine). That
 * figure, not a recalculation, is what goes to the EFR: the fiscal record
 * must say what the customer was charged.
 *
 * TN (receipt number) is not sent. The EFR keeps the gapless sequence per
 * terminal itself and returns the number it assigned; Posnic's own bill
 * number may legitimately skip (an abandoned payment can reserve one).
 */

const { createHash } = require('node:crypto');

const DEFAULT_PAYMENT_GROUP = 'creditcard';

const PAYMENT_GROUPS = Object.freeze([
  'cash',
  'change',
  'refund',
  'atm',
  'foreign',
  'debitcard',
  'mobile',
  'creditcard',
  'open',
  'creditnote',
  'loyalty',
  'title',
  'check',
  'rounding',
]);

/* Payment method names as shops type them, to efsta's standard groups. */
const PAYMENT_PATTERNS = [
  [/credit\s*note/i, 'creditnote'],
  [/cash|bar\b|contant|efectivo|esp[eè]ces|contanti/i, 'cash'],
  [/debit|maestro|ec[\s-]?karte|girocard|bancomat/i, 'debitcard'],
  [
    /upi|g\s*pay|google\s*pay|apple\s*pay|phone\s*pe|paytm|wallet|mobile|twint|swish|vipps|mobilepay|bizum|blik/i,
    'mobile',
  ],
  [/card|visa|master|amex|kredit/i, 'creditcard'],
  [/cheque|check|scheck/i, 'check'],
  [/voucher|gift|gutschein/i, 'title'],
  [/loyal|points|punkte/i, 'loyalty'],
  [/credit|on\s*account|pending|unpaid|later/i, 'open'],
];

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/* Minor units, half away from zero, without binary drift (1.005 -> 101). */
function toMinor(value, digits) {
  const factor = 10 ** digits;
  const n = num(value);
  const scaled = Math.round(Math.abs(n) * factor + 1e-7 * factor);
  return n < 0 ? -scaled : scaled;
}

function money(minor, digits) {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  if (digits === 0) {
    return sign + String(abs);
  }
  const factor = 10 ** digits;
  const whole = Math.floor(abs / factor);
  const fraction = String(abs % factor).padStart(digits, '0');
  return `${sign}${whole}.${fraction}`;
}

function decimal(value) {
  const n = Math.round(num(value) * 1000) / 1000;
  return String(n);
}

function rateText(rate) {
  return String(Math.round(num(rate) * 100) / 100);
}

/* Control characters become spaces: they have no place on a fiscal record. */
function clean(value, max = 120) {
  const text = String(value === undefined || value === null ? '' : value);
  let out = '';
  for (const character of text) {
    const code = character.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : character;
  }
  return out.trim().slice(0, max);
}

/* Local wall-clock time with seconds, the format the EFR expects in ESR.D. */
function efrDate(value) {
  const d = value instanceof Date ? value : new Date(value || Date.now());
  const time = Number.isNaN(d.getTime()) ? new Date() : d;
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}` +
    `T${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`
  );
}

function lineQuantity(line) {
  if (line.item_quantity !== undefined && line.item_quantity !== null) {
    return num(line.item_quantity);
  }
  if (line.quantity !== undefined && line.quantity !== null) {
    return num(line.quantity);
  }
  return num(line.qty);
}

function isBillable(line) {
  if (!line || line.return || line.cancelled) {
    return false;
  }
  const status = String(line.status || '').toLowerCase();
  if (status === 'cancelled' || status === 'canceled') {
    return false;
  }
  return lineQuantity(line) > 0;
}

/* The line's gross before its own discount, in minor units. */
function undiscountedGross(line, rate, quantity, digits) {
  const unit = num(line.item_price !== undefined ? line.item_price : line.sale_inline_item_price);
  if (unit <= 0) {
    return null;
  }
  const taxType = String(line.tax_type || 'inclusive').toLowerCase();
  if (taxType === 'exclusive') {
    return toMinor(unit * (1 + rate / 100) * quantity, digits);
  }
  return toMinor(unit * quantity, digits);
}

/*
 * The tax group letter for a rate. The mapping belongs to the EFR
 * installation (its profile knows which letter means which rate in its
 * country), so Posnic takes it from settings. Without one, the rate itself is
 * the group name - stable and unambiguous, never a letter that depends on
 * which rates happen to be on this bill.
 */
function taxGroupFor(rate, taxGroups) {
  const key = rateText(rate);
  const map = taxGroups && typeof taxGroups === 'object' ? taxGroups : {};
  const found = map[key] ?? map[`${key}%`] ?? map[String(num(rate))];
  if (found) {
    return clean(found, 10);
  }
  return key;
}

function paymentGroupFor(name, paymentGroups, fallback) {
  const label = clean(name, 60);
  const map = paymentGroups && typeof paymentGroups === 'object' ? paymentGroups : {};
  const lower = label.toLowerCase();
  for (const [key, group] of Object.entries(map)) {
    if (String(key).trim().toLowerCase() === lower && PAYMENT_GROUPS.includes(group)) {
      return group;
    }
  }
  for (const [pattern, group] of PAYMENT_PATTERNS) {
    if (pattern.test(label)) {
      return group;
    }
  }
  if (PAYMENT_GROUPS.includes(fallback)) {
    return fallback;
  }
  return DEFAULT_PAYMENT_GROUP;
}

/* multi_payment is { Cash: 200, Upi: 300 } on most sales and an array of
   { method|name|mode, amount } on a few writers. */
function paymentEntries(sale) {
  const multi = sale.multi_payment;
  if (Array.isArray(multi) && multi.length) {
    return multi
      .map((row) => [row?.method || row?.name || row?.mode || row?.payment_mode, row?.amount])
      .filter(([name, amount]) => name && num(amount) !== 0);
  }
  if (multi && typeof multi === 'object' && !Array.isArray(multi) && Object.keys(multi).length) {
    return Object.entries(multi).filter(([name, amount]) => name && num(amount) !== 0);
  }
  return null;
}

/* Spread `minor` over weights to the unit: largest remainder, sign kept. */
function spread(minor, weights) {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (!minor || !total) {
    return weights.map(() => 0);
  }
  const raw = weights.map((w) => (minor * w) / total);
  const shares = raw.map((value) => Math.trunc(value));
  let rest = minor - shares.reduce((sum, value) => sum + value, 0);
  const order = raw
    .map((value, index) => ({ index, fraction: Math.abs(value - Math.trunc(value)) }))
    .sort((a, b) => b.fraction - a.fraction);
  const step = rest < 0 ? -1 : 1;
  for (let i = 0; rest !== 0 && i < order.length * 2; i++) {
    shares[order[i % order.length].index] += step;
    rest -= step;
  }
  return shares;
}

/**
 * The register body for one completed sale.
 *
 * @param {object} sale      the saved sale document
 * @param {object} settings  { tl, tt, taxId, test, taxGroups, paymentGroups,
 *                             defaultPaymentGroup, currencyDigits }
 * @param {{ now?: Date }} [options]
 * @returns {{ body: object, digest: string }}
 */
function buildSaleTransaction(sale, settings = {}, { now = new Date() } = {}) {
  const digits = Number.isInteger(settings.currencyDigits) ? settings.currencyDigits : 2;
  const posA = [];
  const groups = new Map(); // TaxG -> { rate, grossMinor }
  const addToGroup = (group, rate, minor) => {
    const entry = groups.get(group) || { rate, grossMinor: 0 };
    entry.grossMinor += minor;
    groups.set(group, entry);
  };

  let position = 0;
  let linesMinor = 0;
  for (const line of (Array.isArray(sale.items) ? sale.items : []).filter(isBillable)) {
    const name = clean(line.name || line.item_name);
    if (!name) {
      continue;
    }
    position += 1;
    const quantity = lineQuantity(line);
    const rate = num(line.tax !== undefined ? line.tax : line.tax_rate);
    const group = taxGroupFor(rate, settings.taxGroups);
    const chargedMinor = toMinor(line.total !== undefined ? line.total : line.total_amount, digits);
    const fullMinor = undiscountedGross(line, rate, quantity, digits);
    const discountMinor =
      fullMinor !== null && fullMinor > chargedMinor ? fullMinor - chargedMinor : 0;
    const posMinor = chargedMinor + discountMinor;

    const pos = {
      _: 'Pos',
      PN: String(position),
      Dsc: name,
      TaxG: group,
      Amt: money(posMinor, digits),
      Qty: decimal(quantity),
    };
    if (quantity > 0) {
      pos.Pri = money(Math.round(posMinor / quantity), digits);
    }
    const unit = clean(line.item_unit || line.unit, 20);
    if (unit && unit.toLowerCase() !== 'qty') {
      pos.QtyU = unit;
    }
    const sku = clean(line.item_sku || line.sku, 60);
    if (sku) {
      pos.SKU = sku;
    }
    const barcode = clean(line.barcode_id || line.barcode, 30);
    if (/^\d{8,14}$/.test(barcode)) {
      pos.IN = barcode;
    }
    const categoryId = clean(line.category_id, 60);
    if (categoryId) {
      pos.Cat = categoryId;
      pos.CatN = clean(line.category_name) || categoryId;
    }
    posA.push(pos);
    if (discountMinor > 0) {
      posA.push({
        _: 'Mod',
        PN: String(position),
        Dsc: 'Discount',
        Amt: money(-discountMinor, digits),
      });
    }
    addToGroup(group, rate, chargedMinor);
    linesMinor += chargedMinor;
  }

  // Additional charges (service charge, packing ...) are positions of their own.
  for (const charge of Array.isArray(sale.charges) ? sale.charges : []) {
    const netMinor = toMinor(charge?.amount, digits);
    if (!netMinor) {
      continue;
    }
    const taxMinor = toMinor(charge.tax_amount, digits);
    const grossMinor = netMinor + taxMinor;
    const rate = netMinor ? Math.round((taxMinor / netMinor) * 10000) / 100 : 0;
    const group = taxGroupFor(rate, settings.taxGroups);
    position += 1;
    posA.push({
      _: 'Pos',
      PN: String(position),
      Dsc: clean(charge.name) || 'Charge',
      TaxG: group,
      Amt: money(grossMinor, digits),
    });
    addToGroup(group, rate, grossMinor);
    linesMinor += grossMinor;
  }

  if (!position) {
    const error = new Error('efr_sale_has_no_positions');
    error.code = 'efr_sale_has_no_positions';
    throw error;
  }

  // The bill's own total before cash rounding.
  const payableMinor = toMinor(
    sale.sales_total !== undefined ? sale.sales_total : sale.total,
    digits
  );
  const roundOffMinor = toMinor(
    sale.sales_round_off !== undefined ? sale.sales_round_off : sale.round_off,
    digits
  );
  const totalMinor = payableMinor - roundOffMinor;

  // Whatever lies between the lines and the total is a bill-level adjustment.
  const adjustmentMinor = totalMinor - linesMinor;
  if (adjustmentMinor !== 0) {
    posA.push({
      _: 'Mod',
      PN: '*',
      Dsc: adjustmentMinor < 0 ? 'Bill discount' : 'Bill surcharge',
      Amt: money(adjustmentMinor, digits),
    });
  }

  const groupEntries = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const shares = spread(
    adjustmentMinor,
    groupEntries.map(([, entry]) => Math.abs(entry.grossMinor))
  );
  const taxA = groupEntries.map(([group, entry], index) => {
    const grossMinor = entry.grossMinor + shares[index];
    const netMinor = Math.round(grossMinor / (1 + entry.rate / 100));
    return {
      _: 'Tax',
      TaxG: group,
      Prc: rateText(entry.rate),
      Net: money(netMinor, digits),
      TAmt: money(grossMinor - netMinor, digits),
      Amt: money(grossMinor, digits),
    };
  });

  // Payments: what was tendered, then rounding, open balance or change.
  const fallback = settings.defaultPaymentGroup || DEFAULT_PAYMENT_GROUP;
  const payA = [];
  let paidMinor = 0;
  const entries = paymentEntries(sale);
  if (entries) {
    for (const [name, amount] of entries) {
      const minor = toMinor(amount, digits);
      payA.push({
        _: 'Pay',
        Dsc: clean(name, 60),
        PayG: paymentGroupFor(name, settings.paymentGroups, fallback),
        Amt: money(minor, digits),
      });
      paidMinor += minor;
    }
  } else {
    const status = String(sale.payment_status || '').toLowerCase();
    const mode = clean(sale.payment_mode, 60);
    let minor = 0;
    if (status === 'paid') {
      minor = payableMinor;
    } else if (status === 'partial' || [true, 'true'].includes(sale.partial_check)) {
      minor = toMinor(sale.partial_balance, digits);
    }
    if (mode && minor) {
      payA.push({
        _: 'Pay',
        Dsc: mode,
        PayG: paymentGroupFor(mode, settings.paymentGroups, fallback),
        Amt: money(minor, digits),
      });
      paidMinor += minor;
    }
  }
  if (roundOffMinor) {
    payA.push({ _: 'Pay', Dsc: 'Rounding', PayG: 'rounding', Amt: money(-roundOffMinor, digits) });
  }
  const remainderMinor = payableMinor - paidMinor;
  if (remainderMinor > 0) {
    payA.push({ _: 'Pay', Dsc: 'Open balance', PayG: 'open', Amt: money(remainderMinor, digits) });
  } else if (remainderMinor < 0) {
    payA.push({ _: 'Pay', Dsc: 'Change', PayG: 'change', Amt: money(remainderMinor, digits) });
  }

  const esr = {
    D: efrDate(now),
    TL: clean(settings.tl, 40) || '1',
    TT: clean(settings.tt, 40) || '1',
    T: money(totalMinor, digits),
  };
  if (settings.taxId) {
    esr.TaxId = clean(settings.taxId, 40);
  }
  if (settings.test) {
    esr.Test = '1';
  }
  const operator = clean(sale.updated_by_id || sale.user_id || sale.created_by_id, 40);
  if (operator) {
    esr.Opr = operator;
  }
  const operatorName = clean(sale.user_name || sale.updated_by, 80);
  if (operatorName) {
    esr.OprN = operatorName;
  }
  const table = clean(sale.table_number, 40);
  if (table) {
    esr.TP = table;
  }
  esr.PosA = posA;
  esr.PayA = payA;
  esr.TaxA = taxA;

  return { body: { Tra: { ESR: esr } }, digest: contentDigest(esr) };
}

/*
 * What makes two registrations of one sale the same receipt: the positions
 * and the total. Payment is left out on purpose - settling an open balance
 * later is its own business case, not a reason to void and re-issue.
 */
function contentDigest(esr) {
  const relevant = { PosA: esr.PosA, T: esr.T, TaxA: esr.TaxA };
  return createHash('sha256').update(JSON.stringify(relevant)).digest('hex');
}

function negate(value) {
  const text = String(value);
  if (/^-/.test(text)) {
    return text.slice(1);
  }
  if (/^0+(\.0+)?$/.test(text)) {
    return text;
  }
  return '-' + text;
}

/**
 * The void of a registered sale: the original receipt with every amount
 * reversed (Pos.Pri keeps its sign) and a reference to what it cancels.
 *
 * @param {object} original  the registered body ({ Tra: { ESR } })
 * @param {object} reference { fn, tn, date, tl, tt } from the EFR's answer
 */
function buildVoidTransaction(original, reference, { now = new Date(), reason = '' } = {}) {
  const esr = original?.Tra?.ESR;
  if (!esr) {
    throw Object.assign(new Error('efr_void_without_original'), {
      code: 'efr_void_without_original',
    });
  }
  const amounts = (row, keys) => {
    const copy = { ...row };
    for (const key of keys) {
      if (copy[key] !== undefined) {
        copy[key] = negate(copy[key]);
      }
    }
    return copy;
  };
  const voided = {
    Void: '1',
    D: efrDate(now),
    TL: esr.TL,
    TT: esr.TT,
    T: negate(esr.T),
  };
  if (esr.TaxId) {
    voided.TaxId = esr.TaxId;
  }
  if (esr.Test) {
    voided.Test = esr.Test;
  }
  if (esr.Opr) {
    voided.Opr = esr.Opr;
  }
  if (esr.OprN) {
    voided.OprN = esr.OprN;
  }
  voided.RD = reference?.date || esr.D;
  voided.RTL = reference?.tl || esr.TL;
  voided.RTT = reference?.tt || esr.TT;
  if (reference?.tn) {
    voided.RTN = reference.tn;
  }
  if (reference?.fn) {
    voided.RFN = reference.fn;
  }
  const why = clean(reason, 120);
  if (why) {
    voided.Rsn = why;
  }
  voided.PosA = (esr.PosA || []).map((row) => {
    if (row._ === 'Pos') {
      return amounts(row, ['Amt', 'Qty']);
    }
    if (row._ === 'Mod') {
      return amounts(row, ['Amt']);
    }
    return { ...row };
  });
  voided.PayA = (esr.PayA || []).map((row) => amounts(row, ['Amt']));
  voided.TaxA = (esr.TaxA || []).map((row) => amounts(row, ['Net', 'TAmt', 'Amt']));
  return { Tra: { ESR: voided } };
}

module.exports = {
  PAYMENT_GROUPS,
  DEFAULT_PAYMENT_GROUP,
  buildSaleTransaction,
  buildVoidTransaction,
  contentDigest,
  efrDate,
  paymentGroupFor,
  taxGroupFor,
};
