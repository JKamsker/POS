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
const efrState = { mode: 'ok', calls: [], tn: 0, country: '' };

before(async () => {
  mongo = await MongoMemoryServer.create();
  client = await MongoClient.connect(mongo.getUri());
  db = client.db('efr');
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : null;
      efrState.calls.push({ path: req.url, body });
      // A test can change the database while the EFR is answering.
      if (typeof efrState.whileAnswering === 'function') {
        const hook = efrState.whileAnswering;
        efrState.whileAnswering = null;
        await hook(body);
      }
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/state') {
        return send(200, {
          State: 'ok',
          ...(efrState.country ? { Country: efrState.country } : {}),
        });
      }
      if (req.url.startsWith('/cfg')) {
        const refused = efrState.cfgRefuse ? ['e-#INVALID Cmp'] : [];
        return send(200, {
          _: 'Cfg',
          Result: { RC: 'OK', Warning: ['i-updated: Cmp', ...refused] },
        });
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
      if (efrState.mode === 'bad_tras' && body && body.TraS) {
        return send(400, { TraSC: { Result: { RC: 'BAD', UserMessage: 'start refused' } } });
      }
      if (efrState.mode === 'tras_lost' && body && body.TraS) {
        return res.destroy();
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
      if (efrState.mode === 'no_void' && body.Tra?.ESR?.Void) {
        return send(406, { TraC: { Result: { RC: 'NO', ErrorCode: '#OFFLINE' } } });
      }
      if (efrState.mode === 'bad_void' && body.Tra?.ESR?.Void) {
        return send(400, { TraC: { Result: { RC: 'BAD', UserMessage: 'void refused' } } });
      }
      const accept = () => {
        efrState.tn += 1;
        const tn = String(efrState.tn);
        const result =
          req.url === '/restart' ? { RC: 'OK', ErrorCode: '#DUPLICATE' } : { RC: 'OK' };
        if (efrState.mode === 'ok_message') {
          result.UserMessage = 'Sicherheitseinrichtung ausgefallen';
        }
        return send(200, {
          TraC: {
            SQ: tn,
            Result: result,
            ESR: { D: body.Tra.ESR.D, FN: `001/1/${tn}`, TN: tn },
            Fis: { Code: `QR-${tn}`, Tag: [{ Label: 'Sign:', Value: `sig-${tn}`, Name: 'Sign' }] },
          },
        });
      };
      if (efrState.mode === 'slow') {
        return setTimeout(accept, 300);
      }
      return accept();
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
  efrState.whileAnswering = null;
  efrState.country = '';
  efrState.cfgRefuse = false;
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
    // Written an hour before the switch, whatever its business date says.
    _id: new ObjectId(ObjectId.generate(Math.floor(Date.now() / 1000) - 3600)),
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
  // The first print is the receipt itself: no duplicate.
  const receiptPrint = await efr.reprint(String(sale._id), fr, { id: 'u2', name: 'Ben' }, { db });
  assert.equal(receiptPrint.first_print, true);
  assert.equal(registers().length, 0);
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
  assert.equal(status.countries.length, 18);
});

test('events do nothing while the EFR is off', async () => {
  const context = newScope();
  assert.equal(await efr.recordEvent(context, { type: 'z' }, { db }), null);
  assert.equal(await efr.reprint('x', context, null, { db }), null);
  assert.equal(await efr.afterSaleReturned('x', context, { db }), null);
  assert.equal(registers().length, 0);
});

/* ------------------------------------------------------------ review fixes */

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a deletion that stops halfway still voids; one that fails keeps the registration', async () => {
  const context = newScope();
  const scope = await enable(context);
  const lost = await insertSale(context);
  const kept = await insertSale(context, { sales_id: 'INV-2' });
  await efr.afterSaleSaved(String(lost._id), context, { db });
  await efr.afterSaleSaved(String(kept._id), context, { db });

  const held = await efr.beforeSalesDeleted([lost, kept], context, { db });
  assert.equal(held.length, 2);
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(registers().length, 0, 'held voids are not sent while the sales still exist');

  // One sale is removed, then the process dies before afterSalesDeleted runs.
  await db.collection('sales').deleteOne({ _id: lost._id });
  await efr.cancelSalesDeletion(held, context, { db });
  await efr.retry(db, scope);
  assert.equal(registers().length, 1, 'only the void of the deleted sale goes out');
  assert.equal(registers()[0].body.Tra.ESR.Void, '1');

  // The other deletion failed: its registration stands and can be voided later.
  const stored = await db
    .collection('efr_journal')
    .findOne({ sale_id: String(kept._id), kind: 'sale' });
  assert.equal(stored.voided_by, undefined);
  efrState.calls = [];
  await efr.afterSalesDeleted([kept], context, { db });
  assert.equal(registers().length, 1);
});

test('a refused void keeps the correction from registering and the old receipt standing', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  await db.collection('sales').updateOne({ _id: sale._id }, { $set: { sales_total: 9 } });
  efrState.mode = 'bad_void';
  efrState.calls = [];
  const corrected = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(corrected.status, 'rejected');
  assert.equal(corrected.error_code, '#VOID_REJECTED');
  assert.equal(registers().length, 1, 'the replacement is never sent');
  const active = await db.collection('efr_journal').findOne({
    sale_id: String(sale._id),
    kind: 'sale',
    voided_by: { $exists: false },
    state: 'registered',
  });
  assert.ok(active, 'the first registration stands again');
});

test('a correction void whose replacement never got written is dropped, not sent', async () => {
  const context = newScope();
  const scope = await enable(context);
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const registration = await db.collection('efr_journal').findOne({ sale_id: String(sale._id) });
  const orphan = {
    _id: 'orphan-void',
    order: new ObjectId(),
    license: scope.license,
    branch_id: scope.branchId,
    state: 'pending',
    attempts: 0,
    kind: 'void',
    sale_id: String(sale._id),
    depends_on: registration._id,
    held: { reason: 'correction', replacement_id: 'never-written' },
    held_at: new Date(Date.now() - 10 * 60 * 1000),
    created_at: new Date(),
  };
  await db.collection('efr_journal').insertOne(orphan);
  await db
    .collection('efr_journal')
    .updateOne({ _id: registration._id }, { $set: { voided_by: 'orphan-void' } });
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(registers().length, 0);
  assert.equal(
    (await db.collection('efr_journal').findOne({ _id: 'orphan-void' })).state,
    'cancelled'
  );
  assert.equal(
    (await db.collection('efr_journal').findOne({ _id: registration._id })).voided_by,
    undefined
  );
});

test('an older registration does not overwrite the snapshot of a pending correction', async () => {
  const context = newScope();
  const scope = await enable(context);
  efrState.mode = 'down';
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  await db.collection('sales').updateOne({ _id: sale._id }, { $set: { sales_total: 9 } });
  await efr.afterSaleSaved(String(sale._id), context, { db });

  efrState.mode = 'no_void';
  await efr.retry(db, scope);
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.status, 'pending', 'registered A must not replace pending B');
  assert.equal(stored.efr.fn, undefined);
});

test('registered snapshots keep the EFR message for the operator', async () => {
  const context = newScope();
  await enable(context);
  efrState.mode = 'ok_message';
  const sale = await insertSale(context);
  const snapshot = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(snapshot.status, 'registered');
  assert.equal(snapshot.message, 'Sicherheitseinrichtung ausgefallen');
});

test('unfinished sales do not fill the sweep limit', async () => {
  const context = newScope();
  const scope = await enable(context);
  const holds = [];
  for (let index = 0; index < 105; index += 1) {
    holds.push({
      _id: new ObjectId(),
      branch_id: new ObjectId(context.branchId),
      sales_id: `H-${index}`,
      sale_process: 'Hold',
      created_date: new Date(Date.now() - 60000),
      updated_date: new Date(Date.now() - 60000),
    });
  }
  await db.collection('sales').insertMany(holds);
  const done = await insertSale(context, { sales_id: 'INV-LATE' });
  await efr.retry(db, scope);
  assert.equal((await db.collection('sales').findOne({ _id: done._id })).efr.status, 'registered');
});

test('an older finished sale nobody queued is registered before the new one', async () => {
  const context = newScope();
  await enable(context);
  const older = await insertSale(context, {
    sales_id: 'INV-OLD',
    sales_total: 5,
    items: [
      { name: 'Cake', item_quantity: 1, item_price: 5, tax: 10, tax_type: 'inclusive', total: 5 },
    ],
    updated_date: new Date(Date.now() - 5000),
  });
  const fresh = await insertSale(context, { sales_id: 'INV-NEW' });
  efrState.calls = [];
  const snapshot = await efr.afterSaleSaved(String(fresh._id), context, { db });
  assert.equal(snapshot.status, 'registered');
  assert.deepEqual(
    registers().map((call) => call.body.Tra.ESR.T),
    ['5.00', '3.50']
  );
  assert.equal((await db.collection('sales').findOne({ _id: older._id })).efr.status, 'registered');
});

