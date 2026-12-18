'use strict';

/*
 * THE RECEIPT HEADER THE EFR PRINTS AND REPORTS (POST /cfg).
 *
 * The EFR keeps company (Cmp), location (Loc) and terminal (Trm) data for the
 * receipt header and the fiscal export; in Germany also the input devices
 * (Dev) that may appear as Pos.Dev. efsta recommends sending it on every POS
 * start; the EFR ignores a body whose values did not change.
 * https://docs.efsta.eu/efr/api (setCfg)
 *
 * Sending it is optional (setting "send_config", off by default): many
 * installations keep this data in the EFR profile or efsta portal, and a
 * cash register should not overwrite it without being asked to.
 *
 * Country rules (x-efr-mandatory-countries):
 *   Cmp.TIN        DE (Steuernummer)        - from the company number setting
 *   Cmp.Org        SE (organisation number) - from the company number setting
 *   Trm.SWVersion  DE, FR, SE
 *   Trm.HWModel    DE, SE
 *   Dev[]          DE: Id, HW, HWModel, SW, SWVersion, Serial of each device
 */

const os = require('node:os');
const crypto = require('node:crypto');
const { countryProfile } = require('./efr-countries');

function clean(value, max = 120) {
  const text = String(value === undefined || value === null ? '' : value);
  let out = '';
  for (const character of text) {
    const code = character.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : character;
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, max);
}

function put(target, key, value, max) {
  const text = clean(value, max);
  if (text) {
    target[key] = text;
  }
}

/*
 * The id a handheld goes by at the EFR, in Cfg.Dev[].Id and Pos.Dev alike.
 * Pairing allows 64 characters, the EFR field 40: a longer id keeps its start
 * and gets a hash of the whole id, so two ids that share 40 characters stay
 * two devices.
 */
function deviceRef(deviceId) {
  const full = clean(deviceId, 200);
  if (full.length <= 40) {
    return full;
  }
  const hash = crypto.createHash('sha256').update(full).digest('hex').slice(0, 8);
  return `${full.slice(0, 31)}-${hash}`;
}

function softwareVersion() {
  try {
    return clean(require('../../package.json').version, 40);
  } catch {
    return '';
  }
}

/* The machine Posnic runs on, as far as Node can tell. */
function hostHardware() {
  return {
    HW: clean(os.type(), 60) || 'PC',
    HWModel: clean(`${os.platform()} ${os.arch()}`, 60),
  };
}

/**
 * The Cfg body for one till.
 *
 * @param {object} settings  stored EFR settings (country already resolved)
 * @param {object} branch    the branch document
 * @param {object[]} handsets  the branch's paired, not revoked handsets
 * @param {{ version?: string, hardware?: object }} [options] for tests
 */
function buildConfig(settings = {}, branch = {}, handsets = [], options = {}) {
  const country = String(settings.country || '').toUpperCase();
  const profile = countryProfile(country);
  const cmp = {};
  put(cmp, 'Nam', branch.branch_name, 120);
  put(cmp, 'Adr', branch.store_address, 120);
  put(cmp, 'Zip', branch.pincode, 20);
  put(cmp, 'City', branch.city, 60);
  // ZZ (journal only) is not a country; the EFR knows its own country anyway.
  if (/^[A-Z]{2}$/.test(country) && country !== 'ZZ') {
    cmp.Ctry = country;
  }
  put(cmp, 'TaxId', settings.tax_id || branch.branch_gstin_number, 40);
  if (profile.companyNumber) {
    put(cmp, profile.companyNumber, settings.company_number, 40);
  }

  const loc = { TL: clean(settings.tl, 40) || '1' };
  put(loc, 'Nam', branch.branch_name, 120);
  put(loc, 'Adr', branch.store_address, 120);
  put(loc, 'Zip', branch.pincode, 20);
  put(loc, 'City', branch.city, 60);

  const hardware = options.hardware || hostHardware();
  const trm = {
    TT: clean(settings.tt, 40) || '1',
    SW: 'Posnic',
  };
  put(trm, 'SWVersion', options.version ?? softwareVersion(), 40);
  put(trm, 'HW', hardware.HW, 60);
  put(trm, 'HWModel', hardware.HWModel, 60);

  const cfg = { Cmp: cmp, Loc: loc, Trm: trm };
  if (profile.inputDevice) {
    cfg.Dev = (Array.isArray(handsets) ? handsets : [])
      .filter((device) => device && device.device_id && !device.revoked)
      .map((device) => {
        const dev = { Id: deviceRef(device.device_id) };
        put(dev, 'HW', device.platform || 'Handheld', 60);
        put(dev, 'HWModel', device.model || device.platform || 'Handheld', 60);
        put(dev, 'SW', device.app || 'Posnic', 60);
        put(dev, 'SWVersion', device.app_version || 'unknown', 40);
        dev.Serial = dev.Id;
        return dev;
      });
  }
  return { Cfg: cfg };
}

module.exports = { buildConfig, deviceRef };
