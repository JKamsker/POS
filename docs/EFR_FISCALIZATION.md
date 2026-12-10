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
- `sales.controller.update` also calls it after a paid-bill correction, which commits outside `processSale`. `sales.controller.delete` voids the deleted sales.
- **Sweep.** Some code paths write sales without `processSale`, for example captain table payments, mobile tills and extension checkouts. To cover them, every drain first queues finished sales of the branch that were saved after fiscalization was switched on and have no `efr` yet.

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
| `BAD` | `rejected` with the EFR's `UserMessage`, which the till shows. Later receipts are not held back. |

Each journal row is written before its request and counts its attempt before sending, so a crash can only lead to a `/restart`. Rows leave in the order they were written, and draining stops at the first one the EFR cannot take now. A void waits for its registration and is dropped if that registration was rejected. A sale never fails because of the EFR.

Further guarantees:

- **Deletes and cancellations.** The void is written (held) before the sale is removed and released once it is gone, so a crash between the two still voids it. A failed delete drops the hold; a stale hold of a sale that still exists is dropped after two minutes.
- **Corrections.** The void and its replacement are written together; the replacement waits for the void and is rejected (`#VOID_REJECTED`) if the EFR refuses the void, so the old registration stands.
- **Open balances.** A sale on account that is paid later keeps its registration; only a changed tender on a paid receipt is a correction.
- **Publishing.** A settled row is copied to its sale until that succeeded (`published_at`), and an older registration never overwrites a newer pending correction.
- **Checkout time.** The till waits at most 20 s (`EFR_CHECKOUT_BUDGET_MS`), in fiscal-printer countries as long as the printer may take; past that it gets `pending` while the same ordered drain continues.
- **Restarts.** On server start every branch with the EFR switched on gets the one-minute retry timer again.

## Settings and sync

- `GET/PUT /api/efr/settings` (writing needs an owner-class account), `GET /api/efr/status`, `POST /api/efr/retry` (answers `sent`, `rejected`, `attempted`, `pending`), `POST /api/efr/event`, `POST /api/efr/reprint/:saleId`.
- `efr_settings` and `efr_journal` are **local-only** (`api/src/sync/collections.json`). The EFR address and terminal number belong to the till next to that EFR, like a printer, and replaying the journal on another installation would register receipts on a second fiscal terminal.
- The outcome is stored on the sale as `efr`, which travels with normal sales sync. Other tills and the cloud therefore see the fiscal number read-only.
- The settings page is under Manage › Fiscalization (EFR) and registered in universal search (aliases EFR, efsta, TSE, fiscal register ...).

## Verification

```
node --test api/tests/efr-client.node.cjs api/tests/efr-receipt.node.cjs api/tests/efr-fiscalization.integration.cjs
```

These 54 tests use a real temporary MongoDB and a mock EFR on a local port (including `TraS`/`TraSC`). They cover registering, offline with `/restart`, ordering, `BAD`, correction (void plus new registration), delete (void), a void waiting on or dropped with its registration, the sweep, settings validation, that nothing happens while the feature is off, and per country: the German TSE start for table orders and voids, returns (HU), opening balance, pay-in/out and Z report (HU), automatic login and logout (BE), reprints (FR, and none in AT), the fiscal-printer flag (IT), and that every country's sale still adds up. The sale service and register/sales controller unit suites (447 tests) still pass.

## Not done yet

- Acceptance against a real EFR per country. The validator still warns about fields Posnic has no data for: DE `Dev`, `VouN`, `DE_AGENTUR_ID` (only for vouchers and agency sales), FR/SE resume fields (`ResumeFN`, `Resume`), FR line references on corrections (`RPN`, `RDsc` ...), and `DO` on fiscal documents in FR/HU/IT/SE (the spec lists it for non-fiscal documents).
- Settling an open balance later (`payOpenBalance`), training mode per operator, and FR/SE "resume" of an interrupted receipt.
- Sending `Cfg` (company, location, terminal) from Posnic. Today it is configured in the EFR or the efsta portal.
- Translations: German is filled; the other language packs get the new keys through the usual translation run (`scripts/translate-app.py`).
- Multiple API processes on one installation serialize per process only.
