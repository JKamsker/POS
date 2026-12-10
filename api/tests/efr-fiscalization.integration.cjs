'use strict';
/*
 * The EFR flow end to end against a real MongoDB and a mock EFR speaking
 * HTTP on a local port: register, offline + restart, refused data, correction
 * (void + new registration), delete (void), the sweep for sales saved by
 * other paths, and that nothing happens while the shop has not opted in.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');
const efr = require('../src/services/efr-fiscalization');

let mongo;
let client;
let db;
let server;
let url;
const efrState = { mode: 'ok', calls: [], tn: 0 };

before(async () => {
  mongo = await MongoMemoryServer.create();
  client = await MongoClient.connect(mongo.getUri());
  db = client.db('efr');
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      efrState.calls.push({ path: req.url, body });
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/state') {
        return send(200, { State: 'ok' });
      }
      if (efrState.mode === 'down') {
        return res.destroy();
      }
      if (efrState.mode === 'no') {
        return send(406, {
          TraC: {
            Result: { RC: 'NO', ErrorCode: '#OFFLINE', UserMessage: 'fiscal system offline' },
          },
        });
      }
      if (efrState.mode === 'bad') {
        return send(400, {
          TraC: { Result: { RC: 'BAD', UserMessage: 'invalid transaction data' } },
        });
      }
      if (body && body.TraS) {
        efrState.tid = (efrState.tid || 100) + 1;
        return send(200, {
          TraSC: {
            Result: { RC: 'OK' },
            Fis: { TID: String(efrState.tid), StartD: body.TraS.ESR.D },
          },
        });
      }
      efrState.tn += 1;
      const tn = String(efrState.tn);
      return send(200, {
        TraC: {
          SQ: tn,
          Result: req.url === '/restart' ? { RC: 'OK', ErrorCode: '#DUPLICATE' } : { RC: 'OK' },
          ESR: { D: body.Tra.ESR.D, FN: `001/1/${tn}`, TN: tn },
          Fis: { Code: `QR-${tn}`, Tag: [{ Label: 'Sign:', Value: `sig-${tn}`, Name: 'Sign' }] },
        },
      });
    });
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await client?.close();
  await mongo?.stop();
});

beforeEach(() => {
  efrState.mode = 'ok';
  efrState.calls = [];
});

function newScope() {
  return { licenseId: new ObjectId().toHexString(), branchId: new ObjectId().toHexString() };
}

async function insertSale(context, overrides = {}) {
  const doc = {
    _id: new ObjectId(),
    branch_id: new ObjectId(context.branchId),
    license: new ObjectId(context.licenseId),
    sales_id: 'INV-1',
    sale_process: 'Add',
    payment_status: 'Paid',
    payment_mode: 'Cash',
    user_name: 'Anna',
    items: [
      {
        name: 'Tea',
        item_quantity: 1,
        item_price: 3.5,
        tax: 10,
        tax_type: 'inclusive',
        total: 3.5,
      },
    ],
    sales_total: 3.5,
    sales_round_off: 0,
    created_date: new Date(),
    updated_date: new Date(),
    ...overrides,
  };
  await db.collection('sales').insertOne(doc);
  return doc;
}

async function enable(context, extra = {}) {
  const scope = efr.scopeOf(context);
  await efr.writeSettings(db, scope, {
    enabled: true,
    url,
    tl: '001',
    tt: '1',
    tax_groups: '10=A',
    ...extra,
  });
  return scope;
}

test('nothing happens until the shop switches the EFR on', async () => {
  const context = newScope();
  const sale = await insertSale(context);
  assert.equal(await efr.afterSaleSaved(String(sale._id), context, { db }), null);
  assert.equal(efrState.calls.length, 0);
  assert.equal(await db.collection('efr_journal').countDocuments(), 0);
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr, undefined);
});

test('a finished sale is registered and its fiscal data stored on the sale', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context);
  const snapshot = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(snapshot.status, 'registered');
  assert.match(snapshot.fn, /^001\/1\/\d+$/);
  assert.match(snapshot.code, /^QR-/);
  assert.equal(snapshot.tags[0].name, 'Sign');
  assert.equal(efrState.calls.filter((call) => call.path === '/register').length, 1);
  const sent = efrState.calls[0].body.Tra.ESR;
  assert.equal(sent.TL, '001');
  assert.equal(sent.PosA[0].TaxG, 'A');
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.status, 'registered');
  assert.equal(stored.efr.fn, snapshot.fn);

  // Saving the same content again registers nothing new.
  efrState.calls = [];
  const again = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(again.status, 'registered');
  assert.equal(efrState.calls.length, 0);
});

test('held bills and unpaid table orders wait until they are settled', async () => {
  const context = newScope();
  await enable(context);
  const held = await insertSale(context, { sale_process: 'Hold' });
  const table = await insertSale(context, { sale_process: 'KOT', payment_status: 'Unpaid' });
  assert.equal(await efr.afterSaleSaved(String(held._id), context, { db }), null);
  assert.equal(await efr.afterSaleSaved(String(table._id), context, { db }), null);
  assert.equal(efrState.calls.length, 0);
});

test('an EFR that is down leaves the sale pending; the retry uses /restart', async () => {
  const context = newScope();
  const scope = await enable(context);
  efrState.mode = 'down';
  const first = await insertSale(context);
  const pending = await efr.afterSaleSaved(String(first._id), context, { db });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.error_code, '#UNREACHABLE');

  // A second sale queues behind the first and is not sent ahead of it.
  efrState.mode = 'no';
  efrState.calls = [];
  const second = await insertSale(context, { sales_id: 'INV-2' });
  const stillPending = await efr.afterSaleSaved(String(second._id), context, { db });
  assert.equal(stillPending.status, 'pending');
  assert.equal(efrState.calls.length, 1, 'stops at the first receipt the EFR cannot take');
  assert.equal(efrState.calls[0].path, '/restart');
  assert.equal(efrState.calls[0].body.Tra.ESR.PosA[0].Dsc, 'Tea');

  efrState.mode = 'ok';
  efrState.calls = [];
  const touched = await efr.retry(db, scope);
  assert.equal(touched.length, 2);
  assert.deepEqual(
    efrState.calls.map((call) => call.path),
    ['/restart', '/register']
  );
  const [a, b] = await Promise.all([
    db.collection('sales').findOne({ _id: first._id }),
    db.collection('sales').findOne({ _id: second._id }),
  ]);
  assert.equal(a.efr.status, 'registered');
  assert.equal(a.efr.duplicate, true);
  assert.equal(b.efr.status, 'registered');
  assert.equal((await efr.status(db, scope)).pending, 0);
});

test('data the EFR refuses is marked rejected and does not block later receipts', async () => {
  const context = newScope();
  await enable(context);
  efrState.mode = 'bad';
  const refused = await insertSale(context);
  const snapshot = await efr.afterSaleSaved(String(refused._id), context, { db });
  assert.equal(snapshot.status, 'rejected');
  assert.equal(snapshot.message, 'invalid transaction data');

  efrState.mode = 'ok';
  const next = await insertSale(context, { sales_id: 'INV-2' });
  assert.equal((await efr.afterSaleSaved(String(next._id), context, { db })).status, 'registered');
});

test('a corrected sale is voided and registered again; a deleted one is voided', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context);
  const first = await efr.afterSaleSaved(String(sale._id), context, { db });

  await db.collection('sales').updateOne(
    { _id: sale._id },
    {
      $set: {
        items: [
          {
            name: 'Tea',
            item_quantity: 2,
            item_price: 3.5,
            tax: 10,
            tax_type: 'inclusive',
            total: 7,
          },
        ],
        sales_total: 7,
      },
    }
  );
  efrState.calls = [];
  const corrected = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(corrected.status, 'registered');
  assert.deepEqual(
    efrState.calls.map((call) => call.path),
    ['/register', '/register']
  );
  const voidBody = efrState.calls[0].body.Tra.ESR;
  assert.equal(voidBody.Void, '1');
  assert.equal(voidBody.RTN, first.tn);
  assert.equal(voidBody.RFN, first.fn);
  assert.equal(voidBody.T, '-3.50');
  assert.equal(efrState.calls[1].body.Tra.ESR.T, '7.00');

  efrState.calls = [];
  await efr.afterSalesDeleted([{ _id: sale._id }], context, { db });
  assert.equal(efrState.calls.length, 1);
  assert.equal(efrState.calls[0].body.Tra.ESR.Void, '1');
  assert.equal(efrState.calls[0].body.Tra.ESR.RTN, corrected.tn);

  // Deleting again finds nothing left to void.
  efrState.calls = [];
  await efr.afterSalesDeleted([{ _id: sale._id }], context, { db });
  assert.equal(efrState.calls.length, 0);
});

test('a void waits for its registration, and is dropped if that was refused', async () => {
  const context = newScope();
  const scope = await enable(context);
  efrState.mode = 'down';
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  await efr.afterSalesDeleted([{ _id: sale._id }], context, { db });

  efrState.mode = 'bad';
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.deepEqual(
    efrState.calls.map((call) => call.path),
    ['/restart']
  );
  const rows = await db
    .collection('efr_journal')
    .find({ sale_id: String(sale._id) })
    .toArray();
  assert.deepEqual(rows.map((row) => [row.kind, row.state]).sort(), [
    ['sale', 'rejected'],
    ['void', 'cancelled'],
  ]);
});

test('the sweep registers finished sales saved by paths that did not call the EFR', async () => {
  const context = newScope();
  const scope = await enable(context);
  const before = await insertSale(context, {
    updated_date: new Date(0),
    created_date: new Date(0),
  });
  const missed = await insertSale(context, { sales_id: 'INV-7' });
  const held = await insertSale(context, { sales_id: 'INV-8', sale_process: 'Hold' });
  await efr.retry(db, scope);
  const [old, swept, hold] = await Promise.all(
    [before, missed, held].map((doc) => db.collection('sales').findOne({ _id: doc._id }))
  );
  assert.equal(old.efr, undefined, 'sales from before the switch are not touched');
  assert.equal(swept.efr.status, 'registered');
  assert.equal(hold.efr, undefined);
});

test('settings are validated and the status reports the EFR', async () => {
  const context = newScope();
  const scope = efr.scopeOf(context);
  assert.equal((await efr.readSettings(db, scope)).enabled, false);
  await assert.rejects(efr.writeSettings(db, scope, { url: 'ftp://x' }), /efr_url_invalid/);
  await assert.rejects(efr.writeSettings(db, scope, { tt: '' }), /Terminal number/);
  const saved = await efr.writeSettings(db, scope, {
    enabled: 'true',
    url,
    tl: '7',
    tt: '3',
    tax_groups: '20=A; 10%=B',
    payment_groups: 'Hauskarte=title, Foo=notagroup',
  });
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.tax_groups, { 20: 'A', 10: 'B' });
  assert.deepEqual(saved.payment_groups, { Hauskarte: 'title' });
  assert.ok(saved.enabled_at instanceof Date);
  const status = await efr.status(db, scope);
  assert.equal(status.enabled, true);
  assert.equal(status.efr.reachable, true);
  assert.equal(status.pending, 0);
});

/* ------------------------------------------------------------- countries */

