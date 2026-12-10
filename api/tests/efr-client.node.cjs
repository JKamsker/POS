'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEfrClient, parseTraC, RC } = require('../src/services/efr-client');

function reply(status, payload) {
  return { status, json: async () => payload };
}

test('register posts JSON to /register and reads OK with fiscal data', async () => {
  const calls = [];
  const client = createEfrClient(
    { url: 'http://localhost:5618/' },
    {
      transport: async (url, options) => {
        calls.push({ url, ...options });
        return reply(200, {
          TraC: {
            SQ: '1537030',
            Result: { RC: 'OK' },
            ESR: { D: '2024-08-01T10:50:30', FN: '001/1/1', TN: '7' },
            Fis: {
              Code: 'V0;001/1;Kassenbeleg-V1',
              Tag: [{ Label: 'TrNr:', Value: '3', Name: 'TID' }],
            },
          },
        });
      },
    }
  );
  const result = await client.register({ Tra: { ESR: { D: 'x' } } });
  assert.equal(calls[0].url, 'http://localhost:5618/register');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].redirect, 'error');
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].body), { Tra: { ESR: { D: 'x' } } });
  assert.equal(result.rc, RC.OK);
  assert.equal(result.fn, '001/1/1');
  assert.equal(result.tn, '7');
  assert.equal(result.fis.code, 'V0;001/1;Kassenbeleg-V1');
  assert.deepEqual(result.fis.tags, [{ name: 'TID', label: 'TrNr:', value: '3' }]);
});

test('restart goes to /restart and reports #DUPLICATE as OK', async () => {
  let seen;
  const client = createEfrClient(
    {},
    {
      transport: async (url) => {
        seen = url;
        return reply(200, {
          TraC: { Result: { RC: 'OK', ErrorCode: '#DUPLICATE' }, ESR: { FN: '9' } },
        });
      },
    }
  );
  const result = await client.restart({});
  assert.equal(seen, 'http://localhost:5618/restart');
  assert.equal(result.rc, RC.OK);
  assert.equal(result.errorCode, '#DUPLICATE');
});

test('NO (406) and BAD (400) are read from the body, not the status', async () => {
  const no = createEfrClient(
    {},
    {
      transport: async () =>
        reply(406, {
          TraC: { Result: { RC: 'NO', ErrorCode: '#OFFLINE', UserMessage: 'offline' } },
        }),
    }
  );
  const bad = createEfrClient(
    {},
    {
      transport: async () =>
        reply(400, { TraC: { Result: { RC: 'BAD', Warning: 'e-#PARSE broken' } } }),
    }
  );
  const r1 = await no.register({});
  assert.equal(r1.rc, RC.NO);
  assert.equal(r1.userMessage, 'offline');
  const r2 = await bad.register({});
  assert.equal(r2.rc, RC.BAD);
  assert.deepEqual(r2.warnings, ['e-#PARSE broken']);
});

test('no answer is UNKNOWN, never an exception', async () => {
  const refused = createEfrClient(
    {},
    {
      transport: async () => {
        throw new Error('ECONNREFUSED');
      },
    }
  );
  assert.equal((await refused.register({})).rc, RC.UNKNOWN);
  const locked = createEfrClient({}, { transport: async () => reply(423, null) });
  assert.equal((await locked.register({})).rc, RC.UNKNOWN);
  const slow = createEfrClient(
    { timeoutMs: 20 },
    {
      transport: (url, options) =>
        new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    }
  );
  const result = await slow.register({});
  assert.equal(result.rc, RC.UNKNOWN);
  assert.deepEqual(result.warnings, ['timeout']);
});

test('only plain http(s) URLs without credentials are accepted', () => {
  assert.throws(() => createEfrClient({ url: 'file:///etc/passwd' }), /efr_url_invalid/);
  assert.throws(() => createEfrClient({ url: 'http://user:pw@host:5618' }), /efr_url_invalid/);
  assert.equal(
    createEfrClient({ url: 'https://efr.local:5618/base/' }).baseUrl,
    'https://efr.local:5618/base'
  );
});

test('parseTraC accepts the unwrapped form and rejects garbage', () => {
  assert.equal(parseTraC({ Result: { RC: 'OK' } }).rc, RC.OK);
  assert.equal(parseTraC({ hello: 1 }), null);
  assert.equal(parseTraC(null), null);
});
