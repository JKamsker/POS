'use strict';

/*
 * WHICH INSTALLATION AM I?
 *
 * The short code SaleRepository.deviceTag stamps into bill numbers, read from
 * the same `device_meta` row (local-only, never synced: see
 * api/src/sync/collections.json). Every sale written on this installation
 * carries it as `origin_installation`, so code that must act once per sale -
 * the fiscal register above all - can tell its own sales from those another
 * till of the branch made and sync delivered.
 *
 * Cached per database, so a shard serving many shops keeps them apart. Never
 * throws: no code is better than a failed sale.
 */

const crypto = require('crypto');

const cache = new WeakMap();

function newTag() {
  const bytes = crypto.randomBytes(6);
  let n = 0;
  for (const b of bytes) {
    n = n * 256 + b;
  }
  return n.toString(36).toUpperCase().slice(-4).padStart(4, '0');
}

async function installationTag(db) {
  if (!db || typeof db.collection !== 'function') {
    return '';
  }
  if (cache.has(db)) {
    return cache.get(db);
  }
  try {
    const meta = db.collection('device_meta');
    let doc = await meta.findOne({ _id: 'device_tag' });
    if (!doc || !doc.tag) {
      // Same set-if-absent as SaleRepository.deviceTag, so both settle on one code.
      await meta.updateOne(
        { _id: 'device_tag' },
        { $setOnInsert: { _id: 'device_tag', tag: newTag(), createdAt: new Date() } },
        { upsert: true }
      );
      doc = await meta.findOne({ _id: 'device_tag' });
    }
    const tag = (doc && doc.tag) || '';
    if (tag) {
      cache.set(db, tag);
    }
    return tag;
  } catch (error) {
    return '';
  }
}

/*
 * A sale written while the code could not be read (origin_unresolved). Noted
 * in a local-only collection of this installation, so this installation -
 * and no other - stamps it once its code can be read again
 * (adoptUnresolved, run by the fiscal sweep). Never throws.
 */
const UNRESOLVED = 'installation_unresolved';
/* Notes that could not be written (the database was failing too): kept in this
   process and written by the next adoption run. */
const unwritten = new WeakMap();
/* A note whose sale is not there yet may belong to an insert still under way. */
const NOTE_GRACE_MS = 60 * 60 * 1000;

async function noteUnresolved(db, saleId) {
  if (!db || typeof db.collection !== 'function' || !saleId) {
    return;
  }
  try {
    await db
      .collection(UNRESOLVED)
      .updateOne(
        { _id: String(saleId) },
        { $setOnInsert: { _id: String(saleId), created_at: new Date() } },
        { upsert: true }
      );
  } catch (error) {
    // No note rather than a failed sale; remembered here so it is written later.
    if (!unwritten.has(db)) {
      unwritten.set(db, new Map());
    }
    unwritten.get(db).set(String(saleId), new Date());
  }
}

/**
 * Stamp this installation's unresolved sales now that its code is known.
 * The stamp moves updated_date (so it syncs) but keeps the sale's business
 * date (helpers/sale-business-date.js): it is not a new settlement. A note
 * is removed once its sale carries a stamp; one whose sale is not there yet
 * is kept for a while, as its insert may still be under way.
 */
async function adoptUnresolved(db, tag) {
  if (!tag) {
    return 0;
  }
  const late = unwritten.get(db);
  if (late && late.size) {
    for (const [saleId, at] of [...late.entries()]) {
      await db
        .collection(UNRESOLVED)
        .updateOne(
          { _id: saleId },
          { $setOnInsert: { _id: saleId, created_at: at } },
          { upsert: true }
        );
      late.delete(saleId);
    }
  }
  const { ObjectId } = require('mongodb');
  const { fiscalWritePipeline } = require('../helpers/sale-business-date');
  const notes = await db
    .collection(UNRESOLVED)
    .find({})
    .sort({ created_at: 1 })
    .limit(500)
    .toArray();
  let stamped = 0;
  for (const note of notes) {
    const id = ObjectId.isValid(note._id) ? new ObjectId(note._id) : note._id;
    const result = await db.collection('sales').updateOne(
      {
        _id: id,
        $or: [
          { origin_installation: { $exists: false } },
          { origin_installation: { $in: [null, ''] } },
        ],
      },
      [...fiscalWritePipeline({ origin_installation: tag }), { $unset: 'origin_unresolved' }]
    );
    if (result.modifiedCount) {
      stamped += 1;
      const { enqueue } = require('../sync/outbox');
      await enqueue({ collection: 'sales', documentId: id, reason: 'origin' }, db);
      await db.collection(UNRESOLVED).deleteOne({ _id: note._id });
      continue;
    }
    const sale = await db
      .collection('sales')
      .findOne({ _id: id }, { projection: { origin_installation: 1 } });
    const age = Date.now() - new Date(note.created_at || 0).getTime();
    // Stamped already (by this or a claiming till), or never written: the note is done.
    if ((sale && sale.origin_installation) || (!sale && age > NOTE_GRACE_MS)) {
      await db.collection(UNRESOLVED).deleteOne({ _id: note._id });
    }
  }
  return stamped;
}

module.exports = { installationTag, noteUnresolved, adoptUnresolved, UNRESOLVED };
