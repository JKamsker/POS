'use strict';

/*
 * THE EFR JOURNAL: WHICH TRANSACTIONS HAVE TO REACH THE FISCAL REGISTER, AND DID.
 *
 * The EFR's rule is that a transaction is "in both systems, or none of them"
 * (docs.efsta.eu/efr/api/rule-set, Restart Handling). Posnic commits the sale
 * first - stock, payment and the bill number are already real by then - so
 * this journal is what keeps the second half of that promise:
 *
 *   1. Every fiscal event gets one journal row holding what to register. It
 *      is written BEFORE the request, so a crash between the two leaves a row
 *      that says "send me".
 *   2. The first send is POST /register. Every later one is POST /restart with
 *      the same body: if the EFR already has it, it answers #DUPLICATE with the
 *      stored result, so nothing is registered twice.
 *   3. Rows are sent in the order they were written and draining stops at the
 *      first one the EFR cannot take now (NO, or no answer). A receipt never
 *      overtakes an earlier one.
 *   4. BAD means the data itself is refused. The row is marked rejected with
 *      the EFR's message and draining moves on - retrying the same body cannot
 *      succeed, and holding every later receipt back for it would stop the shop
 *      from fiscalizing anything.
 *
 * Kinds of rows:
 *
 *   sale     a finished sale (body built when queued)
 *   void     cancels a registered sale (corrected or deleted)
 *   return   returns some lines of a registered sale
 *   reprint  a registered duplicate of a receipt (FR, SE)
 *   start    the German TSE start of an order still being served (TraS)
 *   event    everything without a reference: opening balance, pay-in/out,
 *            Z/X report, operator login/logout, zero receipt
 *
 * void, return and reprint reference the original's fiscal number, which
 * only exists once it is registered: they are built at send time, wait while
 * the original waits, and are dropped if the original was refused.
 *
 * GERMANY (TSE). Every sale, void, return and cash movement has to be
 * started with TraS; the answer's TID goes into the closing Tra. A sale of a
 * table order reuses the TID of the `start` row written when the order was
 * opened. The TID is stored on the row before the Tra is sent, so a resend
 * repeats the very same transaction.
 *
 * Local-only data (api/src/sync/collections.json): the journal belongs to the
 * installation that talks to this EFR. The outcome is copied onto the sale as
 * `efr`, and that travels with normal sales sync.
 */

const { ObjectId } = require('mongodb');
const receipt = require('./efr-receipt');
const { RC } = require('./efr-client');
const { countryProfile } = require('./efr-countries');

const COLLECTION = 'efr_journal';

const STATE = Object.freeze({
  PENDING: 'pending',
  REGISTERED: 'registered',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
});

/* Kinds that open their own TSE transaction in Germany. */
const STARTED_KINDS = ['sale', 'void', 'return', 'cash'];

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