test('a sale that cannot become a receipt is rejected; nothing is sent', async () => {
  const context = newScope();
  await enable(context);
  const empty = await insertSale(context, { items: [], sales_total: 0 });
  const snapshot = await efr.afterSaleSaved(String(empty._id), context, { db });
  assert.equal(snapshot.status, 'rejected');
  assert.equal(registers().length, 0);
});

test('queued work does not start once the owner has switched the EFR off', async () => {
  const context = newScope();
  const scope = await enable(context);
  efrState.mode = 'slow';
  const first = await insertSale(context);
  const running = efr.afterSaleSaved(String(first._id), context, { db });
  await pause(50);
  const waiting = efr.retry(db, scope);
  await pause(50);
  await efr.writeSettings(db, scope, { enabled: false });
  await running;
  assert.deepEqual(await waiting, []);
  assert.equal(registers().length, 1);
});

test('checkout waits only for its time budget; the drain carries on in the background', async () => {
  const context = newScope();
  const scope = await enable(context);
  efrState.mode = 'slow';
  const sale = await insertSale(context);
  const answer = await efr.afterSaleSaved(String(sale._id), context, { db, budgetMs: 50 });
  assert.equal(answer.status, 'pending');
  assert.equal(answer.error_code, '#SLOW');
  await pause(600);
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.status, 'registered');
  assert.equal((await efr.status(db, scope)).pending, 0);
});

test('a settled result that never reached its sale is published again on retry', async () => {
  const context = newScope();
  const scope = await enable(context);
  const sale = await insertSale(context);
  const first = await efr.afterSaleSaved(String(sale._id), context, { db });
  // The sale still shows the pending snapshot written before the send: only the replay can fix it.
  await db
    .collection('sales')
    .updateOne(
      { _id: sale._id },
      { $set: { efr: { status: 'pending', journal_id: first.journal_id, attempts: 0 } } }
    );
  await db
    .collection('efr_journal')
    .updateOne({ _id: first.journal_id }, { $unset: { published_at: '' } });
  efrState.calls = [];
  await efr.retry(db, scope);
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.status, 'registered');
  assert.equal(stored.efr.fn, first.fn);
  assert.equal(registers().length, 0, 'nothing is sent twice');
});

test('an open balance paid later is not a correction; a changed tender is', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context, { payment_status: 'Unpaid' });
  const first = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(first.status, 'registered');
  const sent = () => efrState.calls.filter((call) => call.path === '/register').length;
  const before = sent();
  await db.collection('sales').updateOne({ _id: sale._id }, { $set: { payment_status: 'Paid' } });
  const settled = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(settled.fn, first.fn);
  // Nothing is voided or registered again; the payment is its own NFS=PAY transaction.
  assert.equal(sent(), before + 1);
  const pay = efrState.calls[efrState.calls.length - 1].body.Tra.ESR;
  assert.equal(pay.NFS, 'PAY');
  assert.deepEqual(
    pay.PayA.map((row) => [row.PayG, row.Amt]),
    [
      ['cash', '3.50'],
      ['open', '-3.50'],
    ]
  );
  const noted = await db.collection('sales').findOne({ _id: sale._id });
  const payments = Object.values(noted.efr_payments || {});
  assert.equal(payments.length, 1);
  assert.equal(payments[0].status, 'registered');
  assert.equal(payments[0].amount, '3.50');
  // Saved again unchanged: nothing more to register.
  await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(sent(), before + 1);

  // A paid receipt whose tender changes (cash -> card) is corrected: void plus new registration.
  const paid = await insertSale(context, { sales_id: 'INV-2' });
  const original = await efr.afterSaleSaved(String(paid._id), context, { db });
  const beforeChange = sent();
  await db.collection('sales').updateOne({ _id: paid._id }, { $set: { payment_mode: 'Card' } });
  const corrected = await efr.afterSaleSaved(String(paid._id), context, { db });
  assert.notEqual(corrected.fn, original.fn);
  assert.equal(sent(), beforeChange + 2);
});

test('fiscal-printer countries wait as long as the printer may take', async () => {
  const context = newScope();
  await enable(context, { country: 'PL' });
  efrState.mode = 'slow';
  try {
    const sale = await insertSale(context);
    const outcome = await efr.afterSaleSaved(String(sale._id), context, { db, budgetMs: 10 });
    // The 10 ms budget is stretched to the printer timeout, so the 300 ms answer is awaited.
    assert.equal(outcome.status, 'registered');
    assert.equal(outcome.fiscal_printer, true);
  } finally {
    efrState.mode = 'ok';
  }
});

/* -------------------------------------------- several tills in one branch */

const { installationTag } = require('../src/utils/installation-tag');

test('a sale made on another till is neither swept nor registered here', async () => {
  const context = newScope();
  const scope = await enable(context);
  const foreign = await insertSale(context, { origin_installation: 'OTHR' });
  assert.equal(await efr.afterSaleSaved(String(foreign._id), context, { db }), null);
  await efr.retry(db, scope);
  assert.equal(registers().length, 0);
  const stored = await db.collection('sales').findOne({ _id: foreign._id });
  assert.equal(stored.efr, undefined, 'the till that made it registers it');

  // Stamped with this installation's own code, it is registered.
  const own = await insertSale(context, {
    sales_id: 'INV-2',
    origin_installation: await installationTag(db),
  });
  assert.equal((await efr.afterSaleSaved(String(own._id), context, { db })).status, 'registered');
});

test('the fiscal outcome moves updated_date, so sales sync carries it', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context, { updated_date: new Date(Date.now() - 60 * 60 * 1000) });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.status, 'registered');
  assert.ok(stored.updated_date.getTime() > sale.updated_date.getTime() + 30 * 60 * 1000);
});

test('a late fiscal outcome keeps the sale on its own day in reports', async () => {
  const {
    saleBusinessDate,
    saleBusinessDateBetween,
  } = require('../src/helpers/sale-business-date');
  const context = newScope();
  await enable(context);
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const sale = await insertSale(context, { updated_date: yesterday });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  // A second fiscal write (e.g. a reprint or a late snapshot) keeps the same day.
  await efr.afterSaleSaved(String(sale._id), context, { db });

  const reportDate = async () => {
    const [row] = await db
      .collection('sales')
      .aggregate([{ $match: { _id: sale._id } }, { $project: { d: saleBusinessDate() } }])
      .toArray();
    return row.d;
  };
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.ok(
    stored.updated_date.getTime() > yesterday.getTime() + 60 * 60 * 1000,
    'sync marker moved'
  );
  assert.equal(stored.efr_business_date.getTime(), yesterday.getTime());
  assert.equal((await reportDate()).getTime(), yesterday.getTime());

  const dayOf = (date) => [
    new Date(date.getTime() - 60 * 1000),
    new Date(date.getTime() + 60 * 1000),
  ];
  const inRange = (from, to) =>
    db.collection('sales').countDocuments({ _id: sale._id, ...saleBusinessDateBetween(from, to) });
  assert.equal(await inRange(...dayOf(yesterday)), 1);
  assert.equal(await inRange(...dayOf(stored.updated_date)), 0);

  // Any other write moves updated_date off the stamp; reports follow it again.
  // Strictly later than the fiscal stamp, whatever the clock did meanwhile.
  const edited = new Date(stored.updated_date.getTime() + 1);
  await db.collection('sales').updateOne({ _id: sale._id }, { $set: { updated_date: edited } });
  assert.equal((await reportDate()).getTime(), edited.getTime());
  assert.equal(await inRange(...dayOf(yesterday)), 0);
  assert.equal(await inRange(...dayOf(edited)), 1);
});

test('a sale never fiscalized is reported by updated_date', async () => {
  const { saleBusinessDate } = require('../src/helpers/sale-business-date');
  const context = newScope();
  const when = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const sale = await insertSale(context, { updated_date: when });
  const [row] = await db
    .collection('sales')
    .aggregate([{ $match: { _id: sale._id } }, { $project: { d: saleBusinessDate() } }])
    .toArray();
  assert.equal(row.d.getTime(), when.getTime());
});

