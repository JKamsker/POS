'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSaleTransaction,
  buildVoidTransaction,
  paymentGroupFor,
  taxGroupFor,
  efrDate,
  rebaseOnSettled,
} = require('../src/services/efr-receipt');
const { deviceRef } = require('../src/services/efr-config');

const cents = (value) => Math.round(Number(value) * 100);
const sum = (rows, key = 'Amt') => rows.reduce((total, row) => total + cents(row[key]), 0);

function sale(overrides = {}) {
  return {
    _id: 'sale-1',
    sales_id: 'INV-12',
    sale_process: 'Add',
    payment_status: 'Paid',
    user_id: 'u1',
    user_name: 'Anna',
    table_number: '4',
    items: [
      // tax-inclusive, 2 x 11.90 at 19 %
      {
        name: 'Espresso',
        item_quantity: 2,
        item_price: 11.9,
        tax: 19,
        tax_type: 'inclusive',
        total: 23.8,
        item_sku: 'ESP',
        barcode_id: '4012345678901',
        category_id: 'c1',
        category_name: 'Drinks',
        item_unit: 'qty',
      },
      // tax-exclusive 10.00 net at 7 %, 10 % line discount -> 9.00 + 0.63
      {
        name: 'Cake',
        item_quantity: 1,
        item_price: 10,
        tax: 7,
        tax_type: 'exclusive',
        total: 9.63,
      },
      // returned and cancelled lines are not part of the receipt
      { name: 'Returned', item_quantity: 1, item_price: 5, tax: 19, total: 5, return: true },
    ],
    charges: [{ name: 'Service', amount: 2, tax_amount: 0.38 }],
    // lines 23.80 + 9.63 + charge 2.38 = 35.81, bill discount 1.00 -> 34.81,
    // cash rounding +0.04 -> payable 34.85, paid 40 cash
    sales_total: 34.85,
    sales_round_off: 0.04,
    multi_payment: { Cash: 40 },
    ...overrides,
  };
}

const settings = { tl: '001', tt: '2', taxGroups: { 19: 'A', 7: 'B' } };

test('a sale maps to positions, discounts, payments and taxes that all add up to T', () => {
  const now = new Date(2026, 11, 10, 20, 15, 30);
  const { body, digest } = buildSaleTransaction(sale(), settings, { now });
  const esr = body.Tra.ESR;
  assert.equal(esr.D, '2026-12-10T20:15:30');
  assert.equal(esr.TL, '001');
  assert.equal(esr.TT, '2');
  assert.equal(esr.TN, undefined, 'the EFR numbers receipts itself');
  assert.equal(esr.T, '34.81');
  assert.equal(esr.Opr, 'u1');
  assert.equal(esr.OprN, 'Anna');
  assert.equal(esr.TP, '4');

  const pos = esr.PosA.filter((row) => row._ === 'Pos');
  assert.deepEqual(
    pos.map((row) => [row.PN, row.Dsc, row.TaxG, row.Amt]),
    [
      ['1', 'Espresso', 'A', '23.80'],
      ['2', 'Cake', 'B', '10.70'],
      ['3', 'Service', 'A', '2.38'],
    ]
  );
  assert.equal(pos[0].Qty, '2');
  assert.equal(pos[0].Pri, '11.90');
  assert.equal(pos[0].SKU, 'ESP');
  assert.equal(pos[0].IN, '4012345678901');
  assert.equal(pos[0].Cat, 'c1');
  assert.equal(pos[0].QtyU, undefined);

  const mods = esr.PosA.filter((row) => row._ === 'Mod');
  assert.deepEqual(
    mods.map((row) => [row.PN, row.Amt]),
    [
      ['2', '-1.07'],
      ['*', '-1.00'],
    ]
  );
  assert.equal(sum(esr.PosA), cents(esr.T));

  assert.deepEqual(
    esr.PayA.map((row) => [row.PayG, row.Amt]),
    [
      ['cash', '40.00'],
      ['rounding', '-0.04'],
      ['change', '-5.15'],
    ]
  );
  assert.equal(sum(esr.PayA), cents(esr.T));

  assert.deepEqual(
    esr.TaxA.map((row) => [row.TaxG, row.Prc, row.Net, row.TAmt, row.Amt]),
    [
      ['A', '19', '21.39', '4.06', '25.45'],
      ['B', '7', '8.75', '0.61', '9.36'],
    ]
  );
  assert.equal(sum(esr.TaxA), cents(esr.T));
  for (const row of esr.TaxA) {
    assert.equal(cents(row.Net) + cents(row.TAmt), cents(row.Amt));
  }
  assert.match(digest, /^[a-f0-9]{64}$/);
});

