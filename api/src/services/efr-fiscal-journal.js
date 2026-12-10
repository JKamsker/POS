'use strict';

/*
 * THE EFR JOURNAL: WHICH RECEIPTS HAVE TO REACH THE FISCAL REGISTER, AND DID.
 *
 * The EFR's rule is that a transaction is "in both systems, or none of them"
 * (docs.efsta.eu/efr/api/rule-set, Restart Handling). Posnic commits the sale
 * first - stock, payment and the bill number are already real by then - so
 * this journal is what keeps the second half of that promise:
 *
 *   1. Every completed sale gets one journal row holding the exact body to
 *      register. It is written BEFORE the request, so a crash between the two
 *      leaves a row that says "send me".
 *   2. The first send is POST /register. Every later one is POST /restart with
 *      the same body: if the EFR already has it, it answers #DUPLICATE with the
 *      stored result, so the receipt is never registered twice.
 *   3. Rows are sent in the order they were written and draining stops at the
 *      first one the EFR cannot take now (NO, or no answer). A receipt never
 *      overtakes an earlier one.
 *   4. BAD means the data itself is refused. The row is marked rejected with
 *      the EFR's message and draining moves on - retrying the same body cannot
 *      succeed, and holding every later receipt back for it would stop the shop
 *      from fiscalizing anything.
 *
 * A sale that is changed after registration is voided and registered again;
 * a deleted sale is voided. A void depends on its registration: it is sent
 * only once the original is registered, and skipped if the original was
 * rejected (there is nothing to cancel).
 *
 * Local-only data (api/src/sync/collections.json): the journal belongs to the
 * installation that talks to this EFR. The outcome is copied onto the sale as
 * `efr`, and that travels with normal sales sync.
 */

const { ObjectId } = require('mongodb');
const { buildSaleTransaction, buildVoidTransaction } = require('./efr-receipt');
const { RC } = require('./efr-client');

const COLLECTION = 'efr_journal';

const STATE = Object.freeze({
  PENDING: 'pending',
  REGISTERED: 'registered',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
});

function scopeFilter(scope) {
  return { license: String(scope.license), branch_id: String(scope.branchId) };
}

function collection(db) {
  return db.collection(COLLECTION);
}

async function ensureIndexes(db) {
  await collection(db).createIndex({ license: 1, branch_id: 1, state: 1, order: 1 });
  await collection(db).createIndex({ license: 1, branch_id: 1, sale_id: 1, kind: 1, order: -1 });
}

/* The registration currently standing for a sale: the newest sale row that
   has not been voided and was not refused. */
async function activeRegistration(db, scope, saleId) {
  return collection(db).findOne(
    {
      ...scopeFilter(scope),
      sale_id: String(saleId),
      kind: 'sale',
      voided_by: { $exists: false },
      state: { $in: [STATE.PENDING, STATE.REGISTERED] },
    },
    { sort: { order: -1 } }
  );
}

async function insertRow(db, scope, row) {
  const doc = {
    _id: new ObjectId().toHexString(),
    order: new ObjectId(),
    ...scopeFilter(scope),
    state: STATE.PENDING,
    attempts: 0,
    created_at: new Date(),
    ...row,
  };
  await collection(db).insertOne(doc);
  return doc;
}

async function queueVoidOf(db, scope, registration, reason) {
  const row = await insertRow(db, scope, {
    kind: 'void',
    sale_id: registration.sale_id,
    sale_number: registration.sale_number,
    depends_on: registration._id,
    reason: reason || '',
  });
  await collection(db).updateOne({ _id: registration._id }, { $set: { voided_by: row._id } });
  return row;
}

/**
 * Queue a completed sale. Idempotent: the same content is queued once; changed
 * content voids the earlier registration and queues the new one.
 *
 * @returns {Promise<object>} the journal row standing for this sale
 */
async function queueSale(db, scope, sale, settings, { now = new Date() } = {}) {
  const saleId = String(sale._id);
  const { body, digest } = buildSaleTransaction(sale, settings, { now });
  const current = await activeRegistration(db, scope, saleId);
  if (current && current.digest === digest) {
    return current;
  }
  if (current) {
    await queueVoidOf(db, scope, current, 'Sale corrected');
  }
  return insertRow(db, scope, {
    kind: 'sale',
    sale_id: saleId,
    sale_number: String(sale.sales_id || ''),
    digest,
    body,
  });
}

