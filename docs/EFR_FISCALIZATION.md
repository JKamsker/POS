# Fiscalization through the efsta Fiscal Register (EFR)

Status: first integration, December 2026. Off by default. Tested against a mock EFR that speaks the documented HTTP API. It has not yet been tested against a real EFR installation or certified for any country.

## What it does

When a shop switches it on (Settings › Fiscalization (EFR)), every finished sale is sent to the efsta Fiscal Register. Correcting a sale voids the original and registers the corrected one. Deleting a sale voids it. The fiscal data the EFR returns is stored on the sale and printed on the receipt.

Posnic uses only the EFR's public API ([docs.efsta.eu/efr/api](https://docs.efsta.eu/efr/api)), the same way any cash-register vendor integrates it:

| Call | Used for |
|------|----------|
| `POST /register` | First send of a sale or void (efsta Simple Receipt, `Tra`) |
| `POST /restart` | Every resend after an uncertain outcome. The EFR answers `#DUPLICATE` with the stored result when it already has the transaction, so a retry never registers twice. |
| `GET /state` | Reachability on the settings page |

## Where it hooks in

- `api/src/services/sale.service.js` exports `processSale` wrapped by `efr-fiscalization.withFiscalization`. Every committed Add/Edit therefore goes through it, whether it comes from the till, the captain app, invoices or paid-bill corrections. Preview and preparation calls are passed straight through.
- `sales.controller.update` also calls it after a paid-bill correction, which commits outside `processSale`, and so does a payment correction (`services/payment-correction.js`, which returns the sale's `efr` to the till). `sales.controller.delete` and `cancel` void the deleted sales under the user who deletes them.
- **Sweep.** Some code paths write sales without `processSale`, for example captain table payments, mobile tills and extension checkouts. To cover them, every drain first queues finished sales of this till that have no `efr` yet and were written (ObjectId time) or settled (`updated_date`) after fiscalization was switched on, plus sales whose `efr` is marked `dirty`. `updated_date` alone is the business date, so a backdated sale would otherwise be missed. A queued sale gets its `pending` snapshot at once.
- **Business operations never wait long.** Checkout waits at most `EFR_CHECKOUT_BUDGET_MS` (20 s); deleting, cancelling, refunding and the cash register at most `EFR_HOOK_BUDGET_MS` (5 s). Held bills and open table orders return before queueing outside Germany. Past the budget the work carries on in the background.

## Several tills in one branch

Sales sync between the tills (installations) of a branch, and each till may sit next to its own EFR. A receipt must reach exactly one of them:

- **Origin.** Every sale written on an installation carries `origin_installation`: the installation's own code from `device_meta.device_tag` (`api/src/utils/installation-tag.js`, the same code the bill numbers carry; `device_meta` never syncs). It is stamped by the sale model on insert and on the raw insert paths (online orders, kiosk orders). A sale without it (older sales, paths that do not stamp, demo data) counts as the till's own that looks at it.
- **Only the origin registers, corrects, voids and refunds.** The sweep and the hooks act only on the installation's own sales. An edit or refund of another till's sale marks that sale's `efr` `dirty: "edit"` or `"return"` (also on a till with the EFR off); the mark syncs, and the origin's sweep registers the correction or the return. A deletion of another till's sale is voided by the origin from the deletion's Recycle Bin copy (synced, looked at for 7 days).
- **Sync of the outcome.** Every write of `efr` (and `efr_returns`) moves the sale's `updated_date`, the sync agent's change marker, and records a sync outbox marker. Trade-off: `updated_date` reports (tax summary) see the sale at its registration time, as they already do after captain payments; and a paid-bill correction opened before a late background registration is asked to reload.
- Sales made in the web/cloud carry the cloud's code and are registered only if the cloud itself has an EFR switched on. Reprints (FR/SE `NFS=DUP`) of another till's sale are not registered.

A sale counts as finished unless it is a held bill (`sale_process: Hold`) or a table order that has not been paid yet (`KOT` and not `Paid`). An unpaid sale on account is registered with an `open` payment line.

## Mapping (efr-receipt.js)

- `Pos` holds one line per sold item at its gross amount. A line discount follows as a `Mod` on that line. Additional charges become positions of their own. Returned and cancelled lines are left out.
- A bill-level discount (extra discount, coupon, loyalty) is one `Mod` with `PN="*"`. It is spread over the tax lines in proportion to their gross amounts, to the minor unit.
- `TaxA` has one line per tax group with `Net + TAmt = Amt`. It always adds up to `T`.
- `PayA` holds the tendered payments. Cash rounding is a `rounding` line, an unpaid remainder is `open` and overpayment is `change`. Method names are mapped to efsta payment groups (cash, card, UPI/wallets, cheque, voucher ...). Unknown names fall back to a configurable group.
- `T` is the total before cash rounding. `TN` is not sent: the EFR keeps the gapless receipt sequence itself and its number is stored.
- Tax groups map to rates through the settings (for example `20=A, 10=B`), because the EFR profile decides which letter means which rate. A rate without a mapping is sent as the rate itself.

Sample sale, void and return bodies for every country pass the efsta register-payload validator (EFR OpenAPI specification).

## Countries (efr-countries.js)

Settings › Fiscalization has a country select with all 17 efsta countries (AT, BE, CZ, DE, DK, ES, FR, HR, HU, IT, LT, NO, PL, PT, SE, SI, SK). Empty means generic: only the fields every country needs. The country profile adds what the country guides and the OpenAPI `x-efr-mandatory-countries` annotations require:

| Country | What Posnic adds |
|---------|------------------|
| DE | `TraS` when the first article is ordered (table orders) or right before the receipt, `TID` and `D0` on the closing `Tra`, `TP` (table, order type or "Counter"), `SKU`, `Cat`/`CatN` on every line. A void is its own TSE transaction. |
| BE | `OprTIN`, `OprSSN` per operator, `IN`, `Cat`/`CatN`, `QtyU` limited to pc/kg/m/l/h, discount category on `Mod` lines, `DO=PAPER`. An operator is logged in (`NFS=LOGIN`) before their first transaction; "Log my operator out" sends `LOGOUT`. |
| HR, SI | `OprTIN` per operator. |
| FR | `DT`, `FR_OperationType` (Vente / Remboursement), reason on voids and returns, reprints registered as `NFS=DUP`. |
| SE | `IN`, `Cat`/`CatN`, `TS` per line, reprints registered as `NFS=DUP`. |
| HU | Reason codes (void S0, return V3, pay-in 08, pay-out 41), opening balance `NFS=INI` when the cash register is opened, fiscal printer. |
| IT, SK | Fiscal printer; returns reference the original on each line (`Pos.RFN`). |
| PL, LT | Fiscal printer. |
| NO, PT | Reasons on voids and returns; NO also categories. |
| CZ | Location and terminal numbers are ASCII only (the settings check enforces it for every country). |
| AT, DK, ES | Core fields; DK adds categories. AT can send a zero receipt ("Nullbeleg") from the settings page. |

In fiscal-printer countries (IT, PL, SK, LT, HU) the EFR prints the fiscal receipt. The sale is marked `efr.fiscal_printer`, Posnic skips its own automatic receipt, and a receipt printed later from history says it is not the fiscal receipt. The client waits at least 60 s there.

## Other fiscal events

| Posnic action | EFR transaction |
|---------------|-----------------|
| Refund screen (`POST /sales/return`) | Return with negative lines referencing the original (`RFN`, `RD`, `RTL/RTT/RTN`), stored as `sales.efr_returns.<return id>` |
| Open cash register | Opening balance `NFS=INI` (needed in HU, harmless elsewhere) |
| Cash in / cash out | `NFS=PAY` with the non-taxable tax group (default `E`) |
| Close cash register | Z report |
| Settings: X report, Z report, Zero receipt, Log my operator out | `NFS=X`, `Z`, empty receipt, `LOGOUT` (`POST /api/efr/event`) |
| Printing a sale again (FR, SE) | `NFS=DUP` (`POST /api/efr/reprint/:saleId`) |

## Error handling (efr-fiscal-journal.js)

The EFR rule is that a transaction is "in both systems, or none". The sale is committed first, so the journal (`efr_journal`) keeps the other half of that promise:

| EFR answer | What happens |
|------------|--------------|
| `OK` | `efr.status = registered`, with FN, TN, `Fis.Code` and `Fis.Tag` stored on the sale and printed on the receipt |
| `NO`, timeout, no answer | `pending`. The sale stays saved and the cashier sees a warning. The receipt is resent with `/restart` within a minute, on the next sale, or with "Send waiting receipts now". |
| `BAD` | `rejected` with the EFR's `UserMessage`, which the till shows. Later receipts are not held back. In Germany the refused Tra's TSE transaction is closed with an empty receipt carrying its `TID`. |

Each journal row is written before its request and counts its attempt before sending, so a crash can only lead to a `/restart`. Rows leave in the order they were written, and draining stops at the first one the EFR cannot take now. A void waits for its registration and is dropped if that registration was rejected. A sale never fails because of the EFR.

Further guarantees:

- **Deletes and cancellations.** The void is written (held) before the sale is removed and released once it is gone, so a crash between the two still voids it. A failed delete drops the hold; a stale hold of a sale that still exists is dropped after two minutes.
- **Corrections.** The void and its replacement are written together; the replacement waits for the void and is rejected (`#VOID_REJECTED`) if the EFR refuses the void, so the old registration stands. Before the journal work the sale's `efr` is marked `dirty`; a save that fails halfway is therefore finished by the sweep. Voids and reprints are sent under the acting user (in BE logged in first), not the original cashier.
- **Germany.** A `TraS` is stored and counted before it is sent; a lost answer is resent with `/restart`, so no second TSE transaction is opened. An order that was started but is deleted or cancelled before payment has its TSE transaction closed with an empty receipt (`Tra` with its `TID`, no lines). The efsta docs describe no dedicated abort; to be confirmed in acceptance.
- **Time zone.** Receipt times (`D`, `D0`) are written in the branch's `time_zone`.
- **HU cash reasons.** A pay-in/out reason is sent only when it is a valid code for its direction (01-08 in, 31-41 out), else 08 / 41. Deleting a cash in/out entry registers the reversing pay-out/pay-in.
- **Reprints.** A second reprint of the same sale within 5 s is the same duplicate.
- **Open balances.** A sale on account that is paid later keeps its registration; only a changed tender on a paid receipt is a correction.
- **Publishing.** A settled row is copied to its sale until that succeeded (`published_at`), and an older registration never overwrites a newer pending correction.
- **Checkout time.** The till waits at most 20 s (`EFR_CHECKOUT_BUDGET_MS`), in fiscal-printer countries as long as the printer may take; past that it gets `pending` while the same ordered drain continues.
- **Restarts.** On server start every branch with the EFR switched on gets the one-minute retry timer again, in the shard for every shop database. A timer retry is skipped while the previous one for the branch is still queued or running.
- **Recycle Bin.** A restored sale gets a new id and no `efr`: it is a new receipt for the restoring installation.

## Settings and sync

- `GET/PUT /api/efr/settings` (writing needs an owner-class account; others see operator tax and social security numbers masked), `GET /api/efr/status` (reachability only, never the EFR's `/state` body), `POST /api/efr/retry` (answers `sent`, `rejected`, `attempted`, `pending`), `POST /api/efr/event` (reports, zero receipt and cash events need an owner-class account), `POST /api/efr/reprint/:saleId`.
- `efr_settings` and `efr_journal` are **local-only** (`api/src/sync/collections.json`). The EFR address and terminal number belong to the till next to that EFR, like a printer, and replaying the journal on another installation would register receipts on a second fiscal terminal.
- The outcome is stored on the sale as `efr`, which travels with normal sales sync (see "Several tills in one branch"). Other tills and the cloud therefore see the fiscal number read-only. `origin_installation` is a new field on `sales` and travels in the existing `sales` lane; no new collection.
- The settings page is under Manage › Fiscalization (EFR) and registered in universal search (aliases EFR, efsta, TSE, fiscal register ...).

## Verification

```
node --test api/tests/efr-client.node.cjs api/tests/efr-receipt.node.cjs api/tests/efr-fiscalization.integration.cjs
```

These tests use a real temporary MongoDB and a mock EFR on a local port (including `TraS`/`TraSC`). They cover registering, offline with `/restart`, ordering, `BAD`, correction (void plus new registration), delete (void), a void waiting on or dropped with its registration, the sweep, settings validation, that nothing happens while the feature is off, and per country: the German TSE start for table orders and voids, returns (HU), opening balance, pay-in/out and Z report (HU), automatic login and logout (BE), reprints (FR, and none in AT), the fiscal-printer flag (IT), that every country's sale still adds up, and the multi-till rules (another till's sale is left alone; its edit, refund and deletion are finished by the origin), the outcome moving `updated_date`, backdated sales in the sweep, an unfinished correction, the DE `TraS` restart and the closing of an aborted order, acting user and branch time zone on voids and reprints, reprint dedupe, HU reason codes and the delete budget. `tests/unit/controllers/registers.controller.test.js` covers the per-request branch of register events and the reversal of a deleted cash entry. The sale service and register/sales controller unit suites (447 tests) still pass.

## Not done yet

- Acceptance against a real EFR per country. The validator still warns about fields Posnic has no data for: DE `Dev`, `VouN`, `DE_AGENTUR_ID` (only for vouchers and agency sales), FR/SE resume fields (`ResumeFN`, `Resume`), FR line references on corrections (`RPN`, `RDsc` ...), and `DO` on fiscal documents in FR/HU/IT/SE (the spec lists it for non-fiscal documents).
- Settling an open balance later (`payOpenBalance`), training mode per operator, and FR/SE "resume" of an interrupted receipt.
- Sending `Cfg` (company, location, terminal) from Posnic. Today it is configured in the EFR or the efsta portal.
- Translations: German is filled; the other language packs get the new keys through the usual translation run (`scripts/translate-app.py`).
- Multiple API processes on one installation serialize per process only.
- A deletion of another till's sale is voided only if its Recycle Bin copy reaches the origin within 7 days (Recycle Bin off keeps only a tombstone without `origin_installation`: then it is not voided).
- Sync delivery of `efr` and `origin_installation` between real tills has not been tested on devices; only the local mechanism (updated_date, outbox) is.