test('an edit on another till is marked on the sale; the till that made it corrects it', async () => {
  const context = newScope();
  const scope = await enable(context);
  const sale = await insertSale(context, { origin_installation: await installationTag(db) });
  const first = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(first.status, 'registered');

  // Another till (other installation code) edits it; there it is only marked.
  const otherDb = client.db(`efr-other-${new ObjectId().toHexString()}`);
  const copy = await db.collection('sales').findOne({ _id: sale._id });
  copy.items[0].item_price = 4;
  copy.items[0].total = 4;
  copy.sales_total = 4;
  await otherDb.collection('sales').insertOne(copy);
  const marked = await efr.afterSaleSaved(String(sale._id), context, { db: otherDb });
  assert.equal(marked.dirty, 'edit');
  assert.equal(registers().length, 1, 'the other till sends nothing');

  // Sync brings the edited sale back; the origin's sweep voids and re-registers.
  const synced = await otherDb.collection('sales').findOne({ _id: sale._id });
  await db.collection('sales').replaceOne({ _id: sale._id }, synced);
  efrState.calls = [];
  await efr.retry(db, scope);
  const sent = registers().map((call) => call.body.Tra.ESR);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].Void, '1');
  assert.equal(sent[1].T, '4.00');
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.status, 'registered');
  assert.equal(stored.efr.dirty, undefined);
  assert.notEqual(stored.efr.fn, first.fn);
});

test('a return made on another till is registered by the till that made the sale', async () => {
  const context = newScope();
  const scope = await enable(context);
  const sale = await insertSale(context);
  const registered = await efr.afterSaleSaved(String(sale._id), context, { db });
  const entry = {
    returnObjId: new ObjectId(),
    returnId: 'RFS9',
    returnValue: [
      { item_name: 'Tea', item_quantity: 1, item_price: 3.5, tax: 10, total_amount: 3.5 },
    ],
    itemsTotalAmount: 3.5,
    roundOff: 0,
  };
  const otherDb = client.db(`efr-other-${new ObjectId().toHexString()}`);
  const copy = await db.collection('sales').findOne({ _id: sale._id });
  copy.origin_installation = await installationTag(db);
  copy.items_return = [{ returnArray: entry }];
  await otherDb.collection('sales').insertOne(copy);
  assert.equal(await efr.afterSaleReturned(String(sale._id), context, { db: otherDb }), null);
  await db
    .collection('sales')
    .replaceOne({ _id: sale._id }, await otherDb.collection('sales').findOne({ _id: sale._id }));

  efrState.calls = [];
  await efr.retry(db, scope);
  const sent = registers().map((call) => call.body.Tra.ESR);
  assert.equal(sent.length, 1, 'only the return, not a correction');
  assert.equal(sent[0].RFN, registered.fn);
  assert.equal(sent[0].T, '-3.50');
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.dirty, undefined);
  assert.equal(stored.efr_returns[String(entry.returnObjId)].status, 'registered');
});

test('a sale of this till deleted on another till is voided here from its Recycle Bin copy', async () => {
  const context = newScope();
  const scope = await enable(context);
  const sale = await insertSale(context, { origin_installation: await installationTag(db) });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const gone = await db.collection('sales').findOne({ _id: sale._id });
  await db.collection('sales').deleteOne({ _id: sale._id });
  await db.collection('recycle_bin').insertOne({
    ...gone,
    document_name: 'sales',
    document_backup_date: new Date(),
    updated_date: new Date(),
  });
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(registers().length, 1);
  assert.equal(registers()[0].body.Tra.ESR.Void, '1');
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(registers().length, 0, 'voided once');
});

/* ------------------------------------------------------ journal fixes */

test('the sweep finds a sale written after the switch even when its business date is older', async () => {
  const context = newScope();
  const scope = await enable(context);
  const backdated = await insertSale(context, {
    updated_date: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    created_date: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
  });
  efrState.mode = 'down';
  await efr.retry(db, scope);
  const waiting = await db.collection('sales').findOne({ _id: backdated._id });
  assert.equal(waiting.efr.status, 'pending', 'marked pending as soon as it is queued');
  efrState.mode = 'ok';
  await efr.retry(db, scope);
  const stored = await db.collection('sales').findOne({ _id: backdated._id });
  assert.equal(stored.efr.status, 'registered');
});

test('a correction that did not finish is picked up again by the sweep', async () => {
  const context = newScope();
  const scope = await enable(context);
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  // What a save that died between the dirty mark and the journal leaves behind.
  await db
    .collection('sales')
    .updateOne(
      { _id: sale._id },
      { $set: { 'efr.dirty': 'edit', 'items.0.item_price': 5, 'items.0.total': 5, sales_total: 5 } }
    );
  efrState.calls = [];
  await efr.retry(db, scope);
  const sent = registers().map((call) => call.body.Tra.ESR);
  assert.deepEqual(
    sent.map((esr) => (esr.Void ? 'void' : esr.T)),
    ['void', '5.00']
  );
});

test('DE: a lost TraS answer is resent with /restart, not started again', async () => {
  const context = newScope();
  const scope = await enable(context, { country: 'DE' });
  const sale = await insertSale(context);
  efrState.mode = 'tras_lost';
  const pending = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(pending.status, 'pending');
  efrState.mode = 'ok';
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(efrState.calls[0].path, '/restart');
  assert.ok(efrState.calls[0].body.TraS);
  assert.equal(registers().filter((call) => call.body.TraS).length, 1);
});

test('DE: deleting an order that was started but never paid closes its TSE transaction', async () => {
  const context = newScope();
  await enable(context, { country: 'DE' });
  const order = await insertSale(context, { sale_process: 'KOT', payment_status: 'Unpaid' });
  await efr.afterSaleSaved(String(order._id), context, { db });
  const tid = String(efrState.tid);
  efrState.calls = [];
  const held = await efr.beforeSalesDeleted([order], context, { db });
  await db.collection('sales').deleteOne({ _id: order._id });
  await efr.afterSalesDeleted([order], context, { db });
  assert.equal(held.length, 1, 'the abort is held like a void');
  assert.equal(registers().length, 1, 'no new TraS: the order has its TID');
  const closing = registers()[0].body.Tra.ESR;
  assert.equal(closing.TID, tid);
  assert.equal(closing.PosA, undefined);
});

test('DE: an abort held for a deletion that failed is not sent, and the order keeps its start', async () => {
  const context = newScope();
  const scope = await enable(context, { country: 'DE' });
  const order = await insertSale(context, { sale_process: 'KOT', payment_status: 'Unpaid' });
  await efr.afterSaleSaved(String(order._id), context, { db });
  const tid = String(efrState.tid);
  efrState.calls = [];
  const held = await efr.beforeSalesDeleted([order], context, { db });
  // The deletion fails: the order still exists.
  await efr.afterSalesDeleted([order], context, { db });
  assert.equal(registers().length, 0, 'nothing is closed while the order exists');
  await efr.cancelSalesDeletion(held, context, { db });
  const abort = await db.collection('efr_journal').findOne({ _id: held[0] });
  assert.equal(abort.state, 'cancelled');
  // Paid later, the order closes its own TSE transaction.
  await db.collection('sales').updateOne({ _id: order._id }, { $set: { payment_status: 'Paid' } });
  await efr.afterSaleSaved(String(order._id), context, { db });
  const closing = registers().pop().body.Tra.ESR;
  assert.equal(closing.TID, tid);
  assert.ok(closing.PosA.length > 0);
  assert.ok(scope);
});

test('voids and reprints are sent under the acting user; times in the branch time zone', async () => {
  const context = newScope();
  await enable(context, { country: 'FR' });
  await db.collection('branches').insertOne({
    _id: new ObjectId(context.branchId),
    time_zone: 'Pacific/Kiritimati',
  });
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Pacific/Kiritimati',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(new Date());
  assert.equal(registers()[0].body.Tra.ESR.D.slice(11, 13), hour);

  efrState.calls = [];
  await efr.reprint(String(sale._id), context, { id: 'u9', name: 'Cleo' }, { db });
  await efr.reprint(String(sale._id), context, { id: 'u9', name: 'Cleo' }, { db });
  assert.equal(registers().length, 1, 'a second print within seconds is the same duplicate');

  efrState.calls = [];
  await efr.afterSalesDeleted([sale], context, { db, actor: { id: 'u7', name: 'Dora' } });
  const voided = registers()[0].body.Tra.ESR;
  assert.equal(voided.Void, '1');
  assert.equal(voided.OprN, 'Dora');
});

test('HU: a pay-in/out reason is used only when it is a valid code for the direction', async () => {
  const context = newScope();
  await enable(context, { country: 'HU' });
  const reasons = [];
  for (const [type, reason] of [
    ['cash_in', '05'],
    ['cash_in', 'Float top-up'],
    ['cash_out', '05'],
    ['cash_out', '33'],
  ]) {
    efrState.calls = [];
    await efr.recordEvent(context, { type, amount: 10, reason, actor: { name: 'Anna' } }, { db });
    reasons.push(registers().pop().body.Tra.ESR.Rsn);
  }
  assert.deepEqual(reasons, ['05', '08', '41', '33']);
});

