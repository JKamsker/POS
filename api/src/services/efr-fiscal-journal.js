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
 * HELD VOIDS. A void is written BEFORE the thing it belongs to is certain: a
 * deletion's void before the sale is removed, a correction's void before its
 * replacement is inserted. Such a void carries `held` and is not sent. It is
 * released once the sale is gone (deletion) or the replacement row exists
 * (correction), and dropped if that does not happen within HOLD_MS (the
 * deletion failed, the process died halfway) - the old registration then
 * stands again. A crash therefore never loses a void and never sends one whose
 * other half is missing.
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
const HOLD_MS = 2 * 60 * 1000;
const REPRINT_DEDUPE_MS = 5 * 1000;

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

async function queueVoidOf(db, scope, registration, reason, settings, held = null, actor = null) {
  const row = await insertRow(db, scope, {
    kind: 'void',
    sale_id: registration.sale_id,
    sale_number: registration.sale_number,
    depends_on: registration._id,
    reason: reason || '',
    country: settings.country || '',
    // Who cancels it and with which settings: the void is built at send time.
    actor: actor || null,
    settings,
    needs_start: needsStart(settings, 'void'),
    ...(held ? { held, held_at: new Date() } : {}),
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

/* Same articles and totals; only the open balance of the registered receipt got paid. */
function isSettlement(registered, next) {
  const before = registered?.Tra?.ESR;
  const after = next?.Tra?.ESR;
  if (!before || !after || !(before.PayA || []).some((row) => row.PayG === 'open')) {
    return false;
  }
  return (
    receipt.contentDigest(before, { withPayments: false }) ===
    receipt.contentDigest(after, { withPayments: false })
  );
}

/**
 * Queue a completed sale. Idempotent: the same content is queued once; changed
 * content voids the earlier registration and queues the new one.
 *
 * @returns {Promise<object>} the journal row standing for this sale
 */
async function queueSale(db, scope, sale, settings, { now = new Date(), actor = null } = {}) {
  const saleId = String(sale._id);
  let built;
  try {
    built = receipt.buildSaleTransaction(sale, settings, { now });
  } catch (error) {
    // Permanent: this sale cannot be turned into a receipt. Database errors below are not.
    error.efrConversion = true;
    throw error;
  }
  const { body, digest } = built;
  const current = await activeRegistration(db, scope, saleId);
  if (current && current.digest === digest) {
    return current;
  }
  if (current && isSettlement(current.body, body)) {
    // An open balance paid later is not a corrected receipt: registered as it was.
    return current;
  }
  const row = {
    kind: 'sale',
    sale_id: saleId,
    sale_number: String(sale.sales_id || ''),
    digest,
    body,
    needs_start: needsStart(settings, 'sale'),
  };
  if (!current) {
    return insertSaleRow(db, scope, row);
  }
  // A correction: the void is held until the replacement exists, and the
  // replacement waits for the void (and is refused if the void is refused).
  row._id = new ObjectId().toHexString();
  const voided = await queueVoidOf(
    db,
    scope,
    current,
    'Sale corrected',
    settings,
    { reason: 'correction', replacement_id: row._id },
    actor
  );
  row.depends_on = voided._id;
  let inserted;
  try {
    inserted = await insertSaleRow(db, scope, row);
  } catch (error) {
    await dropVoid(db, voided);
    throw error;
  }
  await collection(db).updateOne({ _id: voided._id }, { $unset: { held: '', held_at: '' } });
  return inserted;
}

async function insertSaleRow(db, scope, row) {
  if (row.needs_start) {
    const start = await openStart(db, scope, row.sale_id);
    if (start) {
      row.start_id = start._id;
      await collection(db).updateOne({ _id: start._id }, { $set: { used_by: 'sale' } });
    }
  }
  return insertRow(db, scope, row);
}

/* A void that will not be sent: the registration it was meant to cancel stands again. */
async function dropVoid(db, row) {
  await collection(db).updateOne(
    { _id: row._id, state: STATE.PENDING },
    { $set: { state: STATE.CANCELLED, updated_at: new Date() } }
  );
  await collection(db).updateOne(
    { _id: row.depends_on, voided_by: row._id },
    { $unset: { voided_by: '' } }
  );
}

async function saleExists(db, saleId) {
  const id = ObjectId.isValid(String(saleId)) ? new ObjectId(String(saleId)) : saleId;
  return Boolean(await db.collection('sales').findOne({ _id: id }, { projection: { _id: 1 } }));
}

/* release: the other half exists, send it. drop: it never came. wait: not yet. */
async function holdVerdict(db, row) {
  if (row.held.reason === 'correction') {
    const replacement = await collection(db).findOne({ _id: row.held.replacement_id });
    if (replacement) {
      return 'release';
    }
  } else if (!(await saleExists(db, row.sale_id))) {
    return 'release';
  }
  const age = Date.now() - new Date(row.held_at || row.created_at).getTime();
  return age > HOLD_MS ? 'drop' : 'wait';
}

/**
 * The deletion did not happen (or only partly): drop the held voids of sales
 * that still exist. Voids of sales that are gone are left for the drain.
 */
async function dropHeldVoids(db, ids) {
  for (const id of ids || []) {
    const row = await collection(db).findOne({ _id: id, state: STATE.PENDING });
    if (row && row.held && (await saleExists(db, row.sale_id))) {
      await dropVoid(db, row);
    }
  }
}

/**
 * Queue the void of a sale that is being deleted. Nothing to do when the sale
 * was never registered or was refused. With `hold` the void is written before
 * the deletion and only sent once the sale is gone.
 */
async function queueVoid(
  db,
  scope,
  saleId,
  { reason = 'Sale deleted', settings = {}, hold = false, actor = null } = {}
) {
  const waiting = await collection(db).findOne({
    ...scopeFilter(scope),
    sale_id: String(saleId),
    kind: 'void',
    state: STATE.PENDING,
    'held.reason': 'deletion',
  });
  if (waiting) {
    return waiting;
  }
  const current = await activeRegistration(db, scope, saleId);
  if (!current) {
    // DE: an order that was started but never paid still has an open TSE transaction.
    return queueAbort(db, scope, saleId, settings, actor);
  }
  return queueVoidOf(
    db,
    scope,
    current,
    reason,
    settings,
    hold ? { reason: 'deletion' } : null,
    actor
  );
}

/*
 * DE: close the TSE transaction of an order that is deleted or cancelled
 * before it was paid. The efsta docs describe no dedicated abort; the
 * transaction is closed with its TID by an empty receipt (no lines, no
 * payments), which the TSE records as a finished transaction without
 * turnover. Nothing to do when no start is open.
 */
async function queueAbort(db, scope, saleId, settings, actor) {
  const start = await openStart(db, scope, saleId);
  if (!start) {
    return null;
  }
  await collection(db).updateOne({ _id: start._id }, { $set: { used_by: 'abort' } });
  return insertRow(db, scope, {
    kind: 'event',
    label: 'abort',
    sale_id: String(saleId),
    sale_number: start.sale_number,
    operator: '',
    body: receipt.buildNullReceipt(actor || {}, settings),
    start_id: start._id,
    needs_start: true,
  });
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

/* DE: the empty closing of a TSE transaction whose own Tra the EFR refused. */
async function queueAbortOf(db, scope, row, body) {
  const esr = body?.Tra?.ESR || {};
  const head = {};
  for (const key of ['D', 'TL', 'TT', 'TaxId', 'Test', 'Opr', 'OprN']) {
    if (esr[key] !== undefined) {
      head[key] = esr[key];
    }
  }
  return insertRow(db, scope, {
    kind: 'event',
    label: 'abort',
    sale_id: row.sale_id || '',
    sale_number: row.sale_number || '',
    operator: '',
    body: { Tra: { ESR: { ...head, TID: row.tid } } },
    tid: row.tid,
    needs_start: true,
  });
}

/** Queue a registered duplicate of a sale's receipt. */
async function queueReprint(db, scope, saleId, { actor, reason = 'Reprint', settings = {} } = {}) {
  const current = await activeRegistration(db, scope, saleId);
  if (!current) {
    return null;
  }
  // A double click or a second print of the same receipt is one duplicate, not two.
  const recentCopy = await collection(db).findOne(
    {
      ...scopeFilter(scope),
      kind: 'reprint',
      sale_id: String(saleId),
      created_at: { $gte: new Date(Date.now() - REPRINT_DEDUPE_MS) },
    },
    { sort: { order: -1 } }
  );
  if (recentCopy) {
    return recentCopy;
  }
  return insertRow(db, scope, {
    settings,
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
      // An OK can still carry a message the operator has to see.
      message: result.userMessage || '',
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
  if (row.kind === 'sale' && row.depends_on) {
    // The replacement of a correction goes out only after its void.
    const voided = await collection(db).findOne({ _id: row.depends_on });
    if (voided && voided.state === STATE.PENDING) {
      return { stop: true };
    }
    if (voided && voided.state === STATE.REJECTED) {
      const why = voided.result?.userMessage || 'refused by the EFR';
      return {
        reject: {
          rc: RC.BAD,
          errorCode: '#VOID_REJECTED',
          userMessage: `The earlier receipt could not be cancelled: ${why}`,
        },
      };
    }
    return { body: row.body };
  }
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
      actor: row.actor || undefined,
      settings: row.settings || {},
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
      actor: row.actor || undefined,
      settings: row.settings || {},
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
  /* The start is stored and counted before it is sent, like any row: when its
     answer is lost, the resend is a /restart of the same TraS (the EFR answers
     with the TID it already gave) instead of a second open transaction. */
  let startBody = row.start_body;
  if (!startBody) {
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
    startBody = { TraS: { ESR: head } };
  }
  const resend = (row.start_attempts || 0) > 0;
  await collection(db).updateOne(
    { _id: row._id },
    { $set: { start_body: startBody }, $inc: { start_attempts: 1 } }
  );
  row.start_body = startBody;
  row.start_attempts = (row.start_attempts || 0) + 1;
  const started = resend ? await client.restart(startBody) : await client.register(startBody);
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
    if (row.held) {
      const verdict = await holdVerdict(db, row);
      if (verdict === 'wait') {
        continue;
      }
      if (verdict === 'drop') {
        await dropVoid(db, row);
        continue;
      }
      await collection(db).updateOne({ _id: row._id }, { $unset: { held: '', held_at: '' } });
    }
    const resolved = await resolveBody(db, row, now);
    if (resolved.reject) {
      touched.push(await settle(db, row, { state: STATE.REJECTED, result: resolved.reject }));
      continue;
    }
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
      if (row.tid && STARTED_KINDS.includes(row.kind)) {
        // DE: the refused Tra did not close its TSE transaction; close it empty.
        await queueAbortOf(db, scope, row, body);
      }
      if (row.kind === 'void') {
        // The registration was not cancelled: it stands, and can be voided again.
        await collection(db).updateOne(
          { _id: row.depends_on, voided_by: row._id },
          { $unset: { voided_by: '' } }
        );
      }
      continue;
    }
    // NO or no answer: keep it, and keep everything after it waiting too.
    touched.push(await settle(db, sent, { result, attempts }));
    break;
  }
  return touched;
}

/* Final sale/return outcomes whose snapshot never reached the sale document. */
async function unpublished(db, scope, { limit = 200 } = {}) {
  return collection(db)
    .find({
      ...scopeFilter(scope),
      kind: { $in: ['sale', 'return'] },
      state: { $in: [STATE.REGISTERED, STATE.REJECTED] },
      published_at: { $exists: false },
    })
    .sort({ order: 1 })
    .limit(limit)
    .toArray();
}

async function markPublished(db, row) {
  await collection(db).updateOne({ _id: row._id }, { $set: { published_at: new Date() } });
}

/* Only the newest sale row of a sale may write its `efr`; an older one is history. */
async function isCurrentSaleRow(db, scope, row) {
  const newer = await collection(db).findOne(
    {
      ...scopeFilter(scope),
      kind: 'sale',
      sale_id: row.sale_id,
      order: { $gt: row.order },
      state: { $ne: STATE.CANCELLED },
    },
    { projection: { _id: 1 } }
  );
  return !newer;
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
  dropHeldVoids,
  unpublished,
  markPublished,
  isCurrentSaleRow,
  queueReturn,
  queueReprint,
  queueEvent,
  lastOperatorEvent,
  drain,
  saleSnapshot,
  pendingCount,
  recent,
  activeRegistration,
  openStart,
};