/**
 * Queue the void of a sale that is being deleted. Nothing to do when the sale
 * was never registered or was refused.
 */
async function queueVoid(db, scope, saleId, { reason = 'Sale deleted' } = {}) {
  const current = await activeRegistration(db, scope, saleId);
  if (!current) {
    return null;
  }
  return queueVoidOf(db, scope, current, reason);
}

/* What the sale document keeps of its fiscal registration. */
function saleSnapshot(row) {
  const result = row.result || {};
  const snapshot = {
    status: row.state,
    journal_id: row._id,
    attempts: row.attempts || 0,
    updated_at: row.updated_at || row.created_at,
  };
  if (row.state === STATE.REGISTERED) {
    Object.assign(snapshot, {
      fn: result.fn || '',
      tn: result.tn || '',
      date: result.date || '',
      tl: row.body?.Tra?.ESR?.TL || '',
      tt: row.body?.Tra?.ESR?.TT || '',
      code: result.fis?.code || '',
      tags: result.fis?.tags || [],
      duplicate: result.errorCode === '#DUPLICATE',
    });
  }
  if (row.state === STATE.PENDING || row.state === STATE.REJECTED) {
    Object.assign(snapshot, {
      error_code: result.errorCode || '',
      message: result.userMessage || (result.warnings || [])[0] || '',
    });
  }
  return snapshot;
}

async function settle(db, row, update) {
  const set = { ...update, updated_at: new Date() };
  await collection(db).updateOne({ _id: row._id }, { $set: set });
  return { ...row, ...set };
}

/**
 * Send everything that is waiting, oldest first, until the EFR cannot take
 * more. Returns the rows whose state changed or was attempted, in order.
 *
 * @param {object} client an efr-client
 */
async function drain(db, scope, client, { now = () => new Date(), limit = 200 } = {}) {
  const pending = await collection(db)
    .find({ ...scopeFilter(scope), state: STATE.PENDING })
    .sort({ order: 1 })
    .limit(limit)
    .toArray();
  const touched = [];
  for (const row of pending) {
    let body = row.body;
    if (row.kind === 'void') {
      const original = await collection(db).findOne({ _id: row.depends_on });
      if (!original || original.state === STATE.REJECTED || original.state === STATE.CANCELLED) {
        touched.push(await settle(db, row, { state: STATE.CANCELLED }));
        continue;
      }
      if (original.state !== STATE.REGISTERED) {
        // Its registration is still waiting; order says stop here.
        break;
      }
      if (!body) {
        body = buildVoidTransaction(
          original.body,
          {
            fn: original.result?.fn,
            tn: original.result?.tn,
            date: original.body?.Tra?.ESR?.D,
            tl: original.body?.Tra?.ESR?.TL,
            tt: original.body?.Tra?.ESR?.TT,
          },
          { now: now(), reason: row.reason }
        );
        // Stored before sending, so a retry resends the very same void.
        await collection(db).updateOne({ _id: row._id }, { $set: { body } });
      }
    }

    // Count the attempt before sending: after a crash the next try must be /restart.
    await collection(db).updateOne(
      { _id: row._id },
      { $inc: { attempts: 1 }, $set: { last_attempt_at: new Date() } }
    );
    const result = row.attempts > 0 ? await client.restart(body) : await client.register(body);
    const attempts = (row.attempts || 0) + 1;

    if (result.rc === RC.OK) {
      touched.push(
        await settle(db, { ...row, body }, { state: STATE.REGISTERED, result, attempts })
      );
      continue;
    }
    if (result.rc === RC.BAD) {
      touched.push(await settle(db, { ...row, body }, { state: STATE.REJECTED, result, attempts }));
      continue;
    }
    // NO or no answer: keep it, and keep everything after it waiting too.
    touched.push(await settle(db, { ...row, body }, { result, attempts }));
    break;
  }
  return touched;
}

async function pendingCount(db, scope) {
  return collection(db).countDocuments({ ...scopeFilter(scope), state: STATE.PENDING });
}

async function recent(db, scope, { limit = 50 } = {}) {
  return collection(db)
    .find(scopeFilter(scope), { projection: { body: 0 } })
    .sort({ order: -1 })
    .limit(limit)
    .toArray();
}

module.exports = {
  COLLECTION,
  STATE,
  ensureIndexes,
  queueSale,
  queueVoid,
  drain,
  saleSnapshot,
  pendingCount,
  recent,
  activeRegistration,
};