test('deleting waits only for its budget while the EFR is slow', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  efrState.mode = 'slow';
  const started = Date.now();
  const outcome = await efr.afterSalesDeleted([sale], context, { db, budgetMs: 50 });
  assert.deepEqual(outcome, []);
  assert.ok(Date.now() - started < 250);
  await pause(400);
});

test('the status page reports reachability, never the EFR /state body', async () => {
  const context = newScope();
  const scope = await enable(context);
  const status = await efr.status(db, scope);
  assert.deepEqual(Object.keys(status.efr).sort(), ['reachable', 'status']);
});

const journal = require('../src/services/efr-fiscal-journal');

test('DE: a start whose closing row exists is taken, even before it was marked', async () => {
  const context = newScope();
  const scope = efr.scopeOf(await enable(context, { country: 'DE' }));
  const order = await insertSale(context, { sale_process: 'KOT', payment_status: 'Unpaid' });
  await efr.afterSaleSaved(String(order._id), context, { db });
  const start = await journal.openStart(db, scope, order._id);
  assert.ok(start, 'the order has an open start');
  // A closing row written, the process stopped before the start was marked.
  await db.collection('efr_journal').insertOne({
    _id: new ObjectId().toHexString(),
    order: new ObjectId(),
    license: scope.license,
    branch_id: scope.branchId,
    kind: 'sale',
    sale_id: String(order._id),
    start_id: start._id,
    state: 'pending',
    held: { reason: 'test' },
    held_at: new Date(),
  });
  assert.equal(await journal.openStart(db, scope, order._id), null);
  const marked = await db.collection('efr_journal').findOne({ _id: start._id });
  assert.ok(marked.used_by, 'marked now');
  await db.collection('efr_journal').deleteMany({ sale_id: String(order._id) });
});

test('DE: a refused TraS rejects its row and later receipts still go out', async () => {
  const context = newScope();
  await enable(context, { country: 'DE' });
  const first = await insertSale(context);
  efrState.mode = 'bad_tras';
  const refused = await efr.afterSaleSaved(String(first._id), context, { db });
  assert.equal(refused.status, 'rejected');
  efrState.mode = 'ok';
  const second = await insertSale(context, { sales_id: 'INV-2' });
  assert.equal(
    (await efr.afterSaleSaved(String(second._id), context, { db })).status,
    'registered'
  );
});

test('a correction that stopped between its void and its replacement is finished, not doubled', async () => {
  const context = newScope();
  const scope = await enable(context);
  const sale = await insertSale(context);
  const original = await efr.afterSaleSaved(String(sale._id), context, { db });
  // The void was written and the original marked; then the process stopped.
  const voidId = new ObjectId().toHexString();
  const replacementId = new ObjectId().toHexString();
  await db.collection('efr_journal').insertOne({
    _id: voidId,
    order: new ObjectId(),
    license: scope.license,
    branch_id: scope.branchId,
    state: 'pending',
    attempts: 0,
    created_at: new Date(),
    kind: 'void',
    sale_id: String(sale._id),
    depends_on: original.journal_id,
    reason: 'Sale corrected',
    settings: {},
    held: { reason: 'correction', replacement_id: replacementId },
    held_at: new Date(),
  });
  await db
    .collection('efr_journal')
    .updateOne({ _id: original.journal_id }, { $set: { voided_by: voidId } });
  await db.collection('sales').updateOne(
    { _id: sale._id },
    {
      $set: {
        'items.0.total': 4,
        'items.0.item_price': 4,
        sales_total: 4,
        'efr.dirty': 'edit',
      },
    }
  );
  efrState.calls = [];
  await efr.retry(db, scope);
  const sent = registers().map((call) => call.body.Tra.ESR);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].Void, '1');
  assert.equal(sent[1].T, '4.00');
  const replacement = await db.collection('efr_journal').findOne({ _id: replacementId });
  assert.equal(replacement.state, 'registered');
  assert.equal(replacement.depends_on, voidId);
});

test('a refused void stops every later correction of the chain', async () => {
  const context = newScope();
  const scope = await enable(context);
  const sale = await insertSale(context);
  const original = await efr.afterSaleSaved(String(sale._id), context, { db });
  efrState.mode = 'no_void';
  for (const total of [4, 5]) {
    await db
      .collection('sales')
      .updateOne(
        { _id: sale._id },
        { $set: { 'items.0.total': total, 'items.0.item_price': total, sales_total: total } }
      );
    await efr.afterSaleSaved(String(sale._id), context, { db });
  }
  efrState.mode = 'bad_void';
  efrState.calls = [];
  await efr.retry(db, scope);
  const sales = registers().filter((call) => !call.body.Tra.ESR.Void);
  assert.equal(sales.length, 0, 'no correction goes out while the original stands');
  const standing = await journal.activeRegistration(db, efr.scopeOf(context), sale._id);
  assert.equal(standing._id, original.journal_id);
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.status, 'rejected');
});

test('a return that cannot be converted is refused and does not block later receipts', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  await db.collection('sales').updateOne(
    { _id: sale._id },
    {
      $push: {
        items_return: {
          returnArray: { returnObjId: new ObjectId(), returnValue: [], itemsTotalAmount: 3.5 },
        },
      },
    }
  );
  const returned = await efr.afterSaleReturned(String(sale._id), context, { db });
  assert.equal(returned.status, 'rejected');
  const next = await insertSale(context, { sales_id: 'INV-2' });
  assert.equal((await efr.afterSaleSaved(String(next._id), context, { db })).status, 'registered');
});

test('a return of a sale the journal never saw registers the sale first, then the return', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context, {
    items_return: [
      {
        returnArray: {
          returnObjId: new ObjectId(),
          returnValue: [
            { item_name: 'Tea', item_quantity: 1, item_price: 3.5, tax: 10, total_amount: 3.5 },
          ],
          itemsTotalAmount: 3.5,
          roundOff: 0,
        },
      },
    ],
  });
  efrState.calls = [];
  const returned = await efr.afterSaleReturned(String(sale._id), context, { db });
  assert.equal(returned.status, 'registered');
  const sent = registers().map((call) => call.body.Tra.ESR.T);
  assert.deepEqual(sent, ['3.50', '-3.50']);
});

test('a customer-cancelled order is no receipt', async () => {
  const context = newScope();
  const scope = await enable(context);
  const cancelled = await insertSale(context, {
    sale_process: 'cancelled',
    payment_status: 'Cancelled',
  });
  assert.equal(await efr.afterSaleSaved(String(cancelled._id), context, { db }), null);
  await efr.retry(db, scope);
  assert.equal(registers().length, 0);
});

test('Recycle Bin copies already voided do not hide a later deletion', async () => {
  const context = newScope();
  const scope = await enable(context);
  const mine = await installationTag(db);
  const old = [];
  for (let i = 0; i < 205; i += 1) {
    old.push({
      _id: new ObjectId(),
      document_name: 'sales',
      branch_id: new ObjectId(context.branchId),
      origin_installation: mine,
      updated_date: new Date(),
    });
  }
  await db.collection('recycle_bin').insertMany(old);
  const sale = await insertSale(context, { origin_installation: mine });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const gone = await db.collection('sales').findOne({ _id: sale._id });
  await db.collection('sales').deleteOne({ _id: sale._id });
  await db.collection('recycle_bin').insertOne({
    ...gone,
    document_name: 'sales',
    updated_date: new Date(),
  });
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(registers().length, 1);
  assert.equal(registers()[0].body.Tra.ESR.Void, '1');
});

test('unstamped sales: claimed and stamped by the claiming till, left alone elsewhere', async () => {
  const context = newScope();
  const scope = await enable(context, { claim_unstamped: false });
  const mine = await installationTag(db);
  const legacy = await insertSale(context, { sales_id: 'INV-000001' });
  const numbered = await insertSale(context, { sales_id: `INV-${mine}-000002` });
  const unresolved = await insertSale(context, { sales_id: 'INV-000003', origin_unresolved: true });
  await efr.retry(db, scope);
  const sent = registers();
  assert.equal(sent.length, 1, 'only the sale whose bill number carries this till');
  assert.equal(
    (await db.collection('sales').findOne({ _id: numbered._id })).origin_installation,
    mine
  );
  assert.equal((await db.collection('sales').findOne({ _id: legacy._id })).efr, undefined);

  await efr.writeSettings(db, scope, { claim_unstamped: true });
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(registers().length, 1, 'the legacy sale is claimed; the unresolved one never');
  const claimed = await db.collection('sales').findOne({ _id: legacy._id });
  assert.equal(claimed.origin_installation, mine);
  assert.equal(claimed.efr.status, 'registered');
  assert.equal((await db.collection('sales').findOne({ _id: unresolved._id })).efr, undefined);
});