test('the digest ignores the time, not the content or the tender', () => {
  const a = buildSaleTransaction(sale(), settings, { now: new Date(2026, 0, 1) }).digest;
  const b = buildSaleTransaction(sale({ multi_payment: { Card: 34.85 } }), settings, {
    now: new Date(2026, 5, 1),
  }).digest;
  const c = buildSaleTransaction(sale({ sales_total: 33.85 }), settings).digest;
  const sameTender = buildSaleTransaction(sale(), settings, { now: new Date(2026, 5, 1) }).digest;
  assert.equal(a, sameTender);
  assert.notEqual(a, b); // Cash -> Card at the same total is a payment correction
  assert.notEqual(a, c);
});

test('an additional charge uses the recorded or configured rate, not tax/net', () => {
  const rate10 = { ...settings, taxGroups: { 10: 'A' } };
  const viaConfig = buildSaleTransaction(
    sale({
      items: [],
      charges: [{ name: 'Pack', amount: 0.05, tax_amount: 0.01 }],
      sales_total: 0.06,
      sales_round_off: 0,
      multi_payment: { Cash: 0.06 },
    }),
    rate10
  ).body.Tra.ESR;
  assert.equal(viaConfig.PosA[0].TaxG, 'A');
  const recorded = buildSaleTransaction(
    sale({
      items: [],
      charges: [{ name: 'Pack', amount: 0.05, tax_amount: 0.01, tax_rate: 10 }],
      sales_total: 0.06,
      sales_round_off: 0,
      multi_payment: { Cash: 0.06 },
    }),
    { ...settings, taxGroups: {} }
  ).body.Tra.ESR;
  assert.equal(recorded.PosA[0].TaxG, '10');
  assert.equal(recorded.TaxA[0].Prc, '10');
});

test('single payment, partial payment and unpaid sales', () => {
  const single = buildSaleTransaction(
    sale({ multi_payment: {}, payment_mode: 'UPI', sales_round_off: 0, sales_total: 34.81 }),
    settings
  ).body.Tra.ESR;
  assert.deepEqual(
    single.PayA.map((row) => [row.Dsc, row.PayG, row.Amt]),
    [['UPI', 'mobile', '34.81']]
  );

  const partial = buildSaleTransaction(
    sale({
      multi_payment: [],
      payment_mode: 'Cash',
      payment_status: 'Partial',
      partial_check: true,
      partial_balance: 10,
      sales_round_off: 0,
      sales_total: 34.81,
    }),
    settings
  ).body.Tra.ESR;
  assert.deepEqual(
    partial.PayA.map((row) => [row.PayG, row.Amt]),
    [
      ['cash', '10.00'],
      ['open', '24.81'],
    ]
  );

  const unpaid = buildSaleTransaction(
    sale({
      multi_payment: {},
      payment_mode: '',
      payment_status: 'Unpaid',
      sales_round_off: 0,
      sales_total: 34.81,
    }),
    settings
  ).body.Tra.ESR;
  assert.deepEqual(
    unpaid.PayA.map((row) => [row.PayG, row.Amt]),
    [['open', '34.81']]
  );
});

test('settings decide tax groups, payment groups, test mode and company tax id', () => {
  assert.equal(taxGroupFor(19, { 19: 'A' }), 'A');
  assert.equal(taxGroupFor(5.5, {}), '5.5', 'without a mapping the rate itself is the group');
  assert.equal(paymentGroupFor('Cash', {}, 'creditcard'), 'cash');
  assert.equal(paymentGroupFor('GPay', {}, 'creditcard'), 'mobile');
  assert.equal(paymentGroupFor('Visa', {}, 'cash'), 'creditcard');
  assert.equal(paymentGroupFor('Credit note', {}, 'cash'), 'creditnote');
  assert.equal(paymentGroupFor('Hauskarte', { hauskarte: 'title' }, 'cash'), 'title');
  assert.equal(paymentGroupFor('Something', {}, 'debitcard'), 'debitcard');
  const esr = buildSaleTransaction(sale(), { ...settings, test: true, taxId: 'ATU123' }).body.Tra
    .ESR;
  assert.equal(esr.Test, '1');
  assert.equal(esr.TaxId, 'ATU123');
});