const registers = () =>
  efrState.calls.filter((call) => call.path === '/register' || call.path === '/restart');

test('DE: a table order starts its TSE transaction when ordered and closes it with the same TID', async () => {
  const context = newScope();
  await enable(context, { country: 'DE' });
  const order = await insertSale(context, {
    sale_process: 'KOT',
    payment_status: 'Unpaid',
    table_number: '7',
    created_date: new Date(2026, 11, 10, 12, 0, 0),
  });
  assert.equal(await efr.afterSaleSaved(String(order._id), context, { db }), null);
  const start = registers()[0].body;
  assert.ok(start.TraS, 'TraS is sent while the table is still eating');
  assert.equal(start.TraS.ESR.D, '2026-12-10T12:00:00');

  efrState.calls = [];
  await db.collection('sales').updateOne({ _id: order._id }, { $set: { payment_status: 'Paid' } });
  const closed = await efr.afterSaleSaved(String(order._id), context, { db });
  assert.equal(closed.status, 'registered');
  assert.equal(registers().length, 1, 'no second TraS for the same order');
  const tra = registers()[0].body.Tra.ESR;
  assert.equal(tra.TID, String(efrState.tid));
  assert.equal(tra.D0, '2026-12-10T12:00:00');
  assert.equal(tra.TP, '7');
  assert.equal(closed.tid, String(efrState.tid));

  // Deleting it is a void, and in Germany a void is a TSE transaction of its own.
  efrState.calls = [];
  await efr.afterSalesDeleted([{ _id: order._id }], context, { db });
  assert.ok(registers()[0].body.TraS);
  assert.equal(registers()[1].body.Tra.ESR.Void, '1');
  assert.equal(registers()[1].body.Tra.ESR.TID, String(efrState.tid));
});

