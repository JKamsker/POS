'use strict';

const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const efr = require('../services/efr-fiscalization');

router.use(protect);

/*
 * Fiscalization through the efsta Fiscal Register (EFR).
 *
 *   GET  /efr/settings   this branch's EFR settings (off unless saved on)
 *   PUT  /efr/settings   save them; owner-class accounts only
 *   GET  /efr/status     is the EFR reachable, what is waiting, last receipts
 *   POST /efr/retry      resend what is waiting now instead of within a minute
 *
 * See docs/EFR_FISCALIZATION.md.
 */

const OWNER_TYPES = ['owner', 'admin', 'super_admin', 'manager', 'store_manager'];

function isOwnerClass(req) {
  return OWNER_TYPES.includes(String(req.user?.usertype || req.user?.role || '').toLowerCase());
}

function canRead(req) {
  return req.user?.access?.setting?.read !== false;
}

function scopeOf(req) {
  const user = req.user || {};
  return efr.scopeOf({
    licenseId: req.tenantContext?.licenseId || user.license || user.license_id,
    branchId:
      req.tenantContext?.branchId ||
      req.session?.selectedBranchId ||
      req.session?.branch_id ||
      user.branch_id ||
      (Array.isArray(user.branch_access) && user.branch_access[0]?.branch_id) ||
      null,
  });
}

function masked(map) {
  return Object.fromEntries(Object.keys(map || {}).map((key) => [key, '***']));
}

/* How long a person pressing a button here waits before "waiting for the EFR". */
const ROUTE_BUDGET_MS = 20 * 1000;

async function dbOf() {
  return require('../models/base.model').getDb();
}

function fail(res, message, code = 400) {
  return res.status(code).json({ type: 'error', message, data: null });
}

function ok(res, data, message = 'success') {
  return res.json({ type: 'success', message, data });
}

router.get('/settings', async (req, res) => {
  try {
    if (!canRead(req)) {
      return fail(res, 'Unauthorized access', 403);
    }
    const scope = scopeOf(req);
    if (!scope) {
      return fail(res, 'Branch context is required');
    }
    const settings = await efr.readSettings(await dbOf(), scope);
    if (!isOwnerClass(req)) {
      // Operators' tax and social security numbers are for the owner's eyes.
      settings.operator_tins = masked(settings.operator_tins);
      settings.operator_ssns = masked(settings.operator_ssns);
    }
    return ok(res, settings);
  } catch (error) {
    console.error('[efr] settings read failed:', error);
    return fail(res, 'Could not read EFR settings', 500);
  }
});

router.put('/settings', async (req, res) => {
  try {
    if (!isOwnerClass(req) || req.user?.access?.setting?.write === false) {
      return fail(res, 'Unauthorized access', 403);
    }
    const scope = scopeOf(req);
    if (!scope) {
      return fail(res, 'Branch context is required');
    }
    const saved = await efr.writeSettings(await dbOf(), scope, req.body || {}, {
      userId: req.user?._id,
    });
    return ok(res, saved, 'EFR settings saved');
  } catch (error) {
    if (error.status === 400 || error.code === 'efr_url_invalid') {
      return fail(
        res,
        error.code === 'efr_url_invalid' ? 'EFR address is not a valid http(s) URL' : error.message
      );
    }
    console.error('[efr] settings write failed:', error);
    return fail(res, 'Could not save EFR settings', 500);
  }
});

router.get('/status', async (req, res) => {
  try {
    if (!canRead(req)) {
      return fail(res, 'Unauthorized access', 403);
    }
    const scope = scopeOf(req);
    if (!scope) {
      return fail(res, 'Branch context is required');
    }
    return ok(res, await efr.status(await dbOf(), scope));
  } catch (error) {
    console.error('[efr] status failed:', error);
    return fail(res, 'Could not read EFR status', 500);
  }
});

router.post('/retry', async (req, res) => {
  try {
    if (req.user?.access?.sales?.write === false) {
      return fail(res, 'Unauthorized access', 403);
    }
    const scope = scopeOf(req);
    if (!scope) {
      return fail(res, 'Branch context is required');
    }
    const db = await dbOf();
    const touched = await efr.retry(db, scope);
    const status = await efr.status(db, scope);
    const registered = touched.filter((row) => row.state === 'registered').length;
    const rejected = touched.filter((row) => row.state === 'rejected').length;
    return ok(res, {
      // sent = receipts the EFR accepted; attempted also counts refused and still waiting ones.
      sent: registered,
      rejected,
      attempted: touched.filter((row) => row.state !== 'cancelled').length,
      pending: status.pending,
    });
  } catch (error) {
    console.error('[efr] retry failed:', error);
    return fail(res, 'Could not resend to the EFR', 500);
  }
});