test('a sale without a single position cannot be fiscalized', () => {
  assert.throws(
    () => buildSaleTransaction(sale({ items: [], charges: [] }), settings),
    /no_positions/
  );
});

test('a void reverses every amount and references the original', () => {
  const original = buildSaleTransaction(sale(), settings, {
    now: new Date(2026, 11, 10, 8, 0, 0),
  }).body;
  const voided = buildVoidTransaction(
    original,
    { fn: '001/2/17', tn: '17', date: '2026-12-10T08:00:00', tl: '001', tt: '2' },
    { now: new Date(2026, 11, 10, 9, 0, 0), reason: 'Sale deleted' }
  ).Tra.ESR;
  assert.equal(voided.Void, '1');
  assert.equal(voided.D, '2026-12-10T09:00:00');
  assert.equal(voided.RD, '2026-12-10T08:00:00');
  assert.equal(voided.RTL, '001');
  assert.equal(voided.RTT, '2');
  assert.equal(voided.RTN, '17');
  assert.equal(voided.RFN, '001/2/17');
  assert.equal(voided.Rsn, 'Sale deleted');
  assert.equal(voided.T, '-34.81');
  const firstPos = voided.PosA[0];
  assert.equal(firstPos.Amt, '-23.80');
  assert.equal(firstPos.Qty, '-2');
  assert.equal(firstPos.Pri, '11.90', 'unit price keeps its sign');
  assert.equal(voided.PosA[2].Amt, '1.07', 'a discount becomes positive');
  assert.equal(sum(voided.PosA), -cents('34.81'));
  assert.equal(sum(voided.PayA), -cents('34.81'));
  assert.equal(sum(voided.TaxA), -cents('34.81'));
});

