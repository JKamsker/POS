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

async function noteUnresolved(db, saleId) {
  try {
    if (!db || typeof db.collection !== 'function' || !saleId) {
      return;
    }
    await db
      .collection(UNRESOLVED)
      .updateOne(
        { _id: String(saleId) },
        { $setOnInsert: { _id: String(saleId), created_at: new Date() } },
        { upsert: true }
      );
  } catch (error) {
    /* no note rather than a failed sale */
  }
}

/** Stamp this installation's unresolved sales now that its code is known. */
async function adoptUnresolved(db, tag) {
  if (!tag) {
    return 0;
  }
  const { ObjectId } = require('mongodb');
  const notes = await db.collection(UNRESOLVED).find({}).limit(500).toArray();
  for (const note of notes) {
    const id = ObjectId.isValid(note._id) ? new ObjectId(note._id) : note._id;
    // Moves updated_date (keeping the report date), so the stamp syncs to the other tills.
    const { fiscalWritePipeline } = require('../helpers/sale-business-date');
    const stamped = await db.collection('sales').updateOne(
      {
        _id: id,
        $or: [
          { origin_installation: { $exists: false } },
          { origin_installation: { $in: [null, ''] } },
        ],
      },
      [...fiscalWritePipeline({ origin_installation: tag }), { $unset: 'origin_unresolved' }]
    );
    if (stamped.modifiedCount) {
      const { enqueue } = require('../sync/outbox');
      await enqueue({ collection: 'sales', documentId: id, reason: 'origin' }, db);
    }
    await db.collection(UNRESOLVED).deleteOne({ _id: note._id });
  }
  return notes.length;
}

module.exports = { installationTag, noteUnresolved, adoptUnresolved, UNRESOLVED };