test('a reversed pay-in waits for it, and nothing is reversed that never reached the EFR', async () => {
  const context = newScope();
  await enable(context, { country: 'HU' });
  efrState.mode = 'no';
  const cashIn = await efr.recordEvent(context, { type: 'cash_in', amount: 50 }, { db });
  assert.equal(cashIn.status, 'pending');
  const reversal = await efr.recordEvent(
    context,
    { type: 'cash_out', amount: 50, reverses: cashIn.journal_id },
    { db }
  );
  assert.equal(reversal.status, 'pending');
  efrState.mode = 'ok';
  efrState.calls = [];
  await efr.retry(db, efr.scopeOf(context));
  assert.deepEqual(
    registers().map((call) => call.body.Tra.ESR.T),
    ['50.00', '-50.00']
  );
  assert.equal(
    await efr.recordEvent(context, { type: 'cash_out', amount: 5, reverses: 'unknown' }, { db }),
    null
  );
});

test('the server knows the first print of each registration; a correction is printed for the first time again', async () => {
  const context = newScope();
  await enable(context, { country: 'FR' });
  const sale = await insertSale(context);
  const anna = { id: 'u1', name: 'Anna' };
  await efr.afterSaleSaved(String(sale._id), context, { db });
  efrState.calls = [];
  const first = await efr.reprint(String(sale._id), context, anna, {
    db,
    requestId: 'rp-first-0001',
  });
  assert.equal(first.first_print, true);
  // The till lost the answer and resends the same request: still the original print.
  const again = await efr.reprint(String(sale._id), context, anna, {
    db,
    requestId: 'rp-first-0001',
  });
  assert.equal(again.first_print, true);
  assert.equal(registers().length, 0);

  // An edit that changes nothing keeps the registration: its next print is a duplicate.
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const dup = await efr.reprint(String(sale._id), context, anna, { db, requestId: 'rp-dup-00001' });
  assert.equal(dup.first_print, undefined);
  assert.equal(registers().length, 1);

  // A correction is a new registration, printed for the first time.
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
  await efr.afterSaleSaved(String(sale._id), context, { db });
  efrState.calls = [];
  const corrected = await efr.reprint(String(sale._id), context, anna, {
    db,
    requestId: 'rp-first-0002',
  });
  assert.equal(corrected.first_print, true);
  assert.equal(registers().length, 0);
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.first_print, undefined, 'the flag is never stored on the sale');
});

test('a reprint request is registered once, also when it is resent after the double-click window', async () => {
  const context = newScope();
  await enable(context, { country: 'FR' });
  const sale = await insertSale(context);
  const anna = { id: 'u1', name: 'Anna' };
  await efr.afterSaleSaved(String(sale._id), context, { db });
  await efr.reprint(String(sale._id), context, anna, { db, requestId: 'rp-original-1' });
  efrState.calls = [];
  await efr.reprint(String(sale._id), context, anna, { db, requestId: 'rp-click-one1' });
  // A second click within the window becomes the same duplicate, under its own id.
  await efr.reprint(String(sale._id), context, anna, { db, requestId: 'rp-click-two2' });
  assert.equal(registers().length, 1);
  // Both rows age past the window; resending either request finds the same duplicate.
  await db.collection('efr_journal').updateMany(
    { kind: 'reprint', sale_id: String(sale._id) },
    {
      $set: { created_at: new Date(Date.now() - 60 * 1000) },
    }
  );
  for (const requestId of ['rp-click-one1', 'rp-click-two2']) {
    const resent = await efr.reprint(String(sale._id), context, anna, { db, requestId });
    assert.equal(resent.status, 'registered');
  }
  assert.equal(registers().length, 1);
  // The request id belongs to its sale: the same id for another sale is a request of its own.
  const other = await insertSale(context, { sales_id: 'INV-2' });
  await efr.afterSaleSaved(String(other._id), context, { db });
  const otherFirst = await efr.reprint(String(other._id), context, anna, {
    db,
    requestId: 'rp-click-one1',
  });
  assert.equal(otherFirst.first_print, true);
});

test('nothing is decided while this till cannot read its own code', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context, { origin_installation: 'OTHR' });
  const broken = {
    collection(name) {
      if (name === 'device_meta') {
        throw new Error('device_meta unreadable');
      }
      return db.collection(name);
    },
  };
  // Unstamped, with a bill number of no known till: claimable, but not while the code is unknown.
  const claimable = await insertSale(context, { sales_id: 'INV-000777' });
  efrState.calls = [];
  await efr.afterSaleSaved(String(sale._id), context, { db: broken });
  await efr.afterSaleSaved(String(claimable._id), context, { db: broken });
  await efr.retry(broken, efr.scopeOf(context));
  assert.equal(registers().length, 0, 'nothing is registered on a failed lookup');
  const untouched = await db.collection('sales').findOne({ _id: claimable._id });
  assert.equal(untouched.origin_installation, undefined, 'and nothing is claimed');
  assert.equal(untouched.efr, undefined);
});

test('an unstamped sale with another known till in its bill number is not claimed', async () => {
  const context = newScope();
  const scope = await enable(context);
  // OTHR is known as a till of this branch from its stamped sales.
  await insertSale(context, { sales_id: 'INV-OTHR-000001', origin_installation: 'OTHR' });
  const theirs = await insertSale(context, { sales_id: 'INV-OTHR-000002' });
  const legacy = await insertSale(context, { sales_id: 'INV-000003' });
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(registers().length, 1, 'only the legacy sale is claimed');
  assert.equal((await db.collection('sales').findOne({ _id: theirs._id })).efr, undefined);
  assert.ok((await db.collection('sales').findOne({ _id: legacy._id })).efr);
  efrState.calls = [];
  await efr.afterSaleSaved(String(theirs._id), context, { db });
  assert.equal(registers().length, 0, 'nor by its own save hook');
});

test('a sale this till wrote while its code was unreadable is stamped and registered later', async () => {
  const context = newScope();
  const scope = await enable(context, { claim_unstamped: false });
  const { noteUnresolved } = require('../src/utils/installation-tag');
  const sale = await insertSale(context, { sales_id: 'INV-000009', origin_unresolved: true });
  await noteUnresolved(db, sale._id);
  efrState.calls = [];
  await efr.retry(db, scope);
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.origin_installation, await installationTag(db));
  assert.equal(stored.origin_unresolved, undefined);
  assert.equal(stored.efr.status, 'registered');
  assert.equal(await db.collection('installation_unresolved').countDocuments({}), 0);
});

test('a published result keeps a change mark set while the EFR was answering', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context);
  // Changed on another till while this registration was being sent.
  efrState.whileAnswering = () =>
    db.collection('sales').updateOne({ _id: sale._id }, { $set: { 'efr.dirty': 'edit' } });
  const outcome = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(outcome.status, 'registered');
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.status, 'registered');
  assert.equal(stored.efr.dirty, 'edit', 'the sweep still takes the change up');
});

test('DE: an order deleted on another till before it was paid is aborted here', async () => {
  const context = newScope();
  const scope = await enable(context, { country: 'DE' });
  const mine = await installationTag(db);
  const order = await insertSale(context, {
    sale_process: 'KOT',
    payment_status: 'Unpaid',
    origin_installation: mine,
  });
  await efr.afterSaleSaved(String(order._id), context, { db });
  const tid = String(efrState.tid);
  const gone = await db.collection('sales').findOne({ _id: order._id });
  await db.collection('sales').deleteOne({ _id: order._id });
  await db
    .collection('recycle_bin')
    .insertOne({ ...gone, document_name: 'sales', updated_date: new Date() });
  efrState.calls = [];
  await efr.retry(db, scope);
  assert.equal(registers().length, 1);
  assert.equal(registers()[0].body.Tra.ESR.TID, tid);
});

