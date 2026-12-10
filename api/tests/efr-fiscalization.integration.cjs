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
