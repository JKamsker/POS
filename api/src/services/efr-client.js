'use strict';

/*
 * TRANSPORT TO THE efsta FISCAL REGISTER (EFR).
 *
 * The EFR is a local web service (default port 5618) that signs or reports
 * every receipt to the country's fiscal system. Posnic talks to it only
 * through its public API (https://docs.efsta.eu/efr/api):
 *
 *   POST /register   every business case: sale, void, refund, report ...
 *   POST /restart    the same body, resent after an uncertain outcome. The EFR
 *                    answers the stored result with ErrorCode #DUPLICATE when
 *                    the transaction was already registered, so a retry can
 *                    never register a receipt twice.
 *   GET  /state      health, used by the settings page, and the country the
 *                    EFR build is for (State.Country).
 *   POST /cfg        company, location, terminal and input-device data for
 *                    the receipt header (Cfg). Optional; see efr-config.js.
 *
 * Every answer carries Result.RC:
 *
 *   OK   registered - print the fiscal data on the receipt
 *   NO   not registered now, a later retry may succeed (HTTP 406)
 *   BAD  invalid data, retrying the same body cannot help (HTTP 400)
 *
 * A request that never got an answer (timeout, connection refused, a reply
 * that is not a TraC) is UNKNOWN: the EFR may or may not have registered it.
 * The caller must resend it with /restart, never with /register.
 *
 * The EFR documents a 10 second response time; fiscal-printer countries may
 * take up to 30 seconds, so the timeout is configurable.
 */

const RC = Object.freeze({ OK: 'OK', NO: 'NO', BAD: 'BAD', UNKNOWN: 'UNKNOWN' });

const DEFAULT_URL = 'http://localhost:5618';
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TIMEOUT_MS = 120000;

