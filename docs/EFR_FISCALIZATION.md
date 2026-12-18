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

- **Origin.** Every sale written on an installation carries `origin_installation`: the installation's own code from `device_meta.device_tag` (`api/src/utils/installation-tag.js`, the same code the bill numbers carry; `device_meta` never syncs). It is stamped by the sale model on insert and on the raw insert paths (online orders, kiosk orders). When the code cannot be read at insert, the sale is marked `origin_unresolved` instead of looking like an old unstamped sale, and noted in the local-only `installation_unresolved` collection; once the code can be read again, the sweep stamps exactly those sales with this installation's code (the stamp moves `updated_date`, so it syncs, but keeps the business date: a stamped sale from before the switch is not registered). A note that could not be written is kept in the process and written later; a note whose sale is not there yet is kept for an hour, as its insert may still be under way.
- **Unstamped sales** (older sales, paths that do not stamp, demo data) need one owner before anybody registers them. A till takes one when its bill number carries that till's code, or, otherwise, when the till's setting "Register sales without a till stamp on this till" (`claim_unstamped`, on by default) is on. The taking till stamps the sale with its own code before registering it, and the stamp syncs. With several tills and fiscal registers in one branch, keep that setting on for exactly one till. An `origin_unresolved` sale is never taken by the setting, only by its bill number. Nor is an unstamped sale whose bill number carries the code of another till of the branch (known from that till's stamped sales).
- **Unknown own code.** While a till cannot read its own code, it decides nothing: no sweep, no registration of a stamped sale; the work waits for the next sweep.
- **Only the origin registers, corrects, voids and refunds.** The sweep and the hooks act only on the installation's own sales. An edit or refund of another till's sale marks that sale's `efr` `dirty: "edit"` or `"return"` (also on a till with the EFR off); the mark syncs, and the origin's sweep registers the correction or the return. A deletion of another till's sale is voided by the origin from the deletion's Recycle Bin copy (synced, looked at for 7 days).
- **Sync of the outcome.** Every write of `efr` (and `efr_returns`) moves the sale's `updated_date`, the sync agent's change marker, and records a sync outbox marker. The fiscal write also keeps the date the sale had before it (`efr_business_date`) and the date it set (`efr_stamped_at`). The tax sales report files a sale by `efr_business_date` while `updated_date` still equals `efr_stamped_at`, so a sale fiscalized late (for example the EFR was offline until the next day) stays on its own day. Any other write moves `updated_date` off the stamp and the report follows `updated_date` again, as before (see `api/src/helpers/sale-business-date.js`). Both fields travel with the sale document, so no Gateway or agent change is needed. Other `updated_date` reports still see a late-fiscalized sale at its registration time, as they already do after captain payments; and a paid-bill correction opened before a late background registration is asked to reload.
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

Settings › Fiscalization has a country select with all 17 efsta countries (AT, BE, CZ, DE, DK, ES, FR, HR, HU, IT, LT, NO, PL, PT, SE, SI, SK) and efsta's journal-only build ZZ ("Journal only (no fiscal signature)": the EFR keeps its journal and signs nothing, so ZZ adds nothing beyond the generic fields). Empty means generic: only the fields every country needs.

**Auto** follows the country the EFR reports in `GET /state` (`Country`). It is stored as `country: "AUTO"`; the reported code is kept in `efr_country` together with the URL that reported it (`efr_country_url`), counts only while the branch points at that URL, and is checked on save, on the status page and every 10 minutes in the retry. Until the EFR has answered, generic rules apply. With a fixed country the status page compares it with the EFR's own and shows a warning when they differ ("This EFR is built for AT"); Posnic never changes a fixed country by itself.

The country profile adds what the country guides and the OpenAPI `x-efr-mandatory-countries` annotations require:

| Country | What Posnic adds |
|---------|------------------|
| DE | `TraS` when the first article is ordered (table orders) or right before the receipt, `TID` and `D0` on the closing `Tra`, `TP` (table, order type or "Counter"), `SKU`, `Cat`/`CatN` on every line. A void is its own TSE transaction. With "Send the receipt header" on: `Pos.Dev` with the handheld that took the order (`sale.client.device_id`), every paired handheld of the branch in `Cfg.Dev`, and the Steuernummer as `Cmp.TIN`. |
| BE | `OprTIN`, `OprSSN` per operator, `IN`, `Cat`/`CatN`, `QtyU` limited to pc/kg/m/l/h, discount category on `Mod` lines, `DO=PAPER`. An operator is logged in (`NFS=LOGIN`) before their first transaction; "Log my operator out" sends `LOGOUT`. |
| HR, SI | `OprTIN` per operator. |
| FR | `DT`, `FR_OperationType` (Vente / Remboursement), reason on voids and returns, reprints registered as `NFS=DUP`. |
| SE | `IN`, `Cat`/`CatN`, `TS` per line, reprints registered as `NFS=DUP`. The organisation number goes in `Cmp.Org` when the receipt header is sent. |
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
| Paying an open balance later (invoice payment, a sale on account settled at the till, a payment correction) | `NFS=PAY`, `T` 0.00: the amount paid, and the open item cleared with a negative `PayG=open` line (efsta "payOpenBalance"). Only the part paid since the last one. An invoice payment is noted on the sale in the same write as the payment (`sales.efr_pay_intents`: amount, method, balance before) and marks the sale for the sweep, so its PAY is sent after a stop too, and each payment is registered with its own method even when two are saved at once. Bookkeeping groups (`open`, `change`, `rounding`) are never a PAY tender. Sent after the receipt that left the balance open, dropped if that receipt was refused. Stored as `sales.efr_payments.<journal id>` and shown in Sales History. |
| An operator listed under "Operators in training mode" | Every receipt of theirs carries `Test=1`; the EFR marks it as a training receipt (AT: "Nicht fiskal: Trainingsbeleg"). |
| Settings: "Send the receipt header to the EFR" (off by default) | `POST /cfg` with `Cmp` (branch name, address, city, postcode, country, VAT number or GSTIN, DE `TIN` / SE `Org`), `Loc` (TL, name, address), `Trm` (TT, `SW` Posnic, `SWVersion`, `HW`, `HWModel` of the host) and in DE `Dev[]`. Sent on save and once per server start; a section the EFR refuses (`e-` warning) is shown on the settings page. |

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
- **Corrections.** The void and its replacement are written together; the replacement waits for the void and is rejected (`#VOID_REJECTED`) if the EFR refuses the void, so the old registration stands. The refusal is carried down a chain of corrections: a later correction whose predecessor was rejected that way is rejected too. Before the journal work the sale's `efr` is marked `dirty`; a save that fails halfway is therefore finished by the sweep. A correction that stopped between its void and its replacement is finished first (the replacement is written under the id the void waits for), never registered a second time next to the old one. Voids, reprints and the replacement itself are sent under the acting user (in BE logged in first), not the original cashier; operator id and name always come from the same person.
- **Germany.** A `TraS` is stored and counted before it is sent; a lost answer is resent with `/restart`, so no second TSE transaction is opened. A `TraS` the EFR refuses (`BAD`) rejects its row and the drain goes on. The closing row of a start is written before the start is marked used, so a stop in between never loses the start's `TID`. An order that was started but is deleted or cancelled before payment has its TSE transaction closed with an empty receipt (`Tra` with its `TID`, no lines); like a void it is held until the order is really gone, and a failed deletion gives the start back. The efsta docs describe no dedicated abort; to be confirmed in acceptance.
- **Time zone.** Receipt times (`D`, `D0`) are written in the branch's `time_zone`.
- **HU cash reasons.** A pay-in/out reason is sent only when it is a valid code for its direction (01-08 in, 31-41 out), else 08 / 41.
- **Cash entries.** Each cash in/out entry has its own `entry_id` and keeps the journal id of its pay-in/out (`efr_in`, `efr_out`); the journal row also carries the entry's reference (`register:entry:in|out`), so it is found even when the id was never noted (the EFR answered late). The till deletes an entry by its `entry_id` (by index only for entries written before ids), removed and returned in one write, so two deletes never reverse the same one. The reversing pay-out/pay-in is registered only for a movement that went to the EFR; it waits for that movement and is dropped if it was refused. A deletion while the EFR is switched off still queues the reversal of a movement that went to it, sent once the EFR is on again. Each pay-in/out row notes the register it went to (address, TL, TT); an entry whose movement was registered by another till, or by a register the branch no longer points at, is not deleted here (409), because its reversal could not reach that register. When that cannot be checked (the settings or journal cannot be read), the delete is refused with 503 and can be tried again. The delete is bound to the entry that was checked (its `entry_id`, or for an old entry its exact contents at that index), so a concurrent delete cannot shift another entry under it (409).
- **Opening.** Only a cash register session opened now records its opening balance; resuming a session that is already open records nothing.
- **Returns.** A return of a sale that never reached the journal registers the sale first, then the return; the sweep queues a sale's returns right after the sale. A return that cannot be converted (no lines) is rejected and does not block later receipts.
- **Cancelled orders.** A customer-cancelled order (`sale_process: cancelled`) is not registered.
- **Prints and reprints (FR, SE).** The till reports every accepted print (not one skipped or failed; a print to several printers counts once one took it) with its own request id. The server decides: the first print of each registration is the receipt itself (`first_printed_at` on the journal row, answered `first_print`), every later one a registered duplicate. So an unchanged edit keeps the registration and its next print is a duplicate, while a correction is a new registration, printed for the first time. The till names the registration whose receipt it printed (`journal_id`), so a late answer about an older receipt never uses up a newer one's first print; a print of a registration that was rejected or replaced since is accepted and records nothing. The request keeps the branch the sale was printed in, taken before the print started, and is sent only while that branch is active. A second print of the same receipt within 5 s is the same duplicate; its request id is remembered on it, so a resend of either request later finds that duplicate. The till keeps each request (with its branch) until the server answers `accepted` (the journal holds it), resends it under the same id every minute while that branch is active, and never drops one unanswered. A print to a desktop printer counts once the printer accepted it; a browser print dialog does not say whether anything came out, so there the cashier confirms the print first. Receipts printed on the classic path (refunds, and every receipt without the receipt designer) carry the same fiscal block as designed receipts; such a receipt prints as a page on a desktop till, not as ESC/POS, which has no room for the QR and signature.
- **Open balances.** A sale on account that is paid later keeps its registration and gets an `NFS=PAY` row per payment (see above); only a changed tender on a paid receipt is a correction. The payment row's id is the registration's plus the amount settled before it, so a save repeated after a stop finds the row it wrote. A `Partialy Paid` sale is registered with its paid part (before, only `partial` was read, so such a sale went in fully open).
- **Publishing.** A settled row is copied to its sale until that succeeded (`published_at`), and an older registration never overwrites a newer pending correction.
- **Checkout time.** The till waits at most 20 s (`EFR_CHECKOUT_BUDGET_MS`), in fiscal-printer countries as long as the printer may take; past that it gets `pending` while the same ordered drain continues.
- **Restarts.** On server start (and on desktop till start) every branch with the EFR switched on gets the one-minute retry timer again, in the shard for every served shop database; a failed first read is tried again with backoff. Suspended or removed shops start no fiscal work and their timers stop, also for work already queued when the shop was suspended, and a running drain stops before its next request; the shard reconciles this after every registry load, including one a request for a new host triggers. The desktop till starts its timer once it serves requests. A timer retry is skipped while the previous one for the branch is still queued or running.
- **Recycle Bin.** A restored sale gets a new id, no `efr` and the restoring installation's stamp: it is a new receipt there. Its backup is kept as a sync-only deletion marker (`body_discarded`, with `origin_installation`), so the till that registered the deleted sale still learns to void it. A restore is refused (and the backup kept) while the till cannot read its own code. The new id is written to the backup (`restored_to`) before the insert, so a retry after a stop in between finds the restored copy instead of inserting a second one; markers left by an earlier, partly failed restore of the same selection are skipped. A Recycle Bin that keeps no bodies still keeps `origin_installation` on its tombstones.
- **Startup scan of deletions.** The Recycle Bin is read in pages, so copies already voided never hide a later deletion. In Germany an order deleted on another till before it was paid has its open TSE transaction aborted the same way.
- **Refunds.** Before a refund, a sale the journal has not seen yet is copied as it is to the local `efr_captures` collection; the refund waits for that copy (and is refused with 503 if it, or the fiscal settings, cannot be read or written), not for the EFR. A sale that is already registered gets its return marked (`efr.dirty: "return"`) in the refund's own write, so the sweep still queues the return if the hook after the refund fails; the hook clears that mark once the journal holds the return. The ordered queue, or the sweep, registers the copy, so the return references the receipt the customer holds. In BE the refunding operator is logged in before the return.
- **Change marks.** A change the journal still has to take up is marked `efr.dirty` with its own revision (`efr.dirty_rev`). Writing a snapshot clears only the mark the writer read before queueing; a mark set meanwhile (by an edit here or on another till) stays for the next sweep, and marking a change never replaces the snapshot.
- **TSE starts** reserved by a closing row that was cancelled since (a stop halfway through dropping a held abort) are free again for the paying receipt.

## Settings and sync

- `GET/PUT /api/efr/settings` (writing needs an owner-class account; others see operator tax and social security numbers masked), `GET /api/efr/status` (reachability and the two-letter country only, never the rest of the EFR's `/state` body), `POST /api/efr/retry` (answers `sent`, `rejected`, `attempted`, `pending`), `POST /api/efr/event` (reports, zero receipt and cash events need an owner-class account), `POST /api/efr/reprint/:saleId`.
- `efr_settings` and `efr_journal` are **local-only** (`api/src/sync/collections.json`). The EFR address and terminal number belong to the till next to that EFR, like a printer, and replaying the journal on another installation would register receipts on a second fiscal terminal.
- The outcome is stored on the sale as `efr`, which travels with normal sales sync (see "Several tills in one branch"). Other tills and the cloud therefore see the fiscal number read-only. `origin_installation` is a new field on `sales` and travels in the existing `sales` lane; no new collection.
- The settings page is under Manage › Fiscalization (EFR) and registered in universal search (aliases EFR, efsta, TSE, fiscal register ...).

## Verification

```
node --test api/tests/efr-client.node.cjs api/tests/efr-receipt.node.cjs api/tests/efr-fiscalization.integration.cjs
```

These tests use a real temporary MongoDB and a mock EFR on a local port (including `TraS`/`TraSC`). They cover registering, offline with `/restart`, ordering, `BAD`, correction (void plus new registration), delete (void), a void waiting on or dropped with its registration, the sweep, settings validation, that nothing happens while the feature is off, and per country: the German TSE start for table orders and voids, returns (HU), opening balance, pay-in/out and Z report (HU), automatic login and logout (BE), reprints (FR, and none in AT), the fiscal-printer flag (IT), that every country's sale still adds up, and the multi-till rules (another till's sale is left alone; its edit, refund and deletion are finished by the origin), the outcome moving `updated_date`, backdated sales in the sweep, an unfinished correction, the DE `TraS` restart and the closing of an aborted order, acting user and branch time zone on voids and reprints, reprint dedupe, HU reason codes and the delete budget, ZZ and the Auto country (and the warning for a fixed country that differs), payments of an open balance (in parts, by method, waiting for and dropped with their receipt), training operators, DE `Pos.Dev`, and `Cfg` (off by default, refused sections reported, once per start). `tests/unit/controllers/registers.controller.test.js` covers the per-request branch of register events and the reversal of a deleted cash entry. The sale service and register/sales controller unit suites (447 tests) still pass.

## Not done yet

- Acceptance against a real EFR per country (only the AT build was run end to end). Fields Posnic has no data for are still not sent: `VouN` and `DE_AGENTUR_ID` (only for vouchers and agency sales, which Posnic does not sell), FR/SE resume fields (`ResumeFN`, `Resume`, for a receipt interrupted and resumed: Posnic has no parked-receipt flow that reaches the EFR), FR line references on corrections (`RPN`, `RDsc`: Posnic corrects by void and new receipt, not per line), and `DO` on fiscal documents in FR/HU/IT/SE (the spec lists it for non-fiscal documents).
- A sale whose open balance was partly paid through `NFS=PAY` and is then corrected (changed articles) is voided and registered again; the payments the `PAY` rows registered stay open in the replacement (they clear it), so they are counted once. If the corrected sale's tender is smaller than those payments, only the part it shows is moved.
- DE `Pos.Dev` is sent only with "Send the receipt header" on, and only for a handheld the EFR accepted with the last `Cfg` to the same terminal. A handheld paired since makes the next retry send `Cfg` again. Ids longer than 40 characters are shortened with a hash of the whole id, the same way in `Cfg.Dev` and `Pos.Dev`.
- Translations: German is filled; the other language packs get the new keys through the usual translation run (`scripts/translate-app.py`).
- Multiple API processes on one installation serialize per process only.
- A deletion of another till's sale is voided only if its Recycle Bin copy reaches the origin within 7 days.
- An unstamped sale whose bill number carries another till's code is taken by the claiming till (Posnic cannot tell a till code from a prefix in a bill number). This needs a stamp failure on the other till first.
- Sync delivery of `efr` and `origin_installation` between real tills has not been tested on devices; only the local mechanism (updated_date, outbox) is.