test('a return is registered once, referencing the sale, and noted on it', async () => {
  const context = newScope();
  await enable(context, { country: 'HU' });
  const sale = await insertSale(context);
  const registered = await efr.afterSaleSaved(String(sale._id), context, { db });
  const entry = {
    returnObjId: new ObjectId(),
    returnId: 'RFS1',
    returnValue: [
      { item_name: 'Tea', item_quantity: 1, item_price: 3.5, tax: 10, total_amount: 3.5 },
    ],
    itemsTotalAmount: 3.5,
    roundOff: 0,
  };
  await db
    .collection('sales')
    .updateOne({ _id: sale._id }, { $push: { items_return: { returnArray: entry } } });

  efrState.calls = [];
  const returned = await efr.afterSaleReturned(String(sale._id), context, { db });
  assert.equal(returned.status, 'registered');
  const body = registers()[0].body.Tra.ESR;
  assert.equal(body.RFN, registered.fn);
  assert.equal(body.Rsn, 'V3');
  assert.equal(body.T, '-3.50');
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr_returns[String(entry.returnObjId)].status, 'registered');

  efrState.calls = [];
  await efr.afterSaleReturned(String(sale._id), context, { db });
  assert.equal(registers().length, 0, 'the same return is not sent twice');
});

test('HU: opening balance, pay-in, pay-out and Z report from the cash register', async () => {
  const context = newScope();
  await enable(context, { country: 'HU' });
  const actor = { id: 'u1', name: 'Anna' };
  await efr.recordEvent(context, { type: 'opening', amount: '150', actor }, { db });
  await efr.recordEvent(context, { type: 'cash_in', amount: 20, actor }, { db });
  await efr.recordEvent(
    context,
    { type: 'cash_out', amount: 5, description: 'Milk', actor },
    { db }
  );
  const z = await efr.recordEvent(context, { type: 'z', actor }, { db });
  assert.equal(z.status, 'registered');
  const sent = registers().map((call) => call.body.Tra.ESR);
  assert.deepEqual(
    sent.map((esr) => [esr.NFS, esr.T, esr.Rsn]),
    [
      ['INI', '150.00', undefined],
      ['PAY', '20.00', '08'],
      ['PAY', '-5.00', '41'],
      ['Z', undefined, undefined],
    ]
  );
  assert.equal(sent[2].PosA[0].Dsc, 'Milk');
  assert.equal(await efr.recordEvent(context, { type: 'cash_in', amount: 0, actor }, { db }), null);
  await assert.rejects(efr.recordEvent(context, { type: 'nonsense' }, { db }), /Unknown EFR event/);
});