test('a pay-in is reversed by its entry reference, also when the EFR was switched off since', async () => {
  const context = newScope();
  const scope = await enable(context, { country: 'HU' });
  const cashIn = await efr.recordEvent(
    context,
    { type: 'cash_in', amount: 20, reference: 'reg1:entry1:in' },
    { db }
  );
  assert.equal(cashIn.status, 'registered');
  await efr.writeSettings(db, scope, { enabled: false });
  efrState.calls = [];
  const queued = await efr.recordEvent(
    context,
    { type: 'cash_out', amount: 20, reverses: '', reversesReference: 'reg1:entry1:in' },
    { db }
  );
  assert.equal(queued.status, 'pending', 'queued while off');
  assert.equal(registers().length, 0, 'and not sent');
  assert.equal(
    await efr.recordEvent(context, { type: 'cash_out', amount: 5 }, { db }),
    null,
    'nothing else is recorded while off'
  );
  await efr.writeSettings(db, scope, { enabled: true });
  await efr.retry(db, scope);
  assert.deepEqual(
    registers().map((call) => call.body.Tra.ESR.T),
    ['-20.00']
  );
});

test('a sale never journaled is queued as it was before its return', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context);
  const row = await efr.beforeSaleReturned(String(sale._id), context, { db });
  assert.equal(row.kind, 'sale');
  assert.equal(row.state, 'pending');
  efrState.calls = [];
  // A second call (or the save hook) finds the registration and queues nothing new.
  assert.equal(await efr.beforeSaleReturned(String(sale._id), context, { db }), null);
  await efr.retry(db, efr.scopeOf(context));
  assert.equal(registers().length, 1);
});

test('a sale captured before its refund is registered as it was, even when the queue is late', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context);
  // The queue is busy: the hook returns at once, the copy is already kept.
  await efr.beforeSaleReturned(String(sale._id), context, { db, budgetMs: 0 });
  assert.ok(await db.collection('efr_captures').findOne({ _id: String(sale._id) }));
  // The refund changes the sale before the queued work reads it.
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
  await efr.retry(db, efr.scopeOf(context));
  const sent = registers().filter((call) => !call.body.Tra.ESR.Void);
  assert.equal(sent[0].body.Tra.ESR.T, '3.50', 'the receipt the customer holds');
  assert.equal(await db.collection('efr_captures').countDocuments({ _id: String(sale._id) }), 0);
});

test('nothing is captured before a refund while the EFR is off', async () => {
  const context = newScope();
  const sale = await insertSale(context);
  assert.equal(await efr.beforeSaleReturned(String(sale._id), context, { db }), null);
  assert.equal(await db.collection('efr_captures').countDocuments({ _id: String(sale._id) }), 0);
});

test('BE: a return is sent under the refunding operator, logged in first', async () => {
  const context = newScope();
  await enable(context, {
    country: 'BE',
    operator_tins: 'Anna=12345678901\nBen=10987654321',
  });
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const returnObjId = new ObjectId();
  const entry = {
    returnObjId,
    returnId: 'RFS1',
    returnValue: [
      { item_name: 'Tea', item_quantity: 1, item_price: 3.5, tax: 10, total_amount: 3.5 },
    ],
    itemsTotalAmount: 3.5,
    roundOff: 0,
  };
  await db.collection('sales').updateOne(
    { _id: sale._id },
    {
      $push: {
        items_return: { returnArray: entry },
        return_refund_transactions: {
          return_obj_id: returnObjId,
          return_id: 'RFS1',
          created_by: 'u-ben',
          created_by_name: 'Ben',
        },
      },
    }
  );
  efrState.calls = [];
  await efr.afterSaleReturned(String(sale._id), context, { db });
  const sent = registers().map((call) => [
    call.body.Tra.ESR.NFS || 'return',
    call.body.Tra.ESR.OprN,
  ]);
  assert.deepEqual(sent, [
    ['LOGIN', 'Ben'],
    ['return', 'Ben'],
  ]);
});

test('a refund is matched to its operator by its object id, not a shared display id', () => {
  const journal = require('../src/services/efr-fiscal-journal');
  const a = new ObjectId();
  const b = new ObjectId();
  const sale = {
    return_refund_transactions: [
      { return_obj_id: a, return_id: 'R-1', created_by: 'u-a', created_by_name: 'Anna' },
      { return_obj_id: b, return_id: 'R-1', created_by: 'u-b', created_by_name: 'Ben' },
    ],
  };
  assert.equal(journal.returnActor(sale, { returnObjId: b, returnId: 'R-1' }).name, 'Ben');
  assert.equal(journal.returnActor(sale, { returnId: 'R-1' }), null, 'ambiguous: nobody');
});

test('a print counts against the registration that was printed', async () => {
  const context = newScope();
  await enable(context, { country: 'FR' });
  const sale = await insertSale(context);
  const anna = { id: 'u1', name: 'Anna' };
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
  const corrected = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.notEqual(first.journal_id, corrected.journal_id);
  efrState.calls = [];
  // A late answer about the old receipt does not use up the new one's first print.
  const old = await efr.reprint(String(sale._id), context, anna, {
    db,
    requestId: 'rp-old-00001',
    printedId: first.journal_id,
  });
  assert.equal(old.first_print, true);
  assert.equal(old.journal_id, first.journal_id);
  const current = await efr.reprint(String(sale._id), context, anna, {
    db,
    requestId: 'rp-new-00001',
    printedId: corrected.journal_id,
  });
  assert.equal(current.first_print, true);
  assert.equal(registers().length, 0);
  // A duplicate of the old receipt is not reused for a second print of the new one.
  await efr.reprint(String(sale._id), context, anna, {
    db,
    requestId: 'rp-old-00002',
    printedId: first.journal_id,
  });
  await efr.reprint(String(sale._id), context, anna, {
    db,
    requestId: 'rp-new-00002',
    printedId: corrected.journal_id,
  });
  assert.equal(registers().length, 2);
});

test('a drain stops before the next request once the shop may no longer send', async () => {
  const context = newScope();
  await enable(context);
  efrState.mode = 'down';
  await efr.afterSaleSaved(String((await insertSale(context))._id), context, { db });
  efrState.mode = 'ok';
  efrState.calls = [];
  const journal = require('../src/services/efr-fiscal-journal');
  const { createEfrClient } = require('../src/services/efr-client');
  const touched = await journal.drain(db, efr.scopeOf(context), createEfrClient({ url }), {
    mayContinue: () => false,
  });
  assert.equal(touched.length, 0);
  assert.equal(registers().length, 0);
});

test('a cash reversal goes only to the register that recorded the movement', async () => {
  const context = newScope();
  const scope = await enable(context, { country: 'HU' });
  const cashIn = await efr.recordEvent(
    context,
    { type: 'cash_in', amount: 20, reference: 'reg2:e1:in' },
    { db }
  );
  assert.equal(cashIn.status, 'registered');
  assert.deepEqual(await efr.canReverseCash(context, { reverses: cashIn.journal_id }, { db }), {
    ok: true,
  });
  // Registered on another till: its journal id is not in this one.
  assert.equal(
    (await efr.canReverseCash(context, { reverses: 'not-in-this-journal' }, { db })).ok,
    false
  );
  await efr.writeSettings(db, scope, { tt: '9' });
  assert.equal(
    (await efr.canReverseCash(context, { reverses: cashIn.journal_id }, { db })).ok,
    false,
    'the branch points at another terminal now'
  );
  efrState.calls = [];
  const reversal = await efr.recordEvent(
    context,
    { type: 'cash_out', amount: 20, reverses: cashIn.journal_id },
    { db }
  );
  assert.equal(reversal, null);
  assert.equal(registers().length, 0);
});

test('a start reserved by a cancelled abort is free for the paying receipt', async () => {
  const context = newScope();
  await enable(context, { country: 'DE' });
  const order = await insertSale(context, { sale_process: 'KOT', payment_status: 'Unpaid' });
  await efr.afterSaleSaved(String(order._id), context, { db });
  const tid = String(efrState.tid);
  await efr.beforeSalesDeleted([order], context, { db });
  // The deletion failed and the stop came halfway through dropping its abort.
  await db
    .collection('efr_journal')
    .updateOne(
      { sale_id: String(order._id), label: 'abort' },
      { $set: { state: 'cancelled' }, $unset: { held: '' } }
    );
  await db
    .collection('sales')
    .updateOne({ _id: order._id }, { $set: { sale_process: 'Add', payment_status: 'Paid' } });
  efrState.calls = [];
  await efr.afterSaleSaved(String(order._id), context, { db });
  const sent = registers();
  assert.equal(sent.length, 1, 'no new TraS');
  assert.equal(sent[0].body.Tra.ESR.TID, tid);
});

test('stamping an unresolved sale from before the switch does not make it a new receipt', async () => {
  const context = newScope();
  const { noteUnresolved } = require('../src/utils/installation-tag');
  const long = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const sale = await insertSale(context, {
    _id: ObjectId.createFromTime(Math.floor(long.getTime() / 1000)),
    sales_id: 'INV-000042',
    origin_unresolved: true,
    updated_date: long,
  });
  await noteUnresolved(db, sale._id);
  const scope = await enable(context, { claim_unstamped: false });
  efrState.calls = [];
  await efr.retry(db, scope);
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.origin_installation, await installationTag(db), 'stamped');
  assert.equal(stored.efr, undefined, 'but not registered');
  assert.equal(registers().length, 0);
});

