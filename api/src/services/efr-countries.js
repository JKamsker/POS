'use strict';

/*
 * WHAT EACH efsta COUNTRY ASKS OF THE CASH REGISTER.
 *
 * The EFR has one API for every country; what differs is which fields the
 * country's fiscal law makes mandatory and a few country-only procedures.
 * This table is the cash register's side of that, taken from the EFR
 * OpenAPI annotations (x-efr-mandatory-countries) and the country guides at
 * https://docs.efsta.eu/efr/<CC>/fiscal. Everything the EFR does itself
 * (signing, reporting to the authority, journals, zero receipts in AT) is
 * not repeated here.
 *
 * Flags:
 *   operatorTin    ESR.OprTIN on every transaction (BE, HR, SI; ES TicketBAI
 *                  uses ES_NIFoper, which is optional)
 *   operatorSsn    ESR.OprSSN (BE)
 *   transactionPoint  ESR.TP (DE)
 *   startTransaction  TraS before the sale, TID + D0 in it (DE, TSE)
 *   category       Pos.Cat and Pos.CatN (BE, DE, DK, NO, SE)
 *   sku            Pos.SKU (DE)
 *   publicArticle  Pos.IN (BE, SE)
 *   registrationTime  Pos.TS, when the article was registered (SE)
 *   discountCode   Mod.Cat (BE)
 *   documentType   ESR.DT on sales (FR: "ticket")
 *   operationType  ESR.FR_OperationType Vente / Remboursement (FR)
 *   documentOutput ESR.DO ticket medium (BE)
 *   quantityUnits  allowed Pos.QtyU values, others become the first (BE)
 *   positionReference  Pos.RFN on return lines (IT, SK)
 *   returnReason / voidReason  ESR.Rsn values (FR, HU, NO, PT need one)
 *   fiscalPrinter  the EFR prints the fiscal receipt on a fiscal printer;
 *                  Posnic must not print a second "fiscal" receipt (IT RT,
 *                  PL, SK, LT, HU). Printing can take up to 30 s.
 *   openingBalance the day must be opened with NFS=INI (HU)
 *   operatorLogin  NFS=LOGIN/LOGOUT before the operator may sell (BE)
 *   reprint        a reprint must be registered as NFS=DUP (FR, SE; SE allows
 *                  only one copy)
 *   asciiTerminal  TT/TN in plain ASCII only (CZ)
 */

const BASE = Object.freeze({
  operatorTin: false,
  operatorSsn: false,
  transactionPoint: false,
  startTransaction: false,
  category: false,
  sku: false,
  publicArticle: false,
  registrationTime: false,
  discountCode: false,
  documentType: '',
  operationType: false,
  documentOutput: '',
  quantityUnits: null,
  positionReference: false,
  returnReason: '',
  voidReason: '',
  fiscalPrinter: false,
  openingBalance: false,
  operatorLogin: false,
  reprint: false,
  asciiTerminal: false,
  timeoutMs: 10000,
});

function profile(name, overrides) {
  return Object.freeze({ ...BASE, name, ...overrides });
}

const PRINTER = { fiscalPrinter: true, timeoutMs: 60000 };

const COUNTRIES = Object.freeze({
  AT: profile('Austria (RKSV)', {}),
  BE: profile('Belgium (SCE 2.0 / FDM)', {
    operatorTin: true,
    operatorSsn: true,
    category: true,
    publicArticle: true,
    discountCode: true,
    documentOutput: 'PAPER',
    quantityUnits: ['pc', 'kg', 'm', 'l', 'h'],
    operatorLogin: true,
  }),
  CZ: profile('Czechia (eTrzby 2.0)', { asciiTerminal: true }),
  DE: profile('Germany (KassenSichV / TSE)', {
    transactionPoint: true,
    startTransaction: true,
    category: true,
    sku: true,
  }),
  DK: profile('Denmark', { category: true }),
  ES: profile('Spain (VERI*FACTU / TicketBAI)', {}),
  FR: profile('France (NF525)', {
    documentType: 'ticket',
    operationType: true,
    returnReason: 'Retour client',
    voidReason: 'Annulation',
    reprint: true,
  }),
  HR: profile('Croatia (Fiskalizacija)', { operatorTin: true }),
  HU: profile('Hungary (NAV)', {
    ...PRINTER,
    returnReason: 'V3',
    voidReason: 'S0',
    openingBalance: true,
  }),
  IT: profile('Italy (RT / SSW)', { ...PRINTER, positionReference: true }),
  LT: profile('Lithuania (i.EKA)', PRINTER),
  NO: profile('Norway (SAF-T)', {
    category: true,
    returnReason: 'Return',
    voidReason: 'Void',
  }),
  PL: profile('Poland (fiscal printer)', PRINTER),
  PT: profile('Portugal (SAF-T PT)', { returnReason: 'Devolucao', voidReason: 'Anulacao' }),
  SE: profile('Sweden (SKVFS / CCU)', {
    category: true,
    publicArticle: true,
    registrationTime: true,
    reprint: true,
  }),
  SI: profile('Slovenia (FURS)', { operatorTin: true }),
  SK: profile('Slovakia (eKasa)', { ...PRINTER, positionReference: true }),
});

const GENERIC = profile('Generic', {});

function countryProfile(code) {
  const key = String(code || '')
    .trim()
    .toUpperCase();
  return COUNTRIES[key] || GENERIC;
}

module.exports = { COUNTRIES, GENERIC, countryProfile };