/*
 * Fiscal events a person triggers on purpose: X report, Z report, zero
 * receipt (AT "Nullbeleg"), operator login/logout. Opening balance and cash
 * in/out normally come from the cash register screens; they are accepted
 * here too for shops that do not use Posnic's register.
 */
const MANUAL_EVENTS = ['x', 'z', 'null', 'login', 'logout', 'opening', 'cash_in', 'cash_out'];

router.post('/event', async (req, res) => {
  try {
    const type = String(req.body?.type || '').toLowerCase();
    if (!MANUAL_EVENTS.includes(type)) {
      return fail(res, 'Unknown EFR event');
    }
    // Reports and cash movements are fiscal records of the whole register: owner-class only.
    const reportOrCash = ['x', 'z', 'null', 'opening', 'cash_in', 'cash_out'].includes(type);
    if (reportOrCash && !isOwnerClass(req)) {
      return fail(res, 'Unauthorized access', 403);
    }
    const context = scopeOf(req);
    if (!context) {
      return fail(res, 'Branch context is required');
    }
    const user = req.user || {};
    const outcome = await efr.recordEvent(
      { licenseId: context.license, branchId: context.branchId },
      {
        type,
        amount: req.body?.amount,
        description: req.body?.description,
        actor: { id: user._id, name: user.username || user.name },
      },
      { db: await dbOf(), budgetMs: ROUTE_BUDGET_MS }
    );
    if (!outcome) {
      return fail(res, 'Fiscalization (EFR) is switched off for this branch');
    }
    if (outcome.status === 'rejected') {
      // Refused for good: not waiting, and the EFR's own reason is what the person needs.
      return res.status(422).json({
        type: 'error',
        message: `Refused by the EFR: ${outcome.message || outcome.error_code || 'no reason given'}`,
        data: outcome,
      });
    }
    return ok(
      res,
      outcome,
      outcome.status === 'registered' ? 'Registered' : 'Saved, waiting for the EFR'
    );
  } catch (error) {
    console.error('[efr] event failed:', error);
    return fail(res, 'Could not register the event with the EFR', 500);
  }
});

/* A receipt is printed again: registered as a duplicate where the country asks (FR, SE). */
router.post('/reprint/:saleId', async (req, res) => {
  try {
    if (req.user?.access?.sales?.read === false) {
      return fail(res, 'Unauthorized access', 403);
    }
    const context = scopeOf(req);
    if (!context) {
      return fail(res, 'Branch context is required');
    }
    const user = req.user || {};
    const outcome = await efr.reprint(
      String(req.params.saleId || ''),
      { licenseId: context.license, branchId: context.branchId },
      { id: user._id, name: user.username || user.name },
      {
        db: await dbOf(),
        reason: String(req.body?.reason || 'Reprint').slice(0, 120),
        // The till's own id for this duplicate, reused when it resends it.
        requestId: /^[A-Za-z0-9-]{8,80}$/.test(String(req.body?.request_id || ''))
          ? String(req.body.request_id)
          : '',
        // The registration whose receipt was printed (its journal id), when the till knew it.
        printedId: /^[A-Za-z0-9_-]{6,80}$/.test(String(req.body?.journal_id || ''))
          ? String(req.body.journal_id)
          : '',
        budgetMs: ROUTE_BUDGET_MS,
      }
    );
    /* Accepted: nothing to register, the original print, the print of a
       receipt that has since been replaced, or a duplicate the
       journal holds (sent or still waiting). Only a call that ran out of time
       before the journal held it (#SLOW without journal_id) is not: the till
       keeps the request and resends it under the same id. */
    const accepted =
      !outcome ||
      outcome.first_print === true ||
      outcome.stale_print === true ||
      Boolean(outcome.journal_id);
    return res.json({ type: 'success', message: 'success', data: outcome, accepted });
  } catch (error) {
    console.error('[efr] reprint failed:', error);
    return fail(res, 'Could not register the reprint with the EFR', 500);
  }
});

module.exports = router;