test('a note whose sale is still being written is kept; an old orphan is dropped', async () => {
  const context = newScope();
  const scope = await enable(context);
  const fresh = new ObjectId();
  const orphan = new ObjectId();
  await db.collection('installation_unresolved').insertMany([
    { _id: String(fresh), created_at: new Date() },
    { _id: String(orphan), created_at: new Date(Date.now() - 2 * 60 * 60 * 1000) },
  ]);
  await efr.retry(db, scope);
  assert.ok(await db.collection('installation_unresolved').findOne({ _id: String(fresh) }));
  assert.equal(
    await db.collection('installation_unresolved').findOne({ _id: String(orphan) }),
    null
  );
  await db.collection('installation_unresolved').deleteMany({});
});

test('an invoice payment of part of the open balance registers just that part, by its method', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context, {
    payment_status: 'Unpaid',
    sales_total: 10,
    items: [
      { name: 'Tea', item_quantity: 1, item_price: 10, tax: 10, tax_type: 'inclusive', total: 10 },
    ],
  });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  await db
    .collection('sales')
    .updateOne(
      { _id: sale._id },
      { $set: { payment_status: 'Partialy Paid', partial_balance: 4, payment_pending: 6 } }
    );
  await efr.afterSaleSaved(String(sale._id), context, { db, paymentMethod: 'Bank transfer' });
  const pays = () =>
    efrState.calls.filter((call) => call.body?.Tra?.ESR?.NFS === 'PAY').map((c) => c.body.Tra.ESR);
  assert.deepEqual(
    pays()[0].PayA.map((row) => [row.PayG, row.Dsc, row.Amt]),
    [
      ['creditcard', 'Bank transfer', '4.00'],
      ['open', 'Open balance', '-4.00'],
    ]
  );
  await db
    .collection('sales')
    .updateOne(
      { _id: sale._id },
      { $set: { payment_status: 'Paid', partial_balance: 10, payment_pending: 0 } }
    );
  await efr.afterSaleSaved(String(sale._id), context, { db, paymentMethod: 'Cash' });
  assert.equal(pays().length, 2);
  assert.deepEqual(
    pays()[1].PayA.map((row) => [row.PayG, row.Amt]),
    [
      ['cash', '6.00'],
      ['open', '-6.00'],
    ]
  );
});

test('a payment waits for its receipt, and is dropped if the receipt was refused', async () => {
  const context = newScope();
  await enable(context);
  efrState.mode = 'bad';
  const sale = await insertSale(context, { payment_status: 'Unpaid' });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  efrState.mode = 'ok';
  const before = efrState.calls.length;
  await db.collection('sales').updateOne({ _id: sale._id }, { $set: { payment_status: 'Paid' } });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const pays = efrState.calls.slice(before).filter((c) => c.body?.Tra?.ESR?.NFS === 'PAY');
  assert.equal(pays.length, 0, 'no payment against a receipt that is not on record');
});

test('country AUTO follows the EFR; a fixed country that differs is reported', async () => {
  const context = newScope();
  const scope = efr.scopeOf(context);
  efrState.country = 'DE';
  const saved = await efr.writeSettings(db, scope, {
    enabled: true,
    url,
    tl: '001',
    tt: '1',
    country: 'auto',
  });
  assert.equal(saved.country_choice, 'AUTO');
  assert.equal(saved.country, 'DE');
  assert.equal((await efr.readSettings(db, scope)).country, 'DE');
  let status = await efr.status(db, scope);
  assert.equal(status.country, 'DE');
  assert.equal(status.country_choice, 'AUTO');
  assert.equal(status.country_mismatch, false);
  // Saving another field keeps AUTO.
  await efr.writeSettings(db, scope, { tt: '2' });
  assert.equal((await efr.readSettings(db, scope)).country_choice, 'AUTO');
  // A journal-only EFR: ZZ, generic rules.
  efrState.country = 'ZZ';
  status = await efr.status(db, scope);
  assert.equal(status.country, 'ZZ');
  assert.equal(status.profile.start_transaction, false);
  // Fixed to AT while the EFR is a DE build: reported, never silently changed.
  efrState.country = 'DE';
  await efr.writeSettings(db, scope, { country: 'AT' });
  status = await efr.status(db, scope);
  assert.equal(status.country, 'AT');
  assert.equal(status.efr_country, 'DE');
  assert.equal(status.country_mismatch, true);
  await assert.rejects(efr.writeSettings(db, scope, { country: 'XX' }), /Unknown EFR country/);
});

test('the receipt header is sent only when asked to, and a refused section is reported', async () => {
  const context = newScope();
  const scope = efr.scopeOf(context);
  await enable(context, { country: 'AT' });
  const cfgCalls = () => efrState.calls.filter((call) => call.path.startsWith('/cfg'));
  assert.equal(cfgCalls().length, 0, 'off by default');
  await efr.writeSettings(db, scope, { send_config: true });
  assert.equal(cfgCalls().length, 1);
  assert.equal(cfgCalls()[0].body.Cfg.Loc.TL, '001');
  assert.equal(cfgCalls()[0].body.Cfg.Trm.SW, 'Posnic');
  let status = await efr.status(db, scope);
  assert.equal(status.config.ok, true);
  efrState.cfgRefuse = true;
  await efr.writeSettings(db, scope, { send_config: true });
  status = await efr.status(db, scope);
  assert.equal(status.config.ok, false);
  assert.deepEqual(status.config.errors, ['e-#INVALID Cmp']);
  // Once per start: a retry does not send it again.
  const count = cfgCalls().length;
  await efr.retry(db, scope);
  assert.equal(cfgCalls().length, count);
});

test('training operators and DE input devices reach the receipt', async () => {
  const context = newScope();
  await enable(context, { training_operators: 'Anna, anna , Ben' });
  const scope = efr.scopeOf(context);
  assert.deepEqual((await efr.readSettings(db, scope)).training_operators, ['Anna', 'Ben']);
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const last = () => registers()[registers().length - 1].body.Tra.ESR;
  assert.equal(last().Test, '1');

  const de = newScope();
  await db.collection('handsets').insertOne({
    device_id: 'HH-1',
    branch_id: new ObjectId(de.branchId),
    model: 'Pixel',
    platform: 'android',
    app: 'captain',
    app_version: '2.0',
  });
  await enable(de, { country: 'DE', send_config: true, company_number: '12/345' });
  const cfg = efrState.calls.filter((call) => call.path.startsWith('/cfg')).pop().body.Cfg;
  assert.equal(cfg.Cmp.TIN, '12/345');
  assert.deepEqual(
    cfg.Dev.map((dev) => dev.Id),
    ['HH-1']
  );
  const handheld = await insertSale(de, { client: { device_id: 'HH-1' } });
  await efr.afterSaleSaved(String(handheld._id), de, { db });
  assert.equal(last().PosA[0].Dev, 'HH-1');
});

test('an AUTO country counts only for the EFR address that reported it', async () => {
  const context = newScope();
  const scope = efr.scopeOf(context);
  efrState.country = 'AT';
  await efr.writeSettings(db, scope, { enabled: true, url, tl: '001', tt: '1', country: 'auto' });
  assert.equal((await efr.readSettings(db, scope)).country, 'AT');
  // Another EFR that does not answer: AT is not assumed for it.
  await efr.writeSettings(db, scope, { url: 'http://127.0.0.1:9' });
  assert.equal((await efr.readSettings(db, scope)).country, '');
  // A late answer about the previous address does not come back.
  const stale = await efr.readSettings(db, scope);
  await db
    .collection('efr_settings')
    .updateOne({ license: scope.license, branch_id: scope.branchId }, { $set: { url } });
  await db
    .collection('efr_settings')
    .updateOne({ license: scope.license, branch_id: scope.branchId }, { $set: { url: stale.url } });
  assert.equal((await efr.readSettings(db, scope)).country, '');
  // Back at the first address: its own detection counts again.
  await efr.writeSettings(db, scope, { url });
  assert.equal((await efr.readSettings(db, scope)).country, 'AT');
});

