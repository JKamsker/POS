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

Sample sale and void bodies pass the efsta register-payload validator (EFR OpenAPI specification). Country-specific mandatory fields (for example DE: `TID`/`TraS`, `D0`, `Dev`) are not filled yet; see "Not done yet" below.

## Error handling (efr-fiscal-journal.js)

The EFR rule is that a transaction is "in both systems, or none". The sale is committed first, so the journal (`efr_journal`) keeps the other half of that promise:

| EFR answer | What happens |
|------------|--------------|
| `OK` | `efr.status = registered`, with FN, TN, `Fis.Code` and `Fis.Tag` stored on the sale and printed on the receipt |
| `NO`, timeout, no answer | `pending`. The sale stays saved and the cashier sees a warning. The receipt is resent with `/restart` within a minute, on the next sale, or with "Send waiting receipts now". |
| `BAD` | `rejected` with the EFR's `UserMessage`, which the till shows. Later receipts are not held back. |

Each journal row is written before its request and counts its attempt before sending, so a crash can only lead to a `/restart`. Rows leave in the order they were written, and draining stops at the first one the EFR cannot take now. A void waits for its registration and is dropped if that registration was rejected. A sale never fails because of the EFR.

## Settings and sync

- `GET/PUT /api/efr/settings` (writing needs an owner-class account), `GET /api/efr/status`, `POST /api/efr/retry`.
- `efr_settings` and `efr_journal` are **local-only** (`api/src/sync/collections.json`). The EFR address and terminal number belong to the till next to that EFR, like a printer, and replaying the journal on another installation would register receipts on a second fiscal terminal.
- The outcome is stored on the sale as `efr`, which travels with normal sales sync. Other tills and the cloud therefore see the fiscal number read-only.
- The settings page is under Manage › Fiscalization (EFR) and registered in universal search (aliases EFR, efsta, TSE, fiscal register ...).

## Verification

```
node --test api/tests/efr-client.node.cjs api/tests/efr-receipt.node.cjs api/tests/efr-fiscalization.integration.cjs
```

These 22 tests use a real temporary MongoDB and a mock EFR on a local port. They cover registering, offline with `/restart`, ordering, `BAD`, correction (void plus new registration), delete (void), a void waiting on or dropped with its registration, the sweep, settings validation, and that nothing happens while the feature is off. The sale service unit suite (178 tests) still passes.

## Not done yet

- Real EFR and country acceptance tests. Country rules are in [Country Specific Business Cases](https://docs.efsta.eu/efr/api/country-specific).
- DE (TSE): `TraS` at transaction start with `TID`, `D0`, and `Dev` for input devices.
- Returns/refunds of single lines (currently only full voids), settling an open balance later (`payOpenBalance`), Z/X reports, cash-in/out (`NF=PAYIN/PAYOUT`), cashier login/logout.
- Sending `Cfg` (company, location, terminal) from Posnic. Today it is configured in the EFR or the efsta portal.
- Multiple API processes on one installation serialize per process only.
