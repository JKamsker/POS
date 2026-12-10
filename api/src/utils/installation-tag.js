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

module.exports = { installationTag };