function normalizeBaseUrl(raw) {
  let text = String(raw || '').trim();
  if (!text) {
    text = DEFAULT_URL;
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw Object.assign(new Error('efr_url_invalid'), { code: 'efr_url_invalid' });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Object.assign(new Error('efr_url_invalid'), { code: 'efr_url_invalid' });
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function normalizeTimeout(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.round(value), MAX_TIMEOUT_MS);
}

/* Tag arrives as an array, a single object, or not at all. */
function asArray(value) {
  if (Array.isArray(value)) {
    return value;
  }
  if (value && typeof value === 'object') {
    return [value];
  }
  return [];
}

function text(value) {
  if (value === undefined || value === null) {
    return '';
  }
  return String(value);
}

function warningText(value) {
  if (value && typeof value === 'object') {
    const message = value.Message || value.Text || value.UserMessage;
    if (message) {
      return String(message);
    }
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return text(value);
}

/*
 * The parts of a TraC Posnic keeps. Fis is country specific: everything the
 * receipt must show is in Fis.Code (print as QR code) and Fis.Tag (print each
 * Label and Value). Anything else in Fis is kept as-is for later use.
 */
function parseTraC(payload) {
  try {
    return readTraC(payload);
  } catch {
    // Never throw on a malformed answer: the caller treats null as UNKNOWN.
    return null;
  }
}

function readTraC(payload) {
  // TraC answers a Tra; TraSC answers the German start of a transaction (TraS).
  const trac =
    payload && typeof payload === 'object' ? payload.TraC || payload.TraSC || payload : null;
  const result = trac && typeof trac.Result === 'object' ? trac.Result : null;
  if (!result || !result.RC) {
    return null;
  }
  const esr = trac.ESR && typeof trac.ESR === 'object' ? trac.ESR : {};
  const fis = trac.Fis && typeof trac.Fis === 'object' ? trac.Fis : null;
  const rawTags = asArray(fis?.Tag);
  // A malformed tag is dropped; the answer itself stays valid.
  const tags = rawTags.filter((tag) => tag && typeof tag === 'object');
  const warnings = asArray(result.Warning).map(warningText);
  if (typeof result.Warning === 'string') {
    warnings.splice(0, warnings.length, result.Warning);
  }
  return {
    rc: [RC.OK, RC.NO, RC.BAD].includes(result.RC) ? result.RC : RC.UNKNOWN,
    errorCode: text(result.ErrorCode),
    userMessage: text(result.UserMessage),
    warnings,
    sq: text(trac.SQ),
    // Fiscal-printer countries (IT) return the fiscal number in Fis.FN.
    fn: text(esr.FN || fis?.FN),
    // The number the fiscal device assigned, kept apart from ESR.FN.
    deviceFn: text(fis?.FN),
    tn: text(esr.TN),
    date: text(esr.D),
    fis: fis
      ? {
          tid: text(fis.TID),
          startDate: text(fis.StartD),
          code: text(fis.Code),
          tags: tags.map((tag) => ({
            name: text(tag.Name),
            label: text(tag.Label),
            value: text(tag.Value),
          })),
          raw: fis,
        }
      : null,
  };
}

function unknown(reason) {
  return {
    rc: RC.UNKNOWN,
    errorCode: '#UNREACHABLE',
    userMessage: '',
    warnings: [reason],
    sq: '',
    fn: '',
    deviceFn: '',
    tn: '',
    date: '',
    fis: null,
  };
}

/**
 * @param {{ url?: string, timeoutMs?: number }} config
 * @param {{ transport?: typeof fetch }} [options] transport is injectable for tests
 */
function createEfrClient(config = {}, { transport = globalThis.fetch } = {}) {
  const baseUrl = normalizeBaseUrl(config.url);
  const timeoutMs = normalizeTimeout(config.timeoutMs);

  async function call(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      const response = await transport(baseUrl + path, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: controller.signal,
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch (error) {
        if (controller.signal.aborted || error?.name === 'AbortError') {
          throw error;
        }
        payload = null;
      }
      return { status: response.status, payload };
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(path, body) {
    let answer;
    try {
      answer = await call('POST', path, body);
    } catch (error) {
      const reason = error && error.name === 'AbortError' ? 'timeout' : 'connection failed';
      return unknown(reason);
    }
    const parsed = parseTraC(answer.payload);
    if (parsed) {
      return parsed;
    }
    // 423 Locked: the EFR is still processing an earlier request.
    return unknown(`unexpected answer (HTTP ${answer.status})`);
  }

  return {
    baseUrl,
    timeoutMs,
    /** Register a transaction for the first time. */
    register(body) {
      return send('/register', body);
    },
    /** Resend a transaction whose earlier outcome is not known. */
    restart(body) {
      return send('/restart', body);
    },
    /**
     * EFR health for the settings page; never throws. Of the /state body only
     * the two-letter country is kept.
     */
    async state() {
      try {
        const answer = await call('GET', '/state');
        const out = { reachable: answer.status === 200, status: answer.status };
        const reported = answer.payload ? answer.payload.Country : '';
        const country = typeof reported === 'string' ? reported.trim().toUpperCase() : '';
        if (out.reachable && /^[A-Z]{2}$/.test(country)) {
          out.country = country;
        }
        return out;
      } catch (error) {
        return {
          reachable: false,
          status: 0,
          error: error?.name === 'AbortError' ? 'timeout' : 'connection failed',
        };
      }
    },
    /**
     * POST /cfg. The EFR answers RC OK even when it refused a section; that
     * shows only as an "e-" entry in Result.Warning. Never throws.
     */
    async config(body) {
      try {
        const answer = await call('POST', '/cfg', body);
        const result = answer.payload?.Result || answer.payload?.Cfg?.Result || null;
        const warnings = asArray(result?.Warning).map(warningText);
        if (typeof result?.Warning === 'string') {
          warnings.splice(0, warnings.length, result.Warning);
        }
        const errors = warnings.filter((entry) => /^e-/.test(entry));
        return {
          ok: answer.status === 200 && result?.RC === RC.OK && !errors.length,
          status: answer.status,
          rc: text(result?.RC),
          warnings: warnings.slice(0, 20).map((entry) => entry.slice(0, 200)),
          errors: errors.slice(0, 20).map((entry) => entry.slice(0, 200)),
        };
      } catch (error) {
        return {
          ok: false,
          status: 0,
          rc: '',
          warnings: [],
          errors: [error?.name === 'AbortError' ? 'timeout' : 'connection failed'],
        };
      }
    },
  };
}

module.exports = {
  RC,
  DEFAULT_URL,
  DEFAULT_TIMEOUT_MS,
  createEfrClient,
  parseTraC,
  normalizeBaseUrl,
};