async function openStart(db, scope, saleId) {
  return collection(db).findOne(
    {
      ...scopeFilter(scope),
      sale_id: String(saleId),
      kind: 'start',
      used_by: { $exists: false },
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

function needsStart(settings, kind) {
  return countryProfile(settings.country).startTransaction && STARTED_KINDS.includes(kind);
}

async function queueVoidOf(db, scope, registration, reason, settings) {
  const row = await insertRow(db, scope, {
    kind: 'void',
    sale_id: registration.sale_id,
    sale_number: registration.sale_number,
    depends_on: registration._id,
    reason: reason || '',
    country: settings.country || '',
    needs_start: needsStart(settings, 'void'),
  });
  await collection(db).updateOne({ _id: registration._id }, { $set: { voided_by: row._id } });
  return row;
}

/**
 * DE: an order is being served (held bill, table order). Its TSE transaction
 * starts now, not when it is paid. Idempotent per sale.
 */
async function queueStart(db, scope, sale, settings) {
  if (!countryProfile(settings.country).startTransaction) {
    return null;
  }
  const existing = await openStart(db, scope, sale._id);
  if (existing) {
    return existing;
  }
  return insertRow(db, scope, {
    kind: 'start',
    sale_id: String(sale._id),
    sale_number: String(sale.sales_id || ''),
    body: receipt.buildStartTransaction(sale, settings),
  });
}

/**
 * Queue a completed sale. Idempotent: the same content is queued once; changed
 * content voids the earlier registration and queues the new one.
 *
 * @returns {Promise<object>} the journal row standing for this sale
 */
async function queueSale(db, scope, sale, settings, { now = new Date() } = {}) {
  const saleId = String(sale._id);
  const { body, digest } = receipt.buildSaleTransaction(sale, settings, { now });
  const current = await activeRegistration(db, scope, saleId);
  if (current && current.digest === digest) {
    return current;
  }
  if (current) {
    await queueVoidOf(db, scope, current, 'Sale corrected', settings);
  }
  const row = {
    kind: 'sale',
    sale_id: saleId,
    sale_number: String(sale.sales_id || ''),
    digest,
    body,
    needs_start: needsStart(settings, 'sale'),
  };
  if (row.needs_start) {
    const start = await openStart(db, scope, saleId);
    if (start) {
      row.start_id = start._id;
      await collection(db).updateOne({ _id: start._id }, { $set: { used_by: 'sale' } });
    }
  }
  return insertRow(db, scope, row);
}

/**
 * Queue the void of a sale that is being deleted. Nothing to do when the sale
 * was never registered or was refused.
 */
async function queueVoid(db, scope, saleId, { reason = 'Sale deleted', settings = {} } = {}) {
  const current = await activeRegistration(db, scope, saleId);
  if (!current) {
    return null;
  }
  return queueVoidOf(db, scope, current, reason, settings);
}

/**
 * Queue the return of some lines of a registered sale. `entry` is the
 * items_return[].returnArray Posnic stored; `sale` the original document.
 */
async function queueReturn(db, scope, sale, entry, settings) {
  const current = await activeRegistration(db, scope, sale._id);
  if (!current) {
    return null;
  }
  const returnId = String(entry.returnObjId || entry.returnId || '');
  const existing = await collection(db).findOne({
    ...scopeFilter(scope),
    kind: 'return',
    return_id: returnId,
  });
  if (existing) {
    return existing;
  }
  return insertRow(db, scope, {
    kind: 'return',
    sale_id: String(sale._id),
    sale_number: String(sale.sales_id || ''),
    return_id: returnId,
    depends_on: current._id,
    // What the return body needs from the sale, frozen now.
    source: {
      sale: {
        _id: String(sale._id),
        user_id: sale.user_id,
        user_name: sale.user_name,
        updated_by_id: sale.updated_by_id,
        payment_mode: sale.payment_mode,
        multi_payment: sale.multi_payment,
        table_number: sale.table_number,
        dine_type: sale.dine_type,
      },
      entry,
      settings,
    },
    needs_start: needsStart(settings, 'return'),
  });
}

/** Queue a registered duplicate of a sale's receipt. */
async function queueReprint(db, scope, saleId, { actor, reason = 'Reprint' } = {}) {
  const current = await activeRegistration(db, scope, saleId);
  if (!current) {
    return null;
  }
  return insertRow(db, scope, {
    kind: 'reprint',
    sale_id: String(saleId),
    sale_number: current.sale_number,
    depends_on: current._id,
    reason,
    actor: actor || null,
  });
}

/** Queue a transaction without reference: cash movement, report, login ... */
async function queueEvent(db, scope, { kind = 'event', label, body, settings }) {
  return insertRow(db, scope, {
    kind,
    label: label || '',
    operator: body?.Tra?.ESR?.Opr || '',
    body,
    needs_start: needsStart(settings || {}, kind),
  });
}

/** The newest login or logout of an operator that was not refused. */
async function lastOperatorEvent(db, scope, operator) {
  return collection(db).findOne(
    {
      ...scopeFilter(scope),
      kind: 'event',
      label: { $in: ['login', 'logout'] },
      operator: String(operator || ''),
      state: { $in: [STATE.PENDING, STATE.REGISTERED] },
    },
    { sort: { order: -1 } }
  );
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
    if (row.tid) {
      snapshot.tid = row.tid;
      snapshot.start = row.body?.Tra?.ESR?.D0 || '';
    }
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

function referenceOf(original) {
  const esr = original.body?.Tra?.ESR || {};
  return {
    fn: original.result?.fn,
    tn: original.result?.tn,
    date: esr.D,
    tl: esr.TL,
    tt: esr.TT,
    code: original.result?.fis?.code,
  };
}

/*
 * Build what a referencing row sends, now that its original is registered.
 * Returns { body } or { stop: true } (original still waiting) or
 * { cancel: true } (nothing to reference).
 */
async function resolveBody(db, row, now) {
  if (!['void', 'return', 'reprint'].includes(row.kind)) {
    return { body: row.body };
  }
  if (row.body) {
    return { body: row.body };
  }
  const original = await collection(db).findOne({ _id: row.depends_on });
  if (!original || original.state === STATE.REJECTED || original.state === STATE.CANCELLED) {
    return { cancel: true };
  }
  if (original.state !== STATE.REGISTERED) {
    return { stop: true };
  }
  const reference = referenceOf(original);
  let body;
  if (row.kind === 'void') {
    body = receipt.buildVoidTransaction(original.body, reference, {
      now: now(),
      reason: row.reason,
      country: row.country,
    });
  } else if (row.kind === 'return') {
    body = receipt.buildReturnTransaction(
      row.source.sale,
      row.source.entry,
      reference,
      row.source.settings,
      { now: now() }
    );
  } else {
    body = receipt.buildReprintTransaction(original.body, reference, {
      now: now(),
      reason: row.reason,
      actor: row.actor,
    });
  }
  // Stored before sending, so a retry resends the very same transaction.
  await collection(db).updateOne({ _id: row._id }, { $set: { body } });
  return { body };
}

/*
 * DE: the TSE transaction id for a row. From the order's own start row, or
 * by starting one now. Returns { tid } or { stop, result } when the EFR
 * cannot start it at the moment.
 */
async function ensureTid(db, row, body, client) {
  if (row.tid) {
    return { tid: row.tid };
  }
  if (row.start_id) {
    const start = await collection(db).findOne({ _id: row.start_id });
    if (start && start.state === STATE.REGISTERED && start.result?.fis?.tid) {
      await collection(db).updateOne({ _id: row._id }, { $set: { tid: start.result.fis.tid } });
      return { tid: start.result.fis.tid };
    }
    if (start && start.state === STATE.PENDING) {
      return { stop: true };
    }
  }
  const esr = body?.Tra?.ESR || {};
  const head = {};
  for (const key of ['D', 'TL', 'TT', 'TaxId', 'Test', 'Opr', 'OprN']) {
    if (esr[key] !== undefined) {
      head[key] = esr[key];
    }
  }
  if (esr.D0) {
    head.D = esr.D0;
  }
  const started = await client.register({ TraS: { ESR: head } });
  if (started.rc !== RC.OK || !started.fis?.tid) {
    return { stop: true, result: started };
  }
  await collection(db).updateOne(
    { _id: row._id },
    { $set: { tid: started.fis.tid, start_result: started } }
  );
  return { tid: started.fis.tid };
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
    const resolved = await resolveBody(db, row, now);
    if (resolved.cancel) {
      touched.push(await settle(db, row, { state: STATE.CANCELLED }));
      continue;
    }
    if (resolved.stop) {
      break;
    }
    let body = resolved.body;

    if (row.needs_start) {
      const started = await ensureTid(db, row, body, client);
      if (started.stop) {
        if (started.result) {
          touched.push(await settle(db, { ...row, body }, { result: started.result }));
        }
        break;
      }
      if (body?.Tra?.ESR && body.Tra.ESR.TID !== started.tid) {
        body = { Tra: { ESR: { ...body.Tra.ESR, TID: started.tid } } };
        await collection(db).updateOne({ _id: row._id }, { $set: { body, tid: started.tid } });
      }
      row.tid = started.tid;
    }

    // Count the attempt before sending: after a crash the next try must be /restart.
    await collection(db).updateOne(
      { _id: row._id },
      { $inc: { attempts: 1 }, $set: { last_attempt_at: new Date() } }
    );
    const result = row.attempts > 0 ? await client.restart(body) : await client.register(body);
    const attempts = (row.attempts || 0) + 1;
    const sent = { ...row, body };

    if (result.rc === RC.OK) {
      touched.push(await settle(db, sent, { state: STATE.REGISTERED, result, attempts }));
      continue;
    }
    if (result.rc === RC.BAD) {
      touched.push(await settle(db, sent, { state: STATE.REJECTED, result, attempts }));
      continue;
    }
    // NO or no answer: keep it, and keep everything after it waiting too.
    touched.push(await settle(db, sent, { result, attempts }));
    break;
  }
  return touched;
}

async function pendingCount(db, scope) {
  return collection(db).countDocuments({ ...scopeFilter(scope), state: STATE.PENDING });
}

async function recent(db, scope, { limit = 50 } = {}) {
  return collection(db)
    .find(scopeFilter(scope), { projection: { body: 0, source: 0 } })
    .sort({ order: -1 })
    .limit(limit)
    .toArray();
}

module.exports = {
  COLLECTION,
  STATE,
  ensureIndexes,
  queueSale,
  queueStart,
  queueVoid,
  queueReturn,
  queueReprint,
  queueEvent,
  lastOperatorEvent,
  drain,
  saleSnapshot,
  pendingCount,
  recent,
  activeRegistration,
};
