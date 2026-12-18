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
const STARTED_KINDS = ['sale', 'void', 'return', 'cash', 'payment'];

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
  const rows = await collection(db)
    .find(
      {
        ...scopeFilter(scope),
        sale_id: String(saleId),
        kind: 'sale',
        state: { $in: [STATE.PENDING, STATE.REGISTERED] },
      },
      { sort: { order: -1 } }
    )
    .toArray();
  for (const row of rows) {
    if (!row.voided_by) {
      return row;
    }
    /* A void that was refused or dropped does not cancel anything. Its
       pointer is normally cleared with it; a stop in between leaves it
       behind, and it is repaired here. A void that is waiting or was
       accepted keeps the registration cancelled. */
    const voided = await collection(db).findOne(
      { _id: row.voided_by },
      { projection: { state: 1 } }
    );
    if (voided && (voided.state === STATE.PENDING || voided.state === STATE.REGISTERED)) {
      continue;
    }
    await collection(db).updateOne(
      { _id: row._id, voided_by: row.voided_by },
      { $unset: { voided_by: '' } }
    );
    const { voided_by: _gone, ...standing } = row;
    return standing;
  }
  return null;
}

/*
 * DE: the start of an order no closing row has taken yet. The closing row is
 * written first and the start marked `used_by` after, so a stop in between
 * leaves a start whose closing row exists: that start is taken, and marked
 * now. A closing row that was cancelled (a dropped abort) gives it back.
 */
async function openStart(db, scope, saleId) {
  await releaseCancelledReservations(db, scope, saleId);
  const starts = await collection(db)
    .find(
      {
        ...scopeFilter(scope),
        sale_id: String(saleId),
        kind: 'start',
        used_by: { $exists: false },
        state: { $in: [STATE.PENDING, STATE.REGISTERED] },
      },
      { sort: { order: -1 } }
    )
    .toArray();
  for (const start of starts) {
    const closing = await collection(db).findOne(
      { ...scopeFilter(scope), start_id: start._id, state: { $ne: STATE.CANCELLED } },
      { projection: { _id: 1 } }
    );
    if (!closing) {
      return start;
    }
    await reserveStart(db, start, closing._id);
  }
  return null;
}

/*
 * A start reserved by a row that was cancelled since (a held abort dropped by
 * a stop halfway through dropVoid) is free again. A reservation by a waiting
 * or accepted closing row stays.
 */
async function releaseCancelledReservations(db, scope, saleId) {
  const reserved = await collection(db)
    .find({
      ...scopeFilter(scope),
      sale_id: String(saleId),
      kind: 'start',
      used_by: { $exists: true },
      state: { $in: [STATE.PENDING, STATE.REGISTERED] },
    })
    .toArray();
  for (const start of reserved) {
    const closing = await collection(db).findOne(
      { _id: start.used_by },
      { projection: { state: 1 } }
    );
    if (!closing || closing.state === STATE.CANCELLED) {
      await collection(db).updateOne(
        { _id: start._id, used_by: start.used_by },
        { $unset: { used_by: '' } }
      );
    }
  }
}

