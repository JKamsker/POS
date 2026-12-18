'use strict';

/*
 * POSNIC BUSINESS EVENTS, AS efsta SIMPLE RECEIPTS (ESR).
 *
 * Pure functions: a saved sale (or a return, a cash movement, a report
 * request) and the shop's EFR settings in, the body of POST /register out.
 * Nothing here talks to a database or the EFR.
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
 *
 * What a country adds on top (operator tax numbers, categories, the German
 * TSE start, reasons ...) comes from services/efr-countries.js, selected by
 * settings.country.
 */

const { createHash } = require('node:crypto');
const { countryProfile } = require('./efr-countries');
const { deviceRef } = require('./efr-config');

const DEFAULT_PAYMENT_GROUP = 'creditcard';
/* The tax group of money that is no turnover: pay-in, pay-out, float. */
const DEFAULT_NON_TAXABLE_GROUP = 'E';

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

/* Wall-clock parts in an IANA zone; null when no zone or an invalid one. */
function zonedParts(time, timeZone) {
  if (!timeZone || typeof timeZone !== 'string') {
    return null;
  }
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = {};
    for (const part of formatter.formatToParts(time)) {
      parts[part.type] = part.value;
    }
    return parts;
  } catch {
    return null;
  }
}

/*
 * Wall-clock time with seconds, the format the EFR expects in ESR.D. With a
 * valid IANA `timeZone` it is the time in that zone (the branch's), else the
 * server's local time.
 */
