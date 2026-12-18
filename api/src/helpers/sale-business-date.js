'use strict';
/*
 * WHICH DAY A SALE BELONGS TO, when fiscalization reached it late.
 *
 * Reports such as the tax sales report put a sale on the day of its
 * `updated_date`. Every write of an EFR outcome also moves `updated_date`,
 * because that is the change marker the sync agent scans for. A sale whose
 * registration only succeeded the next morning (the EFR was offline, the till
 * was switched off) would therefore move to the next day's report.
 *
 * So the fiscal write remembers the date the sale had before it:
 *
 *   efr_business_date  `updated_date` as it was before the fiscal write(s)
 *   efr_stamped_at     the `updated_date` the fiscal write set
 *
 * While `updated_date` still equals `efr_stamped_at`, nothing but
 * fiscalization has touched the sale since, and its report date is
 * `efr_business_date`. Any other write (an edit, a payment, a refund) moves
 * `updated_date` away from the stamp, and the report follows `updated_date`
 * again, exactly as it did before EFR existed. Sales never fiscalized have no
 * stamp and are reported by `updated_date` as always.
 *
 * Sync is untouched: `updated_date` still moves, and the two fields travel
 * with the rest of the sale document.
 */

const BUSINESS_DATE = 'efr_business_date';
const STAMP = 'efr_stamped_at';

/** Aggregation expression: the date a report should file this sale under. */
function saleBusinessDate() {
  return {
    $cond: [
      {
        $and: [
          { $ne: [{ $type: `$${STAMP}` }, 'missing'] },
          { $eq: ['$updated_date', `$${STAMP}`] },
        ],
      },
      { $ifNull: [`$${BUSINESS_DATE}`, '$updated_date'] },
      '$updated_date',
    ],
  };
}

/*
 * A $match on the business date between `from` and `to`, inclusive. The $or
 * is a superset that can use the `updated_date` index; the $expr narrows it.
 */
function saleBusinessDateBetween(from, to) {
  const expr = saleBusinessDate();
  return {
    $and: [
      {
        $or: [
          { updated_date: { $gte: from, $lte: to } },
          { [BUSINESS_DATE]: { $gte: from, $lte: to } },
        ],
      },
      { $expr: { $and: [{ $gte: [expr, from] }, { $lte: [expr, to] }] } },
    ],
  };
}

/*
 * The update pipeline for a fiscal write: set `fields`, move `updated_date`
 * (and the stamp) to `now`, and keep the business date. Run as one update, so
 * the business date is read and written atomically with the bump.
 *
 * Values go through $literal: in a pipeline a string starting with `$` would
 * otherwise be read as a field path.
 */
function fiscalWritePipeline(fields, now = new Date()) {
  const literal = {};
  for (const [key, value] of Object.entries(fields)) {
    literal[key] = { $literal: value };
  }
  return [
    {
      $set: {
        [BUSINESS_DATE]: saleBusinessDate(),
      },
    },
    { $set: { ...literal, updated_date: now, [STAMP]: now } },
  ];
}

module.exports = {
  BUSINESS_DATE,
  STAMP,
  saleBusinessDate,
  saleBusinessDateBetween,
  fiscalWritePipeline,
};