async function reserveStart(db, start, closingId) {
  await collection(db).updateOne(
    { _id: start._id, used_by: { $exists: false } },
    { $set: { used_by: closingId } }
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

function hasOpenBalance(body) {
  return (body?.Tra?.ESR?.PayA || []).some((row) => row.PayG === 'open');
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
async function queueSale(
  db,
  scope,
  sale,
  settings,
  { now = new Date(), actor = null, method = '' } = {}
) {
  const saleId = String(sale._id);
  let built;
  try {
    built = receipt.buildSaleTransaction(sale, settings, { now, actor });
  } catch (error) {
    // Permanent: this sale cannot be turned into a receipt. Database errors below are not.
    error.efrConversion = true;
    throw error;
  }
  const { body, digest } = built;
  const row = {
    kind: 'sale',
    sale_id: saleId,
    sale_number: String(sale.sales_id || ''),
    digest,
    body,
    needs_start: needsStart(settings, 'sale'),
  };
  // A correction that stopped between its void and its replacement is finished first.
  const unfinished = await unfinishedCorrection(db, scope, saleId);
  if (unfinished) {
    return finishCorrection(db, scope, unfinished, row);
  }
  const current = await activeRegistration(db, scope, saleId);
  const sameReceipt = current && current.digest === digest;
  if (sameReceipt || (current && isSettlement(current.body, body))) {
    // An open balance paid later is not a corrected receipt: it stays as it
    // was, and the payment is a transaction of its own (NFS=PAY). A part
    // payment leaves the digest as it was (payments of an open receipt do
    // not count), so the same receipt is looked at too.
    if (hasOpenBalance(current.body)) {
      await queueOpenBalancePayment(db, scope, current, body, settings, {
        now,
        actor: actor && (actor.id || actor.name) ? actor : receipt.saleActor(sale),
        method,
        // Payments recorded on the sale with their amount and means (invoice payments).
        intents: Array.isArray(sale.efr_pay_intents) ? sale.efr_pay_intents : [],
      });
    }
    return current;
  }
  if (!current) {
    return insertSaleRow(db, scope, row);
  }
  /* Payments of the open balance registered since (NFS=PAY) stay on record:
     the replacement keeps them open and carries them as settled, so they
     are counted once, and later payments go on from there. */
  if ((current.settled_minor || 0) > 0) {
    const rebased = receipt.rebaseOnSettled(row.body, current.settled_rows, settings);
    row.body = rebased.body;
    row.settled_minor = rebased.minor;
    row.settled_rows = rebased.rows;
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

/*
 * The part of a registration's open balance paid since: one NFS=PAY row,
 * sent once the registration is on record. Its id is the registration's and
 * the amount already settled, so a save repeated after a stop in between
 * finds the row it wrote instead of writing a second one.
 */
async function queueOpenBalancePayment(db, scope, current, next, settings, options = {}) {
  const settled = { minor: current.settled_minor || 0, rows: current.settled_rows || [] };
  const delta = receipt.openBalanceSettlement(current.body, next, settled, settings, {
    method: options.method,
    intents: options.intents,
  });
  if (!delta.minor) {
    return null;
  }
  let body;
  try {
    body = receipt.buildOpenBalancePayment(delta.lines, settings, {
      now: options.now || new Date(),
      actor: options.actor,
    });
  } catch (error) {
    error.efrConversion = true;
    throw error;
  }
  const id = `${current._id}-pay-${settled.minor}`;
  let row = null;
  try {
    row = await insertRow(db, scope, {
      _id: id,
      kind: 'payment',
      sale_id: current.sale_id,
      sale_number: current.sale_number,
      depends_on: current._id,
      label: 'open balance',
      operator: body.Tra.ESR.Opr || '',
      body,
      settled_amount: delta.minor,
      settled_lines: delta.lines,
      needs_start: needsStart(settings, 'payment'),
    });
  } catch (error) {
    if (error?.code !== 11000) {
      throw error;
    }
    /* Written before a stop, its progress not: the row says how much it
       registered (a sale paid further since then must not count as part of
       it). Progress moves by that, and any remainder gets a row of its own. */
    const existing = await collection(db).findOne({ _id: id });
    const paid = paymentOf(existing, settings);
    const progress = {
      settled_minor: settled.minor + paid.minor,
      settled_rows: [...settled.rows, ...paid.lines],
    };
    const advanced = await collection(db).updateOne(
      { _id: current._id, settled_minor: current.settled_minor ?? { $exists: false } },
      { $set: progress }
    );
    if (!advanced.modifiedCount || paid.minor <= 0) {
      return existing;
    }
    const rest = await queueOpenBalancePayment(
      db,
      scope,
      { ...current, ...progress },
      next,
      settings,
      options
    );
    return rest || existing;
  }
  await collection(db).updateOne(
    { _id: current._id, settled_minor: current.settled_minor ?? { $exists: false } },
    { $set: { settled_minor: settled.minor + delta.minor, settled_rows: delta.rows } }
  );
  return row;
}

/* What a PAY row registered: { minor, lines: [{ group, dsc, minor }] }. */
function paymentOf(row, settings = {}) {
  if (!row) {
    return { minor: 0, lines: [] };
  }
  if (Array.isArray(row.settled_lines) && Number.isFinite(row.settled_amount)) {
    return { minor: row.settled_amount, lines: row.settled_lines };
  }
  // A row from before these fields: read from its body.
  const digits = Number.isInteger(settings.currencyDigits) ? settings.currencyDigits : 2;
  const toMinor = (amount) => Math.round((parseFloat(amount) || 0) * 10 ** digits);
  const lines = (row.body?.Tra?.ESR?.PayA || [])
    .filter((pay) => pay.PayG !== 'open')
    .map((pay) => ({ group: pay.PayG, dsc: pay.Dsc || '', minor: toMinor(pay.Amt) }))
    .filter((line) => line.minor > 0);
  return { minor: lines.reduce((sum, line) => sum + line.minor, 0), lines };
}

/*
 * A correction's void whose replacement row was never written (the process
 * stopped in between). Its original is already marked voided, so without this
 * the next save would register the sale a second time next to it.
 */
async function unfinishedCorrection(db, scope, saleId) {
  const held = await collection(db)
    .find({
      ...scopeFilter(scope),
      sale_id: String(saleId),
      kind: 'void',
      state: STATE.PENDING,
      'held.reason': 'correction',
    })
    .sort({ order: -1 })
    .toArray();
  for (const row of held) {
    if (
      !(await collection(db).findOne({ _id: row.held.replacement_id }, { projection: { _id: 1 } }))
    ) {
      return row;
    }
  }
  return null;
}

/* Write the replacement the held void was waiting for, or drop the void when the content went back. */
async function finishCorrection(db, scope, voided, row) {
  const original = await collection(db).findOne({ _id: voided.depends_on });
  if (original && original.digest === row.digest) {
    await dropVoid(db, voided);
    return (await collection(db).findOne({ _id: original._id })) || original;
  }
  if (original && original.voided_by !== voided._id) {
    // The stop came before the original was marked: it is cancelled by this void.
    await collection(db).updateOne({ _id: original._id }, { $set: { voided_by: voided._id } });
  }
  let inserted;
  try {
    inserted = await insertSaleRow(db, scope, {
      ...row,
      _id: voided.held.replacement_id,
      depends_on: voided._id,
    });
  } catch (error) {
    if (error && error.code === 11000) {
      inserted = await collection(db).findOne({ _id: voided.held.replacement_id });
    } else {
      throw error;
    }
  }
  await collection(db).updateOne({ _id: voided._id }, { $unset: { held: '', held_at: '' } });
  return inserted;
}

async function insertSaleRow(db, scope, row) {
  let start = row.needs_start ? await openStart(db, scope, row.sale_id) : null;
  if (row.needs_start && !start && (await releaseFailedAborts(db, scope, row.sale_id))) {
    start = await openStart(db, scope, row.sale_id);
  }
  if (start) {
    row.start_id = start._id;
  }
  const inserted = await insertRow(db, scope, row);
  if (start) {
    await reserveStart(db, start, inserted._id);
  }
  return inserted;
}

/*
 * DE: the order is being paid, so a deletion that held an abort for it did
 * not happen (its hook may have timed out before it could say so). The abort
 * is dropped and the order's own start is free for the paying receipt.
 */
async function releaseFailedAborts(db, scope, saleId) {
  if (!(await saleExists(db, saleId))) {
    return false;
  }
  const held = await collection(db)
    .find({
      ...scopeFilter(scope),
      sale_id: String(saleId),
      kind: 'event',
      label: 'abort',
      state: STATE.PENDING,
      'held.reason': 'deletion',
    })
    .toArray();
  for (const row of held) {
    await dropVoid(db, row);
  }
  return held.length > 0;
}

/*
 * A held row that will not be sent. A void: the registration it was meant to
 * cancel stands again. A DE abort: the order's TSE start is open again.
 */
async function dropVoid(db, row) {
  await collection(db).updateOne(
    { _id: row._id, state: STATE.PENDING },
    { $set: { state: STATE.CANCELLED, updated_at: new Date() } }
  );
  if (row.depends_on) {
    await collection(db).updateOne(
      { _id: row.depends_on, voided_by: row._id },
      { $unset: { voided_by: '' } }
    );
  }
  if (row.start_id && row.label === 'abort') {
    await collection(db).updateOne(
      { _id: row.start_id, used_by: row._id },
      { $unset: { used_by: '' } }
    );
  }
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
    kind: { $in: ['void', 'event'] },
    state: STATE.PENDING,
    'held.reason': 'deletion',
  });
  if (waiting) {
    return waiting;
  }
  const current = await activeRegistration(db, scope, saleId);
  if (!current) {
    // DE: an order that was started but never paid still has an open TSE transaction.
    return queueAbort(db, scope, saleId, settings, actor, hold);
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
async function queueAbort(db, scope, saleId, settings, actor, hold = false) {
  const start = await openStart(db, scope, saleId);
  if (!start) {
    return null;
  }
  // Held like a deletion's void: not sent while the order may still exist.
  const row = await insertRow(db, scope, {
    kind: 'event',
    label: 'abort',
    sale_id: String(saleId),
    sale_number: start.sale_number,
    operator: '',
    body: receipt.buildNullReceipt(actor || {}, settings),
    start_id: start._id,
    needs_start: true,
    ...(hold ? { held: { reason: 'deletion' }, held_at: new Date() } : {}),
  });
  await reserveStart(db, start, row._id);
  return row;
}

/**
 * Queue the return of some lines of a registered sale. `entry` is the
 * items_return[].returnArray Posnic stored; `sale` the original document.
 */
/* Who made this return: its return_refund_transactions entry, else the sale's last editor. */
function returnActor(sale, entry) {
  const history = (
    Array.isArray(sale.return_refund_transactions) ? sale.return_refund_transactions : []
  ).filter(Boolean);
  const objectId = entry.returnObjId ? String(entry.returnObjId.$oid || entry.returnObjId) : '';
  let done = objectId
    ? history.find((row) => row.return_obj_id && String(row.return_obj_id) === objectId)
    : null;
  if (!done && entry.returnId) {
    /* Records without an object id (older ones) by the display id; two
       refunds can share it, so an ambiguous match names nobody. */
    const byNumber = history.filter(
      (row) =>
        (!objectId || !row.return_obj_id) && String(row.return_id || '') === String(entry.returnId)
    );
    done = byNumber.length === 1 ? byNumber[0] : null;
  }
  if (done && (done.created_by || done.created_by_name)) {
    const id = done.created_by ? String(done.created_by) : '';
    const name =
      done.created_by_name && done.created_by_name !== 'System' ? done.created_by_name : '';
    return { id, name };
  }
  return null;
}

/* Is this return (items_return[].returnArray) in the journal already? */
async function hasReturn(db, scope, entry) {
  const returnId = String(entry.returnObjId || entry.returnId || '');
  return Boolean(
    await collection(db).findOne(
      { ...scopeFilter(scope), kind: 'return', return_id: returnId },
      { projection: { _id: 1 } }
    )
  );
}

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
        updated_by: sale.updated_by,
        created_by_id: sale.created_by_id,
        created_by: sale.created_by,
        payment_mode: sale.payment_mode,
        multi_payment: sale.multi_payment,
        table_number: sale.table_number,
        dine_type: sale.dine_type,
      },
      entry,
      settings,
      actor: returnActor(sale, entry),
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

/**
 * A receipt of a sale was printed (the till calls this only for an accepted
 * print). The first print of a registration is its original receipt, not a
 * duplicate: the registration remembers it was printed (`first_printed_at`),
 * whoever printed it and however often the answer got lost. Every later
 * print is a registered duplicate (FR, SE).
 *
 * `requestId` is the till's own id for this print; a resend with the same id
 * (the answer was lost) resolves to what the first call decided.
 *
 * @returns {Promise<null|{first: object}|{row: object}|{stale: true}>} null:
 *   nothing to register; first: the original print of that registration;
 *   row: the duplicate's journal row; stale: the named registration was
 *   rejected or replaced
 */
async function queueReprint(
  db,
  scope,
  saleId,
  { actor, reason = 'Reprint', settings = {}, requestId = '', printedId = '' } = {}
) {
  const sale = String(saleId);
  const request = String(requestId || '');
  if (request) {
    const sameRequest = await collection(db).findOne({
      ...scopeFilter(scope),
      kind: 'reprint',
      sale_id: sale,
      $or: [{ request_id: request }, { request_aliases: request }],
    });
    if (sameRequest) {
      return { row: sameRequest };
    }
    const sameFirst = await collection(db).findOne({
      ...scopeFilter(scope),
      kind: 'sale',
      sale_id: sale,
      first_print_request: request,
    });
    if (sameFirst) {
      return { first: sameFirst };
    }
  }
  /* The registration whose receipt was printed, as the till names it; a print
     of an older receipt (or an answer that arrives after a correction) must
     not count as the first print of the newer one. Without a name (the till
     printed before it had one), the standing registration. */
  let current = null;
  if (printedId) {
    current = await collection(db).findOne({
      ...scopeFilter(scope),
      _id: String(printedId),
      kind: 'sale',
      sale_id: sale,
      state: { $in: [STATE.PENDING, STATE.REGISTERED] },
    });
    if (!current) {
      /* That receipt was rejected or replaced since: its print is no print of
         the standing registration, whose own first print is still to come. */
      return { stale: true };
    }
  } else {
    current = await activeRegistration(db, scope, sale);
  }
  if (!current) {
    return null;
  }
  // Also while it is still being sent: the till prints its receipt at once.
  if (!current.first_printed_at) {
    const claimed = await collection(db).updateOne(
      { _id: current._id, first_printed_at: { $exists: false } },
      { $set: { first_printed_at: new Date(), first_print_request: request } }
    );
    if (claimed.modifiedCount) {
      return { first: current };
    }
  }
  // A double click or a second print of the same receipt is one duplicate, not two.
  const recentCopy = await collection(db).findOne(
    {
      ...scopeFilter(scope),
      kind: 'reprint',
      sale_id: sale,
      // A duplicate of the same receipt only, not one of an earlier registration.
      depends_on: current._id,
      created_at: { $gte: new Date(Date.now() - REPRINT_DEDUPE_MS) },
    },
    { sort: { order: -1 } }
  );
  if (recentCopy) {
    if (request) {
      // Remembered, so a resend of this request later finds the same duplicate.
      await collection(db).updateOne(
        { _id: recentCopy._id },
        { $addToSet: { request_aliases: request } }
      );
    }
    return { row: recentCopy };
  }
  const row = await insertRow(db, scope, {
    settings,
    kind: 'reprint',
    sale_id: sale,
    sale_number: current.sale_number,
    depends_on: current._id,
    reason,
    actor: actor || null,
    ...(request ? { request_id: request } : {}),
  });
  return { row };
}

/**
 * Queue a transaction without reference: cash movement, report, login ...
 * `dependsOn`: the journal row this one reverses (a deleted pay-in/out); it
 * waits for that row and is dropped if that row was refused.
 */
async function queueEvent(
  db,
  scope,
  { kind = 'event', label, body, settings, dependsOn, reference, register }
) {
  return insertRow(db, scope, {
    // The fiscal register it is meant for (address and terminal), where that matters later.
    ...(register ? { register } : {}),
    kind,
    label: label || '',
    operator: body?.Tra?.ESR?.Opr || '',
    body,
    needs_start: needsStart(settings || {}, kind),
    ...(dependsOn ? { depends_on: String(dependsOn) } : {}),
    // What the event belongs to outside the journal (a cash entry), so it can be found from there.
    ...(reference ? { reference: String(reference) } : {}),
  });
}

/* A row by its id, or else by the outside reference it was queued with. */
async function findRow(db, scope, id, reference = '') {
  const byId = id ? await collection(db).findOne({ ...scopeFilter(scope), _id: String(id) }) : null;
  if (byId || !reference) {
    return byId;
  }
  return collection(db).findOne(
    { ...scopeFilter(scope), reference: String(reference) },
    { sort: { order: -1 } }
  );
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

/* A row the EFR (or the conversion) refused for good. A refused void leaves its
   registration standing, so it can be voided again. */
async function refuse(db, row, update) {
  const settled = await settle(db, row, { ...update, state: STATE.REJECTED });
  if (row.kind === 'void' && row.depends_on) {
    await collection(db).updateOne(
      { _id: row.depends_on, voided_by: row._id },
      { $unset: { voided_by: '' } }
    );
  }
  return settled;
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
      return { reject: voidRefused(voided.result?.userMessage) };
    }
    if (voided && voided.state === STATE.CANCELLED) {
      /* The void was cancelled because what it cancels was refused. When that
         predecessor was itself a correction whose void was refused, the
         registration before it still stands: this correction cannot go out
         either. A predecessor refused for its own data never stood, and needs
         no void. */
      const predecessor = await collection(db).findOne({ _id: voided.depends_on });
      if (
        predecessor &&
        predecessor.state === STATE.REJECTED &&
        predecessor.result?.errorCode === '#VOID_REJECTED'
      ) {
        return { reject: { ...predecessor.result } };
      }
    }
    return { body: row.body };
  }
  if (row.kind === 'payment' && row.depends_on) {
    // A later payment of an open balance: after the receipt that left it open.
    const registration = await collection(db).findOne({ _id: row.depends_on });
    if (!registration || [STATE.REJECTED, STATE.CANCELLED].includes(registration.state)) {
      return { cancel: true };
    }
    if (registration.state !== STATE.REGISTERED) {
      return { stop: true };
    }
    return { body: row.body };
  }
  if (row.kind === 'cash' && row.depends_on) {
    // The reversal of a pay-in/out: only once the movement it reverses is on record.
    const reversed = await collection(db).findOne({ _id: row.depends_on });
    if (!reversed || reversed.state === STATE.REJECTED || reversed.state === STATE.CANCELLED) {
      return { cancel: true };
    }
    if (reversed.state !== STATE.REGISTERED) {
      return { stop: true };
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
  try {
    body = buildReferencing(row, original, reference, now);
  } catch (error) {
    if (!isConversionError(error)) {
      throw error;
    }
    // Permanent (a return without convertible lines ...): refused, and later receipts go on.
    return {
      reject: { rc: RC.BAD, errorCode: '#MAPPING', userMessage: error.message || error.code },
    };
  }
  // Stored before sending, so a retry resends the very same transaction.
  await collection(db).updateOne({ _id: row._id }, { $set: { body } });
  return { body };
}

function voidRefused(message) {
  return {
    rc: RC.BAD,
    errorCode: '#VOID_REJECTED',
    userMessage: `The earlier receipt could not be cancelled: ${message || 'refused by the EFR'}`,
  };
}

/* The receipt builders throw coded errors (efr_...) for data that can never convert. */
function isConversionError(error) {
  return Boolean(error && typeof error.code === 'string' && /^efr_/.test(error.code));
}

function buildReferencing(row, original, reference, now) {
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
      { now: now(), actor: row.source.actor || undefined }
    );
  } else {
    body = receipt.buildReprintTransaction(original.body, reference, {
      now: now(),
      reason: row.reason,
      actor: row.actor || undefined,
      settings: row.settings || {},
    });
  }
  return body;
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
async function drain(
  db,
  scope,
  client,
  { now = () => new Date(), limit = 200, mayContinue = () => true } = {}
) {
  const pending = await collection(db)
    .find({ ...scopeFilter(scope), state: STATE.PENDING })
    .sort({ order: 1 })
    .limit(limit)
    .toArray();
  const touched = [];
  for (const row of pending) {
    /* Asked before every row: a shop suspended while an answer was awaited
       sends nothing more; what is unsent stays pending for its return. */
    if (!mayContinue()) {
      break;
    }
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
      touched.push(await refuse(db, row, { result: resolved.reject }));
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
      if (started.stop && started.result?.rc === RC.BAD) {
        // The TSE start itself was refused: no transaction is open, nothing to close.
        touched.push(await refuse(db, { ...row, body }, { result: started.result }));
        continue;
      }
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
      touched.push(await refuse(db, sent, { result, attempts }));
      if (row.tid && STARTED_KINDS.includes(row.kind)) {
        // DE: the refused Tra did not close its TSE transaction; close it empty.
        await queueAbortOf(db, scope, row, body);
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
      kind: { $in: ['sale', 'return', 'payment'] },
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
  returnActor,
  hasReturn,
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
  findRow,
  lastOperatorEvent,
  drain,
  saleSnapshot,
  pendingCount,
  recent,
  activeRegistration,
  openStart,
};