test('BE: an operator is logged in before their first transaction, and again after a logout', async () => {
  const context = newScope();
  await enable(context, { country: 'BE', operator_tins: 'Anna=12345678901' });
  await efr.afterSaleSaved(String((await insertSale(context))._id), context, { db });
  await efr.afterSaleSaved(
    String((await insertSale(context, { sales_id: 'INV-2' }))._id),
    context,
    { db }
  );
  let kinds = registers().map((call) => call.body.Tra.ESR.NFS || 'sale');
  assert.deepEqual(kinds, ['LOGIN', 'sale', 'sale']);
  assert.equal(registers()[1].body.Tra.ESR.OprTIN, '12345678901');

  efrState.calls = [];
  await efr.recordEvent(context, { type: 'logout', actor: { name: 'Anna' } }, { db });
  await efr.afterSaleSaved(
    String((await insertSale(context, { sales_id: 'INV-3' }))._id),
    context,
    { db }
  );
  kinds = registers().map((call) => call.body.Tra.ESR.NFS || 'sale');
  assert.deepEqual(kinds, ['LOGOUT', 'LOGIN', 'sale']);
});

test('FR registers a reprint as a duplicate; AT has nothing to register', async () => {
  const fr = newScope();
  await enable(fr, { country: 'FR' });
  const sale = await insertSale(fr);
  const original = await efr.afterSaleSaved(String(sale._id), fr, { db });
  efrState.calls = [];
  const dup = await efr.reprint(String(sale._id), fr, { id: 'u2', name: 'Ben' }, { db });
  assert.equal(dup.status, 'registered');
  const body = registers()[0].body.Tra.ESR;
  assert.equal(body.NFS, 'DUP');
  assert.equal(body.RFN, original.fn);
  assert.equal(body.OprN, 'Ben');

  const at = newScope();
  await enable(at, { country: 'AT' });
  const atSale = await insertSale(at);
  await efr.afterSaleSaved(String(atSale._id), at, { db });
  efrState.calls = [];
  assert.equal(await efr.reprint(String(atSale._id), at, null, { db }), null);
  assert.equal(registers().length, 0);
});

test('IT: the sale is marked as printed by the fiscal printer; settings reject unknown countries', async () => {
  const context = newScope();
  const scope = await enable(context, { country: 'IT' });
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.fiscal_printer, true);
  await assert.rejects(efr.writeSettings(db, scope, { country: 'US' }), /Unknown EFR country/);
  const status = await efr.status(db, scope);
  assert.equal(status.country, 'IT');
  assert.equal(status.profile.fiscal_printer, true);
  assert.equal(status.countries.length, 17);
});

test('events do nothing while the EFR is off', async () => {
  const context = newScope();
  assert.equal(await efr.recordEvent(context, { type: 'z' }, { db }), null);
  assert.equal(await efr.reprint('x', context, null, { db }), null);
  assert.equal(await efr.afterSaleReturned('x', context, { db }), null);
  assert.equal(registers().length, 0);
});