function efrDate(value, timeZone) {
  const d = value instanceof Date ? value : new Date(value || Date.now());
  const time = Number.isNaN(d.getTime()) ? new Date() : d;
  const zoned = zonedParts(time, timeZone);
  if (zoned) {
    const hour = zoned.hour === '24' ? '00' : zoned.hour;
    return `${zoned.year}-${zoned.month}-${zoned.day}T${hour}:${zoned.minute}:${zoned.second}`;
  }
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}` +
    `T${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`
  );
}

function digitsOf(settings) {
  if (Number.isInteger(settings.currencyDigits)) {
    return settings.currencyDigits;
  }
  return 2;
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
  if (taxType === 'exclusive' || taxType === 'exc') {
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

/*
 * The rate of an additional charge. A recorded rate wins. Without one, the
 * rate is derived from tax and net, but a tax rounded to the minor unit gives
 * a wrong quotient (0.05 at 10% has tax 0.01 = 20%), so a configured rate
 * that reproduces the stored tax is preferred over the raw quotient.
 */
function chargeRate(charge, netMinor, taxMinor, taxGroups, digits) {
  const recorded = charge.tax_rate;
  if (
    recorded !== undefined &&
    recorded !== null &&
    recorded !== '' &&
    Number.isFinite(+recorded)
  ) {
    return num(recorded);
  }
  if (!taxMinor) {
    return 0;
  }
  const configured = Object.keys(taxGroups && typeof taxGroups === 'object' ? taxGroups : {})
    .map((key) => parseFloat(key))
    .filter((value) => Number.isFinite(value) && value > 0);
  const match = configured.find(
    (value) => Math.round(netMinor * (value / 100) + 1e-7) === Math.abs(taxMinor)
  );
  if (match !== undefined) {
    return match;
  }
  return Math.round((taxMinor / netMinor) * 10000) / 100;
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

/* "Anna=123" looked up by operator id first; a name entry only when no id entry matches. */
function lookupOperator(map, id, name) {
  if (!map || typeof map !== 'object') {
    return '';
  }
  const entries = Object.entries(map).map(([key, value]) => [
    String(key).trim().toLowerCase(),
    value,
  ]);
  for (const wanted of [id, name]) {
    const key = String(wanted || '')
      .trim()
      .toLowerCase();
    if (!key) {
      continue;
    }
    const found = entries.find(([entry]) => entry === key);
    if (found) {
      return clean(found[1], 40);
    }
  }
  return '';
}

/* BE accepts only a fixed list of units. */
function allowedUnit(unit, allowed) {
  const text = String(unit || '')
    .trim()
    .toLowerCase();
  const aliases = {
    kg: 'kg',
    kgs: 'kg',
    kilogram: 'kg',
    kilo: 'kg',
    l: 'l',
    ltr: 'l',
    litre: 'l',
    liter: 'l',
    m: 'm',
    meter: 'm',
    metre: 'm',
    h: 'h',
    hr: 'h',
    hour: 'h',
    hours: 'h',
  };
  const mapped = aliases[text];
  if (mapped && allowed.includes(mapped)) {
    return mapped;
  }
  return allowed[0];
}

/* Operators set to training mode, by user id or name: their receipts carry Test=1. */
function isTrainingOperator(list, id, name) {
  if (!Array.isArray(list) || !list.length) {
    return false;
  }
  const wanted = [id, name]
    .map((value) =>
      String(value || '')
        .trim()
        .toLowerCase()
    )
    .filter(Boolean);
  return list.some((entry) =>
    wanted.includes(
      String(entry || '')
        .trim()
        .toLowerCase()
    )
  );
}

/*
 * The head every transaction carries: when, which terminal, who.
 * `actor` is { id, name } of the operator.
 */
function header(settings, actor, { now = new Date() } = {}) {
  const profile = countryProfile(settings.country);
  const esr = {
    D: efrDate(now, settings.timeZone),
    TL: clean(settings.tl, 40) || '1',
    TT: clean(settings.tt, 40) || '1',
  };
  if (settings.taxId) {
    esr.TaxId = clean(settings.taxId, 40);
  }
  const operator = clean(actor?.id, 40);
  const operatorName = clean(actor?.name, 80);
  if (settings.test || isTrainingOperator(settings.trainingOperators, operator, operatorName)) {
    esr.Test = '1';
  }
  if (operator) {
    esr.Opr = operator;
  } else if (operatorName) {
    esr.Opr = operatorName.slice(0, 40);
  }
  if (operatorName) {
    esr.OprN = operatorName;
  }
  const tin = lookupOperator(settings.operatorTins, operator, operatorName);
  if (tin) {
    esr.OprTIN = tin;
  }
  if (profile.operatorSsn) {
    const ssn = lookupOperator(settings.operatorSsns, operator, operatorName);
    if (ssn) {
      esr.OprSSN = ssn;
    }
  }
  return esr;
}

const OPERATOR_KEYS = ['Opr', 'OprN', 'OprTIN', 'OprSSN'];

function hasActor(actor) {
  return Boolean(actor && (actor.id || actor.name));
}

/* The operator fields of the acting user, built like a sale's. */
function actorFields(settings, actor, now) {
  const head = header(settings, actor, { now });
  const out = {};
  for (const key of OPERATOR_KEYS) {
    if (head[key] !== undefined) {
      out[key] = head[key];
    }
  }
  return out;
}

/*
 * Who a sale's receipt is issued by: an id and a name of the SAME person. A
 * paid-bill correction keeps the seller in user_id/user_name and records the
 * corrector in updated_by_id/updated_by, so the two must never be mixed.
 */
function saleActor(sale) {
  if (!sale) {
    return {};
  }
  const pairs = [
    [sale.updated_by_id, sale.updated_by],
    [sale.user_id, sale.user_name],
    [sale.created_by_id, sale.created_by],
  ];
  for (const [id, name] of pairs) {
    if (id) {
      // updated_by is sometimes the id again; the seller's name only fits the seller's id.
      const sameAsSeller = String(id) === String(sale.user_id || '');
      const named = name && String(name) !== String(id) ? name : '';
      return { id, name: named || (sameAsSeller ? sale.user_name : '') || '' };
    }
  }
  return { name: sale.user_name || sale.updated_by || sale.created_by || '' };
}

/* One sold (or returned, with sign -1) line as a Pos, plus its line discount. */
function linePositions(line, position, settings, profile, digits, sign, context) {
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
    Dsc: clean(line.name || line.item_name),
    TaxG: group,
    Amt: money(sign * posMinor, digits),
    Qty: decimal(sign * quantity),
  };
  if (quantity > 0) {
    pos.Pri = money(Math.round(posMinor / quantity), digits);
  }
  const unit = clean(line.item_unit || line.unit, 20);
  if (profile.quantityUnits) {
    pos.QtyU = allowedUnit(unit, profile.quantityUnits);
  } else if (unit && unit.toLowerCase() !== 'qty') {
    pos.QtyU = unit;
  }
  let sku = clean(line.item_sku || line.sku, 60);
  if (!sku && profile.sku) {
    sku = clean(line.item_id || line.item, 60);
  }
  if (sku) {
    pos.SKU = sku;
  }
  const barcode = clean(line.barcode_id || line.barcode, 30);
  if (/^\d{8,14}$/.test(barcode)) {
    pos.IN = barcode;
  } else if (profile.publicArticle) {
    const fallback = sku || clean(line.item_id || line.item, 30);
    if (fallback) {
      pos.IN = fallback;
    }
  }
  const categoryId = clean(line.category_id, 60);
  if (categoryId) {
    pos.Cat = categoryId;
    pos.CatN = clean(line.category_name) || categoryId;
  } else if (profile.category) {
    pos.Cat = '0';
    pos.CatN = clean(line.category_name) || 'General';
  }
  if (profile.registrationTime && context.registeredAt) {
    pos.TS = context.registeredAt;
  }
  if (profile.positionReference && context.referenceFn) {
    pos.RFN = context.referenceFn;
  }
  if (profile.inputDevice && context.device) {
    pos.Dev = context.device;
  }
  const rows = [pos];
  if (discountMinor > 0) {
    const mod = {
      _: 'Mod',
      PN: String(position),
      Dsc: 'Discount',
      Amt: money(-sign * discountMinor, digits),
    };
    if (profile.discountCode) {
      mod.Cat = 'LINE';
    }
    rows.push(mod);
  }
  return { rows, group, rate, chargedMinor: sign * chargedMinor };
}

function taxLines(groups, adjustmentMinor, digits) {
  const groupEntries = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const shares = spread(
    adjustmentMinor,
    groupEntries.map(([, entry]) => Math.abs(entry.grossMinor))
  );
  return groupEntries.map(([group, entry], index) => {
    const grossMinor = entry.grossMinor + shares[index];
    // Half away from zero, so a refund mirrors its sale to the cent.
    const netMinor =
      Math.sign(grossMinor) * Math.round(Math.abs(grossMinor) / (1 + entry.rate / 100));
    return {
      _: 'Tax',
      TaxG: group,
      Prc: rateText(entry.rate),
      Net: money(netMinor, digits),
      TAmt: money(grossMinor - netMinor, digits),
      Amt: money(grossMinor, digits),
    };
  });
}

function billAdjustment(adjustmentMinor, profile, digits) {
  const mod = {
    _: 'Mod',
    PN: '*',
    Dsc: adjustmentMinor < 0 ? 'Bill discount' : 'Bill surcharge',
    Amt: money(adjustmentMinor, digits),
  };
  if (profile.discountCode) {
    mod.Cat = adjustmentMinor < 0 ? 'BILL' : 'SURCHARGE';
  }
  return mod;
}

/* Country fields that describe the whole sale document. */
function applyDocumentFields(esr, sale, profile, totalMinor) {
  if (profile.transactionPoint && !esr.TP) {
    esr.TP = clean(sale.table_number, 40) || clean(sale.dine_type, 40) || 'Counter';
  }
  if (profile.documentType) {
    esr.DT = profile.documentType;
  }
  if (profile.operationType) {
    esr.FR_OperationType = totalMinor < 0 ? 'Remboursement' : 'Vente';
  }
  if (profile.documentOutput) {
    esr.DO = profile.documentOutput;
  }
}

/* When the order was taken: D0 for the German TSE, TS for Swedish lines. */
function orderTime(sale) {
  return sale.order_date || sale.created_date || sale.date || null;
}

/**
 * The register body for one completed sale.
 *
 * @param {object} sale      the saved sale document
 * @param {object} settings  { country, tl, tt, taxId, test, taxGroups,
 *                             paymentGroups, defaultPaymentGroup,
 *                             operatorTins, operatorSsns, currencyDigits }
 * @param {{ now?: Date, tid?: string, actor?: object }} [options] tid: the TSE
 *   transaction id from TraS (DE); actor: { id, name } of the operator issuing
 *   it (a correction's), else the sale's own
 * @returns {{ body: object, digest: string }}
 */
function buildSaleTransaction(sale, settings = {}, { now = new Date(), tid = '', actor } = {}) {
  const digits = digitsOf(settings);
  const profile = countryProfile(settings.country);
  const posA = [];
  const groups = new Map(); // TaxG -> { rate, grossMinor }
  const addToGroup = (group, rate, minor) => {
    const entry = groups.get(group) || { rate, grossMinor: 0 };
    entry.grossMinor += minor;
    groups.set(group, entry);
  };
  const ordered = orderTime(sale);
  const zone = settings.timeZone;
  const context = { registeredAt: efrDate(ordered || now, zone) };
  // DE: the handheld that took the order, once the EFR knows it from Cfg.Dev.
  if (settings.inputDevices) {
    const device = deviceRef(sale.client?.device_id);
    /* A list names the devices the EFR accepted with the last Cfg; a handheld
       paired since then is left out until the next Cfg names it. */
    if (
      device &&
      (!Array.isArray(settings.inputDevices) || settings.inputDevices.includes(device))
    ) {
      context.device = device;
    }
  }

  let position = 0;
  let linesMinor = 0;
  for (const line of (Array.isArray(sale.items) ? sale.items : []).filter(isBillable)) {
    if (!clean(line.name || line.item_name)) {
      continue;
    }
    position += 1;
    const mapped = linePositions(line, position, settings, profile, digits, 1, context);
    posA.push(...mapped.rows);
    addToGroup(mapped.group, mapped.rate, mapped.chargedMinor);
    linesMinor += mapped.chargedMinor;
  }

  // Additional charges (service charge, packing ...) are positions of their own.
  for (const charge of Array.isArray(sale.charges) ? sale.charges : []) {
    const netMinor = toMinor(charge?.amount, digits);
    if (!netMinor) {
      continue;
    }
    const taxMinor = toMinor(charge.tax_amount, digits);
    const grossMinor = netMinor + taxMinor;
    const rate = chargeRate(charge, netMinor, taxMinor, settings.taxGroups, digits);
    const group = taxGroupFor(rate, settings.taxGroups);
    position += 1;
    const pos = {
      _: 'Pos',
      PN: String(position),
      Dsc: clean(charge.name) || 'Charge',
      TaxG: group,
      Amt: money(grossMinor, digits),
    };
    if (profile.category) {
      pos.Cat = 'CHARGE';
      pos.CatN = 'Charges';
    }
    if (profile.sku) {
      pos.SKU = 'CHARGE';
    }
    if (profile.publicArticle) {
      pos.IN = 'CHARGE';
    }
    if (profile.registrationTime) {
      pos.TS = context.registeredAt;
    }
    posA.push(pos);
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
    posA.push(billAdjustment(adjustmentMinor, profile, digits));
  }
  const taxA = taxLines(groups, adjustmentMinor, digits);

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
    } else if (/^partial/.test(status) || [true, 'true'].includes(sale.partial_check)) {
      // "Partialy Paid" is how invoice payments and the sales list spell it.
      minor = toMinor(sale.partial_balance, digits);
    }
    if (minor) {
      // A paid sale without a recorded method is not open: use the default group.
      payA.push({
        _: 'Pay',
        Dsc: mode || 'Payment',
        PayG: mode ? paymentGroupFor(mode, settings.paymentGroups, fallback) : fallback,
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

  // The acting operator (a correction's) when given, else the sale's own.
  const esr = header(settings, hasActor(actor) ? actor : saleActor(sale), { now });
  esr.T = money(totalMinor, digits);
  const table = clean(sale.table_number, 40);
  if (table) {
    esr.TP = table;
  }
  if (profile.startTransaction) {
    esr.D0 = efrDate(ordered || now, zone);
    if (tid) {
      esr.TID = String(tid);
    }
  }
  applyDocumentFields(esr, sale, profile, totalMinor);
  esr.PosA = posA;
  esr.PayA = payA;
  esr.TaxA = taxA;

  return { body: { Tra: { ESR: esr } }, digest: contentDigest(esr) };
}

/*
 * What makes two registrations of one sale the same receipt: the positions,
 * the total and the means of payment actually tendered (a paid-bill
 * correction from Cash to Card must reach the fiscal record). Time, the TSE
 * id, rounding and change are left out; so are the payments of a sale that
 * still has an open balance - collecting it later is its own business case,
 * not a reason to void and re-issue.
 */
function contentDigest(esr, { withPayments = true } = {}) {
  const positions = (esr.PosA || []).map((row) => {
    const { TS, ...rest } = row;
    return rest;
  });
  const payRows = esr.PayA || [];
  const settled = withPayments && !payRows.some((row) => row.PayG === 'open');
  const tendered = settled
    ? payRows
        .filter((row) => !['rounding', 'change', 'open'].includes(row.PayG))
        .map((row) => ({ PayG: row.PayG, Amt: row.Amt }))
    : [];
  const relevant = { PosA: positions, T: esr.T, TaxA: esr.TaxA, PayA: tendered };
  return createHash('sha256').update(JSON.stringify(relevant)).digest('hex');
}

/**
 * DE: the start of a transaction (TraS). Sent as soon as the order exists;
 * the answer carries the TSE transaction id (TID) the closing Tra repeats.
 */
function buildStartTransaction(sale, settings = {}, { now = new Date() } = {}) {
  const esr = header(settings, saleActor(sale), { now: orderTime(sale) || now });
  return { TraS: { ESR: esr } };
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

function referenceFields(target, reference, original) {
  target.RD = reference?.date || original?.D;
  target.RTL = reference?.tl || original?.TL;
  target.RTT = reference?.tt || original?.TT;
  if (reference?.tn) {
    target.RTN = reference.tn;
  }
  if (reference?.fn) {
    target.RFN = reference.fn;
  }
}

/**
 * The void of a registered sale: the original receipt with every amount
 * reversed (Pos.Pri keeps its sign) and a reference to what it cancels.
 *
 * @param {object} original  the registered body ({ Tra: { ESR } })
 * @param {object} reference { fn, tn, date, tl, tt } from the EFR's answer
 */
function buildVoidTransaction(
  original,
  reference,
  { now = new Date(), reason = '', country = '', actor, settings = {} } = {}
) {
  const esr = original?.Tra?.ESR;
  if (!esr) {
    throw Object.assign(new Error('efr_void_without_original'), {
      code: 'efr_void_without_original',
    });
  }
  const profile = countryProfile(country || settings.country);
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
    D: efrDate(now, settings.timeZone),
    TL: esr.TL,
    TT: esr.TT,
    T: negate(esr.T),
  };
  const acting = hasActor(actor)
    ? actorFields({ ...settings, country: country || settings.country }, actor, now)
    : null;
  for (const key of ['TaxId', 'Test', ...OPERATOR_KEYS, 'TP', 'DT', 'DO']) {
    const source = acting && OPERATOR_KEYS.includes(key) ? acting : esr;
    if (source[key]) {
      voided[key] = source[key];
    }
  }
  if (profile.startTransaction && esr.D0) {
    voided.D0 = efrDate(now, settings.timeZone);
  }
  if (profile.operationType) {
    voided.FR_OperationType = 'Remboursement';
  }
  referenceFields(voided, reference, esr);
  const why = clean(profile.voidReason || reason, 120);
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

/**
 * A return of some lines of a registered sale (Posnic's refund screen): a
 * receipt of its own with negative positions, referencing the original.
 *
 * @param {object} sale     the original sale document
 * @param {object} entry    one items_return[].returnArray of that sale
 * @param {object} reference { fn, tn, date, tl, tt } of the original
 */
function buildReturnTransaction(
  sale,
  entry,
  reference,
  settings = {},
  { now = new Date(), actor = null } = {}
) {
  const digits = digitsOf(settings);
  const profile = countryProfile(settings.country);
  const lines = (Array.isArray(entry?.returnValue) ? entry.returnValue : []).filter(
    (line) => line && lineQuantity(line) > 0 && clean(line.item_name || line.name)
  );
  if (!lines.length) {
    throw Object.assign(new Error('efr_return_has_no_positions'), {
      code: 'efr_return_has_no_positions',
    });
  }
  const groups = new Map();
  const posA = [];
  let linesMinor = 0;
  const context = {
    registeredAt: efrDate(now, settings.timeZone),
    referenceFn: reference?.fn || '',
  };
  lines.forEach((line, index) => {
    const mapped = linePositions(line, index + 1, settings, profile, digits, -1, context);
    posA.push(...mapped.rows);
    const groupEntry = groups.get(mapped.group) || { rate: mapped.rate, grossMinor: 0 };
    groupEntry.grossMinor += mapped.chargedMinor;
    groups.set(mapped.group, groupEntry);
    linesMinor += mapped.chargedMinor;
  });

  const refundedMinor = toMinor(entry.itemsTotalAmount, digits);
  const roundOffMinor = toMinor(entry.roundOff, digits);
  const totalMinor = -(refundedMinor - roundOffMinor);
  const adjustmentMinor = totalMinor - linesMinor;
  if (adjustmentMinor !== 0) {
    posA.push(billAdjustment(adjustmentMinor, profile, digits));
  }

  const firstPayment = (paymentEntries(sale) || [[sale.payment_mode || 'Cash']])[0][0];
  const payA = [
    {
      _: 'Pay',
      Dsc: clean(firstPayment, 60) || 'Refund',
      PayG: paymentGroupFor(
        firstPayment,
        settings.paymentGroups,
        settings.defaultPaymentGroup || DEFAULT_PAYMENT_GROUP
      ),
      Amt: money(-refundedMinor, digits),
    },
  ];
  if (roundOffMinor) {
    payA.push({ _: 'Pay', Dsc: 'Rounding', PayG: 'rounding', Amt: money(roundOffMinor, digits) });
  }

  // Who made the return (its refund entry), else whoever last changed the sale.
  const operator = actor && (actor.id || actor.name) ? actor : saleActor(sale);
  const esr = header(settings, operator, { now });
  esr.T = money(totalMinor, digits);
  referenceFields(esr, reference, null);
  const why = clean(profile.returnReason || entry.reason || 'Return', 120);
  esr.Rsn = why;
  applyDocumentFields(esr, sale, profile, totalMinor);
  esr.PosA = posA;
  esr.PayA = payA;
  esr.TaxA = taxLines(groups, adjustmentMinor, digits);
  return { Tra: { ESR: esr } };
}

/**
 * Money into or out of the drawer that is no sale: the opening float
 * (NFS=INI), a pay-in (positive) or pay-out (negative) (NFS=PAY).
 */
function buildCashTransaction(
  { kind, amount, description = '', reason = '', actor },
  settings = {},
  { now = new Date() } = {}
) {
  const digits = digitsOf(settings);
  const minor = toMinor(amount, digits);
  const group = clean(settings.nonTaxableGroup, 10) || DEFAULT_NON_TAXABLE_GROUP;
  const esr = header(settings, actor, { now });
  esr.NFS = kind === 'opening' ? 'INI' : 'PAY';
  esr.T = money(minor, digits);
  const label =
    clean(description, 60) ||
    (kind === 'opening' ? 'Opening balance' : minor < 0 ? 'Pay out' : 'Pay in');
  if (reason) {
    esr.Rsn = clean(reason, 40);
  }
  esr.PosA = [{ _: 'Pos', PN: '1', Dsc: label, TaxG: group, Amt: money(minor, digits) }];
  esr.PayA = [{ _: 'Pay', Dsc: 'Cash', PayG: 'cash', Amt: money(minor, digits) }];
  return { Tra: { ESR: esr } };
}

/** Z (closes the day) or X (interim) report. */
function buildReportTransaction(type, actor, settings = {}, { now = new Date() } = {}) {
  const esr = header(settings, actor, { now });
  esr.NFS = type === 'X' ? 'X' : 'Z';
  return { Tra: { ESR: esr } };
}

/** Operator login / logout (mandatory before selling in BE). */
function buildOperatorEvent(type, actor, settings = {}, { now = new Date() } = {}) {
  const esr = header(settings, actor, { now });
  esr.NFS = type === 'logout' ? 'LOGOUT' : 'LOGIN';
  return { Tra: { ESR: esr } };
}

/**
 * A reprint of a registered receipt (NFS=DUP): the original's content,
 * referencing its fiscal number. SE also references the fiscal code.
 */
function buildReprintTransaction(
  original,
  reference,
  { now = new Date(), reason = 'Reprint', actor, settings = {} } = {}
) {
  const esr = original?.Tra?.ESR;
  if (!esr) {
    throw Object.assign(new Error('efr_reprint_without_original'), {
      code: 'efr_reprint_without_original',
    });
  }
  const { TID, D0, ...rest } = esr;
  const dup = { ...rest, NFS: 'DUP', D: efrDate(now, settings.timeZone) };
  if (hasActor(actor)) {
    for (const key of OPERATOR_KEYS) {
      delete dup[key];
    }
    Object.assign(dup, actorFields(settings, actor, now));
  }
  referenceFields(dup, reference, esr);
  if (reference?.code) {
    dup.RFiscal = String(reference.code);
  }
  dup.Rsn = clean(reason, 120) || 'Reprint';
  return { Tra: { ESR: dup } };
}

const PAY_KEY = '|';

/* Bookkeeping groups: they say what is still owed or given back, not how a
   payment was made, so a settlement never uses them as its tender. */
const NOT_TENDER = Object.freeze(['open', 'change', 'rounding']);

function settlementGroup(group, fallback) {
  if (PAYMENT_GROUPS.includes(group) && !NOT_TENDER.includes(group)) {
    return group;
  }
  if (PAYMENT_GROUPS.includes(fallback) && !NOT_TENDER.includes(fallback)) {
    return fallback;
  }
  return DEFAULT_PAYMENT_GROUP;
}

function minorOf(rows, digits, keep) {
  const out = new Map();
  for (const row of rows || []) {
    if (!keep(row)) {
      continue;
    }
    const key = `${row.PayG}${PAY_KEY}${row.Dsc || ''}`;
    out.set(key, (out.get(key) || 0) + toMinor(row.Amt, digits));
  }
  return out;
}

/**
 * How much of a registered receipt's open balance got paid since, and with
 * what. `registered` and `next` are register bodies of the same sale (same
 * articles); `settled` is { minor, rows: [{ group, dsc, minor }] } of the
 * payments already registered against it; `method` names the means of a
 * payment recorded elsewhere (an invoice payment), which wins.
 *
 * @returns {{ minor: number, lines: { group, dsc, minor }[], rows: object[] }}
 *   minor 0 when nothing new was paid; rows is the new `settled.rows`
 */
function openBalanceSettlement(
  registered,
  next,
  settled = {},
  settings = {},
  { method = '', intents = [] } = {}
) {
  const digits = digitsOf(settings);
  const before = registered?.Tra?.ESR?.PayA || [];
  const after = next?.Tra?.ESR?.PayA || [];
  const isOpen = (row) => row.PayG === 'open';
  const tendered = (row) => !NOT_TENDER.includes(row.PayG);
  const total = (map) => [...map.values()].reduce((a, b) => a + b, 0);
  const openBefore = total(minorOf(before, digits, isOpen));
  const openAfter = total(minorOf(after, digits, isOpen));
  const settledMinor = Number(settled.minor) || 0;
  const minor = openBefore - settledMinor - Math.max(0, openAfter);
  const earlier = new Map();
  for (const row of Array.isArray(settled.rows) ? settled.rows : []) {
    const key = `${row.group}${PAY_KEY}${row.dsc || ''}`;
    earlier.set(key, (earlier.get(key) || 0) + (Number(row.minor) || 0));
  }
  if (minor <= 0) {
    return { minor: 0, lines: [], rows: Array.isArray(settled.rows) ? settled.rows : [] };
  }
  const fallback = settings.defaultPaymentGroup || DEFAULT_PAYMENT_GROUP;
  let lines = [];
  const named = clean(method, 60);
  const recorded = recordedPayments(intents, openBefore, settledMinor, minor, settings, digits);
  if (recorded.length) {
    /* Payments recorded with their own amount and means (an invoice
       payment): each pays its own part of the balance, whichever save
       registers it, and what none of them covers stays a line of its own. */
    lines = recorded;
    const rest = minor - recorded.reduce((sum, line) => sum + line.minor, 0);
    if (rest > 0) {
      lines.push({
        group: settlementGroup(fallback, fallback),
        dsc: named || 'Payment',
        minor: rest,
      });
    }
  } else if (named) {
    const group = paymentGroupFor(named, settings.paymentGroups, fallback);
    lines = [{ group: settlementGroup(group, fallback), dsc: named, minor }];
  } else {
    // What the sale shows as tendered now, less what the receipt and earlier payments had.
    const was = minorOf(before, digits, tendered);
    const now = minorOf(after, digits, tendered);
    for (const [key, amount] of now.entries()) {
      const delta = amount - (was.get(key) || 0) - (earlier.get(key) || 0);
      if (delta > 0) {
        const cut = key.indexOf(PAY_KEY);
        lines.push({ group: key.slice(0, cut), dsc: key.slice(cut + 1), minor: delta });
      }
    }
    if (lines.reduce((sum, line) => sum + line.minor, 0) !== minor) {
      // The sale's own rows do not add up to what was paid: one line for all of it.
      const main = lines.sort((a, b) => b.minor - a.minor)[0];
      lines = [
        { group: settlementGroup(main?.group, fallback), dsc: main?.dsc || 'Payment', minor },
      ];
    }
  }
  const rows = [...(Array.isArray(settled.rows) ? settled.rows : []), ...lines];
  return { minor, lines, rows };
}

/**
 * A corrected receipt of a sale whose open balance was partly paid by
 * NFS=PAY transactions: those payments are on record already, so in the
 * replacement they stay open (the PAY rows clear that part) instead of
 * being counted a second time as its tender.
 *
 * @param {{ group, dsc, minor }[]} settledRows  what the PAY rows registered
 * @returns {{ body: object, minor: number, rows: object[] }} the re-based
 *   body, and how much of it the PAY rows settle
 */
function rebaseOnSettled(body, settledRows, settings = {}) {
  const digits = digitsOf(settings);
  const esr = body?.Tra?.ESR;
  const paid = (Array.isArray(settledRows) ? settledRows : []).filter(
    (row) => row && row.minor > 0
  );
  if (!esr || !Array.isArray(esr.PayA) || !paid.length) {
    return { body, minor: 0, rows: [] };
  }
  const pays = esr.PayA.map((row) => ({ ...row, minor: toMinor(row.Amt, digits) }));
  const takeFrom = (row, want) => {
    const taken = Math.min(row.minor, want);
    row.minor -= taken;
    return taken;
  };
  let moved = 0;
  const rows = [];
  for (const line of paid) {
    let want = line.minor;
    // The same means first, then whatever else the sale shows as tendered.
    const same = pays.filter(
      (row) => row.PayG === line.group && (row.Dsc || '') === (line.dsc || '') && row.minor > 0
    );
    const other = pays
      .filter((row) => !NOT_TENDER.includes(row.PayG) && row.minor > 0 && !same.includes(row))
      .sort((a, b) => b.minor - a.minor);
    let taken = 0;
    for (const row of [...same, ...other]) {
      if (want <= 0) break;
      const part = takeFrom(row, want);
      want -= part;
      taken += part;
    }
    if (taken > 0) {
      moved += taken;
      rows.push({ group: line.group, dsc: line.dsc, minor: taken });
    }
  }
  if (!moved) {
    return { body, minor: 0, rows: [] };
  }
  const kept = pays.filter((row) => row.PayG === 'open' || row.minor !== 0);
  const open = kept.find((row) => row.PayG === 'open');
  if (open) {
    open.minor += moved;
  } else {
    kept.push({ _: 'Pay', Dsc: 'Open balance', PayG: 'open', minor: moved });
  }
  const PayA = kept.map(({ minor, ...row }) => ({ ...row, Amt: money(minor, digits) }));
  return { body: { ...body, Tra: { ...body.Tra, ESR: { ...esr, PayA } } }, minor: moved, rows };
}

/*
 * The part of this settlement each recorded payment made. A payment says
 * how much was still owed before it (pending_before): against the open
 * balance of the registration that places it, so a payment made before the
 * receipt was registered (already part of it) pays nothing here.
 */
function recordedPayments(intents, openBefore, settledMinor, minor, settings, digits) {
  const fallback = settings.defaultPaymentGroup || DEFAULT_PAYMENT_GROUP;
  const lines = [];
  const from = settledMinor;
  const to = settledMinor + minor;
  for (const intent of Array.isArray(intents) ? intents : []) {
    const amount = toMinor(intent && intent.amount, digits);
    if (!(amount > 0) || intent.pending_before === undefined || intent.pending_before === null) {
      continue;
    }
    const start = openBefore - toMinor(intent.pending_before, digits);
    const overlap = Math.min(start + amount, to) - Math.max(start, from);
    if (overlap > 0) {
      const dsc = clean(intent.method, 60) || 'Payment';
      const group = settlementGroup(
        paymentGroupFor(dsc, settings.paymentGroups, fallback),
        fallback
      );
      lines.push({ group, dsc, minor: overlap });
    }
  }
  return lines;
}

/**
 * The later payment of an open balance (NFS=PAY, T 0.00): what was paid, and
 * the open item cleared with a negative PayG "open" line.
 *
 * @param {{ group, dsc, minor }[]} lines  from openBalanceSettlement
 */
function buildOpenBalancePayment(lines, settings = {}, { now = new Date(), actor } = {}) {
  const digits = digitsOf(settings);
  const paid = (lines || []).filter((line) => line && line.minor > 0);
  if (!paid.length) {
    throw Object.assign(new Error('efr_payment_without_amount'), {
      code: 'efr_payment_without_amount',
    });
  }
  const total = paid.reduce((sum, line) => sum + line.minor, 0);
  const esr = header(settings, actor, { now });
  esr.NFS = 'PAY';
  esr.T = money(0, digits);
  esr.PayA = [
    ...paid.map((line) => ({
      _: 'Pay',
      Dsc: clean(line.dsc, 60) || 'Payment',
      PayG: settlementGroup(line.group, settings.defaultPaymentGroup),
      Amt: money(line.minor, digits),
    })),
    { _: 'Pay', Dsc: 'Open balance', PayG: 'open', Amt: money(-total, digits) },
  ];
  return { Tra: { ESR: esr } };
}

/** A receipt without positions: the AT "Nullbeleg", a signed proof receipt. */
function buildNullReceipt(actor, settings = {}, { now = new Date() } = {}) {
  return { Tra: { ESR: header(settings, actor, { now }) } };
}

module.exports = {
  PAYMENT_GROUPS,
  DEFAULT_PAYMENT_GROUP,
  DEFAULT_NON_TAXABLE_GROUP,
  buildSaleTransaction,
  buildStartTransaction,
  buildVoidTransaction,
  buildReturnTransaction,
  buildCashTransaction,
  buildReportTransaction,
  buildOperatorEvent,
  buildReprintTransaction,
  buildNullReceipt,
  buildOpenBalancePayment,
  openBalanceSettlement,
  rebaseOnSettled,
  contentDigest,
  saleActor,
  efrDate,
  paymentGroupFor,
  taxGroupFor,
};