test('a marked return keeps an edit set on the stored sale since it was read', async () => {
  const context = newScope();
  await enable(context, { country: 'HU' });
  const sale = await insertSale(context);
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const read = await db.collection('sales').findOne({ _id: sale._id });
  // Another writer marks an edit after the read.
  await db
    .collection('sales')
    .updateOne({ _id: sale._id }, { $set: { 'efr.dirty': 'edit', 'efr.dirty_rev': 'r-edit' } });
  const flagged = await efr.__test.flagForOrigin(db, read, 'return');
  assert.equal(flagged.dirty, 'edit');
  const stored = await db.collection('sales').findOne({ _id: sale._id });
  assert.equal(stored.efr.dirty, 'edit');
  assert.notEqual(stored.efr.dirty_rev, 'r-edit', 'a new revision covers both changes');
});

test('a PAY row written before a stop moves progress by what it registered', async () => {
  const context = newScope();
  await enable(context);
  const scope = efr.scopeOf(context);
  const sale = await insertSale(context, {
    payment_status: 'Unpaid',
    sales_total: 20,
    items: [
      { name: 'Tea', item_quantity: 1, item_price: 20, tax: 10, tax_type: 'inclusive', total: 20 },
    ],
  });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const reg = await journal.activeRegistration(db, scope, String(sale._id));
  // A €10 payment was journaled, then the process stopped before its progress.
  await db.collection('efr_journal').insertOne({
    _id: `${reg._id}-pay-0`,
    license: scope.license,
    branch_id: scope.branchId,
    kind: 'payment',
    sale_id: String(sale._id),
    depends_on: reg._id,
    state: 'pending',
    order: 999999,
    created_at: new Date(),
    body: {
      Tra: {
        ESR: {
          NFS: 'PAY',
          PayA: [
            { _: 'Pay', Dsc: 'Cash', PayG: 'cash', Amt: '10.00' },
            { _: 'Pay', Dsc: 'Open balance', PayG: 'open', Amt: '-10.00' },
          ],
        },
      },
    },
  });
  // The sale is paid in full by now: €10 more than the row holds.
  await db
    .collection('sales')
    .updateOne(
      { _id: sale._id },
      { $set: { payment_status: 'Paid', partial_balance: 20, payment_pending: 0 } }
    );
  await efr.afterSaleSaved(String(sale._id), context, { db, paymentMethod: 'Cash' });
  const after = await journal.activeRegistration(db, scope, String(sale._id));
  assert.equal(after.settled_minor, 2000);
  const rows = await db
    .collection('efr_journal')
    .find({ kind: 'payment', sale_id: String(sale._id) })
    .toArray();
  assert.equal(rows.length, 2, 'the existing row, and one for the remainder');
  const rest = rows.find((row) => row._id !== `${reg._id}-pay-0`);
  assert.equal(rest.settled_amount, 1000);
});

test('two invoice payments saved at once are each registered with their own method', async () => {
  const context = newScope();
  await enable(context);
  const sale = await insertSale(context, {
    payment_status: 'Unpaid',
    sales_total: 10,
    items: [
      { name: 'Tea', item_quantity: 1, item_price: 10, tax: 10, tax_type: 'inclusive', total: 10 },
    ],
  });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  // Both payments are on the sale before the first hook reads it.
  await db.collection('sales').updateOne(
    { _id: sale._id },
    {
      $set: { payment_status: 'Paid', partial_balance: 10, payment_pending: 0 },
      $push: {
        efr_pay_intents: {
          $each: [
            { amount: 4, method: 'Bank transfer', pending_before: 10 },
            { amount: 6, method: 'Cash', pending_before: 6 },
          ],
        },
      },
    }
  );
  await efr.afterSaleSaved(String(sale._id), context, { db, paymentMethod: 'Bank transfer' });
  await efr.afterSaleSaved(String(sale._id), context, { db, paymentMethod: 'Cash' });
  const pays = efrState.calls
    .filter((call) => call.body?.Tra?.ESR?.NFS === 'PAY')
    .map((call) => call.body.Tra.ESR.PayA.map((row) => [row.PayG, row.Dsc, row.Amt]));
  assert.deepEqual(pays, [
    [
      ['creditcard', 'Bank transfer', '4.00'],
      ['cash', 'Cash', '6.00'],
      ['open', 'Open balance', '-10.00'],
    ],
  ]);
});

test('a corrected sale keeps the payments its PAY rows registered open', async () => {
  const context = newScope();
  await enable(context);
  const scope = efr.scopeOf(context);
  const tea = {
    name: 'Tea',
    item_quantity: 1,
    item_price: 10,
    tax: 10,
    tax_type: 'inclusive',
    total: 10,
  };
  const sale = await insertSale(context, {
    payment_status: 'Unpaid',
    sales_total: 10,
    items: [tea],
  });
  await efr.afterSaleSaved(String(sale._id), context, { db });
  await db
    .collection('sales')
    .updateOne(
      { _id: sale._id },
      { $set: { payment_status: 'Partialy Paid', partial_balance: 4, payment_pending: 6 } }
    );
  await efr.afterSaleSaved(String(sale._id), context, { db, paymentMethod: 'Cash' });
  // Another article: a correction of the receipt.
  await db.collection('sales').updateOne(
    { _id: sale._id },
    {
      $set: {
        sales_total: 15,
        payment_pending: 11,
        items: [tea, { ...tea, name: 'Cake', item_price: 5, total: 5 }],
      },
    }
  );
  await efr.afterSaleSaved(String(sale._id), context, { db });
  const replacement = await journal.activeRegistration(db, scope, String(sale._id));
  const pay = replacement.body.Tra.ESR.PayA;
  const open = pay.filter((row) => row.PayG === 'open').map((row) => row.Amt);
  assert.deepEqual(open, ['15.00'], 'the €4 paid by PAY stays open in the replacement');
  assert.equal(pay.filter((row) => row.PayG === 'cash').length, 0);
  assert.equal(replacement.settled_minor, 400);
});

test('a print of a registration that was rejected since is accepted and records nothing', async () => {
  const context = newScope();
  await enable(context, { country: 'FR' });
  const sale = await insertSale(context);
  efrState.mode = 'bad';
  const first = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.equal(first.status, 'rejected');
  efrState.mode = 'ok';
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
  const second = await efr.afterSaleSaved(String(sale._id), context, { db });
  assert.notEqual(second.journal_id, first.journal_id);
  const before = efrState.calls.length;
  const late = await efr.reprint(String(sale._id), context, null, {
    db,
    printedId: first.journal_id,
  });
  assert.deepEqual(late, { stale_print: true });
  assert.equal(efrState.calls.length, before, 'nothing sent');
  // The standing registration's own first print is still to come.
  const own = await efr.reprint(String(sale._id), context, null, {
    db,
    printedId: second.journal_id,
  });
  assert.equal(own.first_print, true);
});

test('a handheld paired after the last Cfg is not Pos.Dev until the EFR knows it', async () => {
  const de = newScope();
  const scope = efr.scopeOf(de);
  await db.collection('handsets').insertOne({
    device_id: 'HH-7',
    branch_id: new ObjectId(de.branchId),
  });
  await enable(de, { country: 'DE', send_config: true });
  await db.collection('handsets').insertOne({
    device_id: 'HH-8',
    branch_id: new ObjectId(de.branchId),
  });
  const last = () => registers()[registers().length - 1].body.Tra.ESR;
  const cfgCalls = () => efrState.calls.filter((call) => call.path.startsWith('/cfg'));
  const sent = cfgCalls().length;
  const eight = await insertSale(de, { client: { device_id: 'HH-8' } });
  const prepared = await db.collection('efr_settings').findOne({ branch_id: scope.branchId });
  assert.deepEqual(prepared.config_result.devices, ['HH-7']);
  // The retry sees the new handheld and sends Cfg again before the receipt.
  await efr.retry(db, scope);
  assert.equal(cfgCalls().length, sent + 1);
  assert.deepEqual(
    cfgCalls()
      .pop()
      .body.Cfg.Dev.map((dev) => dev.Id),
    ['HH-7', 'HH-8']
  );
  await efr.afterSaleSaved(String(eight._id), de, { db });
  assert.equal(last().PosA[0].Dev, 'HH-8');
});

test('a failed Cfg attempt before sending is tried again on the next retry', async () => {
  const context = newScope();
  const scope = efr.scopeOf(context);
  await enable(context, { country: 'AT' });
  const settings = await efr.readSettings(db, scope);
  const broken = {
    collection(name) {
      if (name === 'handsets') {
        throw new Error('handsets unreadable');
      }
      return db.collection(name);
    },
  };
  await assert.rejects(
    efr.__test.sendConfig(broken, scope, { ...settings, send_config: true }),
    /handsets unreadable/
  );
  const record = await efr.__test.sendConfig(db, scope, { ...settings, send_config: true });
  assert.equal(record.ok, true, 'a real attempt, not a cached nothing');
});