test('efrDate writes local time with seconds', () => {
  assert.equal(efrDate(new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02T03:04:05');
});

/* ---------------------------------------------------------------- countries */

const {
  buildReturnTransaction,
  buildCashTransaction,
  buildReportTransaction,
  buildOperatorEvent,
  buildReprintTransaction,
  buildStartTransaction,
  buildNullReceipt,
} = require('../src/services/efr-receipt');
const receipt = require('../src/services/efr-receipt');
const { COUNTRIES, countryProfile } = require('../src/services/efr-countries');

const countrySettings = (country, extra = {}) => ({
  ...settings,
  country,
  operatorTins: { anna: '01234567890' },
  operatorSsns: { u1: '85073003328' },
  ...extra,
});

test('all 17 efsta countries and the journal-only ZZ have a profile, anything else is generic', () => {
  assert.deepEqual(Object.keys(COUNTRIES).sort(), [
    'AT',
    'BE',
    'CZ',
    'DE',
    'DK',
    'ES',
    'FR',
    'HR',
    'HU',
    'IT',
    'LT',
    'NO',
    'PL',
    'PT',
    'SE',
    'SI',
    'SK',
    'ZZ',
  ]);
  assert.equal(countryProfile('xx').name, 'Generic');
  // ZZ: efsta's journal-only build signs nothing and asks nothing beyond the base.
  const { name: _zz, ...zz } = countryProfile('ZZ');
  const { name: _generic, ...generic } = countryProfile('');
  assert.deepEqual(zz, generic);
  assert.equal(countryProfile('de').startTransaction, true);
});

test('every country: the sale still adds up and keeps the core fields', () => {
  for (const country of Object.keys(COUNTRIES)) {
    const esr = buildSaleTransaction(sale(), countrySettings(country)).body.Tra.ESR;
    assert.equal(sum(esr.PosA), cents(esr.T), country);
    assert.equal(sum(esr.PayA), cents(esr.T), country);
    assert.equal(sum(esr.TaxA), cents(esr.T), country);
    assert.equal(esr.Opr, 'u1', country);
  }
});

test('DE: D0, TID, transaction point, SKU and category are always present', () => {
  const bare = sale({
    table_number: '',
    dine_type: 'Takeaway',
    created_date: new Date(2026, 11, 10, 9, 59, 0),
    items: [{ name: 'Tea', item_quantity: 1, item_price: 3, tax: 7, total: 3, item_id: 'i9' }],
    charges: [],
    sales_total: 3,
    sales_round_off: 0,
  });
  const esr = buildSaleTransaction(bare, countrySettings('DE'), { tid: '292' }).body.Tra.ESR;
  assert.equal(esr.D0, '2026-12-10T09:59:00');
  assert.equal(esr.TID, '292');
  assert.equal(esr.TP, 'Takeaway');
  assert.equal(esr.PosA[0].SKU, 'i9');
  assert.equal(esr.PosA[0].Cat, '0');
  assert.equal(esr.PosA[0].CatN, 'General');
  const start = buildStartTransaction(bare, countrySettings('DE')).TraS.ESR;
  assert.equal(start.D, '2026-12-10T09:59:00');
  assert.equal(start.TL, '001');
});

test('BE: operator TIN and SSN, IN, units from the allowed list, discount codes, ticket medium', () => {
  const esr = buildSaleTransaction(
    sale({
      user_name: 'Anna',
      items: [
        {
          name: 'Rice',
          item_quantity: 2,
          item_price: 5,
          tax: 6,
          total: 10,
          item_unit: 'Kgs',
          item_id: 'r1',
        },
      ],
      charges: [],
      sales_total: 9,
      sales_round_off: 0,
      multi_payment: { Cash: 9 },
    }),
    countrySettings('BE', { taxGroups: { 6: 'C' } })
  ).body.Tra.ESR;
  assert.equal(esr.OprTIN, '01234567890');
  assert.equal(esr.OprSSN, '85073003328');
  assert.equal(esr.DO, 'PAPER');
  assert.equal(esr.PosA[0].QtyU, 'kg');
  assert.equal(esr.PosA[0].IN, 'r1');
  assert.equal(esr.PosA[0].Cat, '0');
  const bill = esr.PosA.find((row) => row._ === 'Mod' && row.PN === '*');
  assert.equal(bill.Cat, 'BILL');
});

test('FR: document type, operation type and reasons; SE: registration time per line', () => {
  const fr = buildSaleTransaction(sale(), countrySettings('FR')).body;
  assert.equal(fr.Tra.ESR.DT, 'ticket');
  assert.equal(fr.Tra.ESR.FR_OperationType, 'Vente');
  const voided = buildVoidTransaction(fr, { fn: '1', tn: '1' }, { country: 'FR', reason: 'x' }).Tra
    .ESR;
  assert.equal(voided.FR_OperationType, 'Remboursement');
  assert.equal(voided.Rsn, 'Annulation');
  const se = buildSaleTransaction(
    sale({ created_date: new Date(2026, 11, 10, 9, 0, 0) }),
    countrySettings('SE')
  ).body.Tra.ESR;
  assert.ok(
    se.PosA.filter((row) => row._ === 'Pos').every((row) => row.TS === '2026-12-10T09:00:00')
  );
  assert.ok(se.PosA.filter((row) => row._ === 'Pos').every((row) => row.Cat && row.CatN));
});

test('HU/IT/SK: returns carry the reason code and position references', () => {
  const entry = {
    returnValue: [
      { item_name: 'Espresso', item_quantity: 1, item_price: 11.9, tax: 19, total_amount: 11.9 },
    ],
    itemsTotalAmount: 11.9,
    roundOff: 0,
  };
  const reference = { fn: '0269 0013', tn: '17', date: '2026-12-10T08:00:00', tl: '001', tt: '2' };
  const hu = buildReturnTransaction(sale(), entry, reference, countrySettings('HU')).Tra.ESR;
  assert.equal(hu.Rsn, 'V3');
  assert.equal(hu.RFN, '0269 0013');
  assert.equal(hu.RD, '2026-12-10T08:00:00');
  assert.equal(hu.T, '-11.90');
  assert.equal(sum(hu.PosA), -1190);
  assert.equal(sum(hu.PayA), -1190);
  assert.equal(sum(hu.TaxA), -1190);
  assert.equal(hu.PosA[0].RFN, undefined);
  const it = buildReturnTransaction(sale(), entry, reference, countrySettings('IT')).Tra.ESR;
  assert.equal(it.PosA[0].RFN, '0269 0013');
  assert.equal(it.PosA[0].Qty, '-1');
  const huVoid = buildVoidTransaction(
    buildSaleTransaction(sale(), countrySettings('HU')).body,
    reference,
    {
      country: 'HU',
      reason: 'Sale deleted',
    }
  ).Tra.ESR;
  assert.equal(huVoid.Rsn, 'S0');
});

test('a return with cash rounding and a bill discount still adds up', () => {
  const entry = {
    returnValue: [
      { item_name: 'A', item_quantity: 1, item_price: 10, tax: 20, total_amount: 10 },
      { item_name: 'B', item_quantity: 2, item_price: 5, tax: 10, total_amount: 10 },
    ],
    itemsTotalAmount: 18.95,
    roundOff: -0.05,
  };
  const esr = buildReturnTransaction(sale(), entry, { fn: '9' }, { taxGroups: {} }).Tra.ESR;
  assert.equal(esr.T, '-19.00');
  assert.equal(sum(esr.PosA), -1900);
  assert.equal(sum(esr.TaxA), -1900);
  assert.equal(sum(esr.PayA), -1900);
});

test('cash movements, reports, login, zero receipt and reprint bodies', () => {
  const actor = { id: 'u1', name: 'Anna' };
  const opening = buildCashTransaction(
    { kind: 'opening', amount: 150, actor },
    countrySettings('HU')
  ).Tra.ESR;
  assert.equal(opening.NFS, 'INI');
  assert.equal(opening.T, '150.00');
  assert.equal(opening.PosA[0].TaxG, 'E');
  const payOut = buildCashTransaction(
    { kind: 'pay', amount: -20, reason: '41', actor },
    countrySettings('HU', { nonTaxableGroup: 'X' })
  ).Tra.ESR;
  assert.equal(payOut.NFS, 'PAY');
  assert.equal(payOut.T, '-20.00');
  assert.equal(payOut.Rsn, '41');
  assert.equal(payOut.PosA[0].TaxG, 'X');
  assert.equal(payOut.PayA[0].Amt, '-20.00');
  assert.equal(buildReportTransaction('Z', actor, settings).Tra.ESR.NFS, 'Z');
  assert.equal(buildReportTransaction('X', actor, settings).Tra.ESR.NFS, 'X');
  assert.equal(buildOperatorEvent('login', actor, settings).Tra.ESR.NFS, 'LOGIN');
  assert.equal(buildOperatorEvent('logout', actor, settings).Tra.ESR.NFS, 'LOGOUT');
  assert.equal(buildNullReceipt(actor, settings).Tra.ESR.PosA, undefined);
  const original = buildSaleTransaction(sale(), countrySettings('SE')).body;
  const dup = buildReprintTransaction(original, {
    fn: 'X:SI:001/1/1-42',
    code: 'SIG',
    date: '2026-12-10T08:00:00',
  }).Tra.ESR;
  assert.equal(dup.NFS, 'DUP');
  assert.equal(dup.RFN, 'X:SI:001/1/1-42');
  assert.equal(dup.RFiscal, 'SIG');
  assert.equal(dup.T, original.Tra.ESR.T);
});

test('a refund mirrors the sale tax lines to the cent', () => {
  const item = {
    name: 'Thing',
    item_quantity: 1,
    item_price: 9.99,
    tax: 20,
    tax_type: 'inclusive',
    total: 9.99,
  };
  const settings20 = { ...settings, taxGroups: { 20: 'A' } };
  const sold = buildSaleTransaction(
    sale({
      items: [item],
      charges: [],
      multi_payment: {},
      payment_mode: 'Cash',
      sales_total: 9.99,
      sales_round_off: 0,
    }),
    settings20
  ).body.Tra.ESR;
  const returned = buildReturnTransaction(
    sale({ items: [item] }),
    { returnValue: [{ ...item, total_amount: 9.99 }], itemsTotalAmount: 9.99, roundOff: 0 },
    { fn: '1' },
    settings20
  ).Tra.ESR;
  assert.equal(sold.TaxA[0].Net, '8.33');
  assert.equal(returned.TaxA[0].Net, '-8.33');
  assert.equal(returned.TaxA[0].TAmt, '-1.66');
});

test('a paid sale without a payment method is not an open balance', () => {
  const esr = buildSaleTransaction(
    sale({ multi_payment: {}, payment_mode: '', sales_round_off: 0, sales_total: 34.81 }),
    { ...settings, defaultPaymentGroup: 'creditcard' }
  ).body.Tra.ESR;
  assert.deepEqual(
    esr.PayA.map((row) => [row.PayG, row.Amt]),
    [['creditcard', '34.81']]
  );
});

test('void and reprint carry the acting operator when one is given', () => {
  const be = countrySettings('BE', { operatorTins: { bob: '99' }, operatorSsns: { u2: '11' } });
  const original = buildSaleTransaction(sale(), countrySettings('BE')).body;
  const actor = { id: 'u2', name: 'Bob' };
  const voided = buildVoidTransaction(original, { fn: '1' }, { actor, settings: be }).Tra.ESR;
  assert.equal(voided.Opr, 'u2');
  assert.equal(voided.OprN, 'Bob');
  assert.equal(voided.OprTIN, '99');
  assert.equal(voided.OprSSN, '11');
  const dup = buildReprintTransaction(original, { fn: '1' }, { actor, settings: be }).Tra.ESR;
  assert.equal(dup.OprTIN, '99');
  assert.equal(dup.OprSSN, '11');
  assert.equal(dup.Opr, 'u2');
  const plain = buildVoidTransaction(original, { fn: '1' }, {}).Tra.ESR;
  assert.equal(plain.Opr, original.Tra.ESR.Opr);
  assert.equal(plain.OprTIN, original.Tra.ESR.OprTIN);
});

test('dates honour the settings time zone and survive an invalid one', () => {
  const instant = new Date('2026-12-10T23:30:00Z');
  assert.equal(efrDate(instant, 'Europe/Vienna'), '2026-12-11T00:30:00');
  assert.equal(efrDate(instant, 'Asia/Kolkata'), '2026-12-11T05:00:00');
  assert.equal(efrDate(instant, 'Not/AZone'), efrDate(instant));
  const esr = buildSaleTransaction(sale(), countrySettings('DE', { timeZone: 'Europe/Vienna' }), {
    now: instant,
  }).body.Tra.ESR;
  assert.equal(esr.D, '2026-12-11T00:30:00');
});

test('FR sends DO, a DE void carries D0, CZ has no asciiTerminal flag', () => {
  assert.equal(buildSaleTransaction(sale(), countrySettings('FR')).body.Tra.ESR.DO, 'PAPER');
  const de = buildSaleTransaction(sale(), countrySettings('DE'), { tid: '1' }).body;
  const voided = buildVoidTransaction(
    de,
    { fn: '1' },
    { country: 'DE', now: new Date(2026, 11, 11, 8, 0, 0) }
  ).Tra.ESR;
  assert.equal(voided.D0, '2026-12-11T08:00:00');
  assert.equal(countryProfile('CZ').asciiTerminal, undefined);
});

test('an operator id entry wins over a name entry; a name entry is used only without one', () => {
  const settings = {
    country: 'HR',
    tl: '1',
    tt: '1',
    operatorTins: { Anna: '111', u1: '222' },
  };
  const byId = receipt.buildNullReceipt({ id: 'u1', name: 'Anna' }, settings).Tra.ESR;
  assert.equal(byId.OprTIN, '222');
  const byName = receipt.buildNullReceipt({ id: 'u9', name: 'Anna' }, settings).Tra.ESR;
  assert.equal(byName.OprTIN, '111');
});

test('a sale names one operator: id and name of the same person', () => {
  // Bob corrected Anna's paid bill: the seller stays in user_*, the corrector in updated_by*.
  const sale = {
    user_id: 'anna-id',
    user_name: 'Anna',
    updated_by_id: 'bob-id',
    updated_by: 'Bob',
  };
  assert.deepEqual(receipt.saleActor(sale), { id: 'bob-id', name: 'Bob' });
  assert.deepEqual(receipt.saleActor({ user_id: 'anna-id', user_name: 'Anna' }), {
    id: 'anna-id',
    name: 'Anna',
  });
  // An id without a name of its own never borrows the seller's name.
  assert.deepEqual(receipt.saleActor({ updated_by_id: 'bob-id', user_name: 'Anna' }), {
    id: 'bob-id',
    name: '',
  });
});

test('a correction is issued by the acting operator', () => {
  const sale = {
    _id: 's1',
    user_id: 'anna-id',
    user_name: 'Anna',
    payment_status: 'Paid',
    payment_mode: 'Cash',
    items: [{ name: 'Tea', item_quantity: 1, item_price: 3.5, tax: 10, total: 3.5 }],
    sales_total: 3.5,
  };
  const { body } = receipt.buildSaleTransaction(
    sale,
    { tl: '1', tt: '1' },
    { actor: { id: 'bob-id', name: 'Bob' } }
  );
  assert.equal(body.Tra.ESR.Opr, 'bob-id');
  assert.equal(body.Tra.ESR.OprN, 'Bob');
});

/* ------------------------------------------------- country-specific extras */

const { buildOpenBalancePayment, openBalanceSettlement } = require('../src/services/efr-receipt');
const { buildConfig } = require('../src/services/efr-config');

test('DE: the handheld that took the order is Pos.Dev, once the EFR knows the devices', () => {
  const handheld = sale({ client: { device_id: 'HH-7', device_model: 'Pixel' } });
  const without = buildSaleTransaction(handheld, countrySettings('DE')).body.Tra.ESR;
  assert.equal(without.PosA[0].Dev, undefined);
  const settings = { ...countrySettings('DE'), inputDevices: true };
  const esr = buildSaleTransaction(handheld, settings).body.Tra.ESR;
  assert.equal(esr.PosA.find((row) => row._ === 'Pos').Dev, 'HH-7');
  // Elsewhere there is no such field; a counter sale has no device.
  assert.equal(
    buildSaleTransaction(handheld, { ...countrySettings('AT'), inputDevices: true }).body.Tra.ESR
      .PosA[0].Dev,
    undefined
  );
  assert.equal(buildSaleTransaction(sale(), settings).body.Tra.ESR.PosA[0].Dev, undefined);
});

test('training operators: their receipts carry Test, others do not', () => {
  const settings = { ...countrySettings('AT'), trainingOperators: ['anna'] };
  assert.equal(buildSaleTransaction(sale(), settings).body.Tra.ESR.Test, '1');
  const other = sale({ user_id: 'u2', user_name: 'Ben' });
  assert.equal(buildSaleTransaction(other, settings).body.Tra.ESR.Test, undefined);
  const byId = { ...countrySettings('AT'), trainingOperators: ['U2'] };
  assert.equal(buildSaleTransaction(other, byId).body.Tra.ESR.Test, '1');
});

test('an open balance paid later: what was paid, and the open item cleared', () => {
  const settings = countrySettings('AT');
  const unpaid = buildSaleTransaction(
    sale({ payment_status: 'Unpaid', multi_payment: null }),
    settings
  ).body;
  const open = unpaid.Tra.ESR.PayA.find((row) => row.PayG === 'open');
  assert.ok(open, 'registered with an open balance');
  const partial = buildSaleTransaction(
    sale({
      payment_status: 'Partial',
      partial_balance: 10,
      payment_mode: 'Cash',
      multi_payment: null,
    }),
    settings
  ).body;
  const first = openBalanceSettlement(unpaid, partial, {}, settings);
  assert.equal(first.minor, 1000);
  assert.deepEqual(first.lines, [{ group: 'cash', dsc: 'Cash', minor: 1000 }]);
  const pay = buildOpenBalancePayment(first.lines, settings).Tra.ESR;
  assert.equal(pay.NFS, 'PAY');
  assert.equal(pay.T, '0.00');
  assert.deepEqual(
    pay.PayA.map((row) => [row.PayG, row.Amt]),
    [
      ['cash', '10.00'],
      ['open', '-10.00'],
    ]
  );
  assert.equal(sum(pay.PayA), 0);

  // The rest by card later: only the new part, with the method the payment named.
  const paid = buildSaleTransaction(
    sale({ payment_mode: 'Cash', multi_payment: null }),
    settings
  ).body;
  const second = openBalanceSettlement(unpaid, paid, first, settings, { method: 'Visa' });
  assert.equal(second.minor, cents(open.Amt) - 1000);
  assert.deepEqual(second.lines, [{ group: 'creditcard', dsc: 'Visa', minor: second.minor }]);
  // Nothing new paid: nothing to register.
  const third = openBalanceSettlement(unpaid, paid, { minor: cents(open.Amt) }, settings);
  assert.equal(third.minor, 0);
  assert.throws(() => buildOpenBalancePayment([], settings), /efr_payment_without_amount/);
});

test('Cfg: company, location and terminal; DE adds TIN and the handhelds, SE the Org', () => {
  const branch = {
    branch_name: 'Shop 1',
    store_address: 'Main St 1',
    pincode: '1010',
    city: 'Wien',
    branch_gstin_number: 'ATU1234',
  };
  const hardware = { HW: 'Linux', HWModel: 'linux x64' };
  const at = buildConfig(
    { country: 'AT', tl: '001', tt: '2', company_number: 'ignored' },
    branch,
    [],
    { version: '1.9.2', hardware }
  ).Cfg;
  assert.deepEqual(at.Cmp, {
    Nam: 'Shop 1',
    Adr: 'Main St 1',
    Zip: '1010',
    City: 'Wien',
    Ctry: 'AT',
    TaxId: 'ATU1234',
  });
  assert.equal(at.Loc.TL, '001');
  assert.deepEqual(at.Trm, {
    TT: '2',
    SW: 'Posnic',
    SWVersion: '1.9.2',
    HW: 'Linux',
    HWModel: 'linux x64',
  });
  assert.equal(at.Dev, undefined);

  const de = buildConfig(
    { country: 'DE', company_number: '12/345/67890' },
    branch,
    [
      {
        device_id: 'HH-7',
        model: 'Pixel 8',
        platform: 'android',
        app: 'captain',
        app_version: '2.1',
      },
      { device_id: 'HH-8', revoked: true },
    ],
    { version: '1.9.2', hardware }
  ).Cfg;
  assert.equal(de.Cmp.TIN, '12/345/67890');
  assert.deepEqual(de.Dev, [
    {
      Id: 'HH-7',
      HW: 'android',
      HWModel: 'Pixel 8',
      SW: 'captain',
      SWVersion: '2.1',
      Serial: 'HH-7',
    },
  ]);
  const se = buildConfig({ country: 'SE', company_number: '373737-3737' }, branch, [], {
    hardware,
  }).Cfg;
  assert.equal(se.Cmp.Org, '373737-3737');
  // ZZ is not a country code for the header.
  assert.equal(buildConfig({ country: 'ZZ' }, branch, [], { hardware }).Cfg.Cmp.Ctry, undefined);
});

test('a settlement never uses a bookkeeping group as its tender', () => {
  const settings = { ...countrySettings('AT'), paymentGroups: { Cash: 'open' } };
  const unpaid = buildSaleTransaction(
    sale({ payment_status: 'Unpaid', multi_payment: null }),
    settings
  ).body;
  const partial = buildSaleTransaction(
    sale({
      payment_status: 'Partial',
      partial_balance: 10,
      payment_mode: 'Card',
      multi_payment: null,
    }),
    settings
  ).body;
  const delta = openBalanceSettlement(unpaid, partial, {}, settings, { method: 'Cash' });
  assert.equal(delta.lines[0].group, 'creditcard');
  const pay = buildOpenBalancePayment([{ group: 'open', dsc: 'Cash', minor: 1000 }], settings).Tra
    .ESR;
  assert.deepEqual(
    pay.PayA.map((row) => [row.PayG, row.Amt]),
    [
      ['creditcard', '10.00'],
      ['open', '-10.00'],
    ]
  );
});

test('recorded payments each pay their own part of the balance', () => {
  const settings = countrySettings('AT');
  const unpaid = buildSaleTransaction(
    sale({ payment_status: 'Unpaid', multi_payment: null }),
    settings
  ).body;
  const open = cents(unpaid.Tra.ESR.PayA.find((row) => row.PayG === 'open').Amt);
  const paid = buildSaleTransaction(
    sale({ payment_mode: 'Cash', multi_payment: null }),
    settings
  ).body;
  const intents = [
    // Before the receipt was registered: already part of it, pays nothing here.
    { amount: 1, method: 'Cash', pending_before: open / 100 + 1 },
    { amount: 4, method: 'Bank transfer', pending_before: open / 100 },
    { amount: (open - 400) / 100, method: 'Cash', pending_before: (open - 400) / 100 },
  ];
  const delta = openBalanceSettlement(unpaid, paid, {}, settings, { method: 'Cash', intents });
  assert.deepEqual(
    delta.lines.map((line) => [line.group, line.dsc, line.minor]),
    [
      ['creditcard', 'Bank transfer', 400],
      ['cash', 'Cash', open - 400],
    ]
  );
});

test('a corrected receipt keeps what PAY rows registered open', () => {
  const body = {
    Tra: {
      ESR: {
        PayA: [
          { _: 'Pay', Dsc: 'Cash', PayG: 'cash', Amt: '4.00' },
          { _: 'Pay', Dsc: 'Open balance', PayG: 'open', Amt: '11.00' },
        ],
      },
    },
  };
  const rebased = rebaseOnSettled(body, [{ group: 'cash', dsc: 'Cash', minor: 400 }], {
    currencyDigits: 2,
  });
  assert.equal(rebased.minor, 400);
  assert.deepEqual(
    rebased.body.Tra.ESR.PayA.map((row) => [row.PayG, row.Amt]),
    [['open', '15.00']]
  );
  assert.equal(body.Tra.ESR.PayA.length, 2, 'the original body is not changed');
});

test('handheld ids longer than the EFR field stay distinct', () => {
  const base = 'H'.repeat(40);
  const a = deviceRef(base + 'A');
  const b = deviceRef(base + 'B');
  assert.notEqual(a, b);
  assert.equal(a.length, 40);
  assert.equal(deviceRef('HH-1'), 'HH-1');
});
