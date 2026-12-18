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

test('Fis.FN is kept as deviceFn next to ESR.FN', () => {
  const both = parseTraC({ Result: { RC: 'OK' }, ESR: { FN: 'E1' }, Fis: { FN: 'D1' } });
  assert.equal(both.fn, 'E1');
  assert.equal(both.deviceFn, 'D1');
  const only = parseTraC({ Result: { RC: 'OK' }, Fis: { FN: 'D2' } });
  assert.equal(only.fn, 'D2');
  assert.equal(only.deviceFn, 'D2');
});

test('a malformed Fis.Tag is dropped: the answer stays OK, never a rejection', async () => {
  for (const Tag of [[null], [1], null]) {
    const payload = { TraC: { Result: { RC: 'OK' }, Fis: { Tag } } };
    const client = createEfrClient({}, { transport: async () => reply(200, payload) });
    const result = await client.register({});
    assert.equal(result.rc, RC.OK);
    assert.equal(result.fis.tags.length, 0);
  }
  assert.equal(parseTraC({ Result: { RC: 'OK' }, Fis: { Tag: { Name: 'a' } } }).fis.tags.length, 1);
  assert.equal(
    parseTraC({
      Result: {
        get RC() {
          throw new Error('boom');
        },
      },
    }),
    null
  );
});

test('a stalled body is a timeout, not an answer', async () => {
  const stalled = {
    status: 200,
    json: () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
  };
  const client = createEfrClient({}, { transport: async () => stalled });
  const result = await client.register({});
  assert.equal(result.rc, RC.UNKNOWN);
  assert.deepEqual(result.warnings, ['timeout']);
  const state = await client.state();
  assert.equal(state.reachable, false);
  assert.equal(state.error, 'timeout');
  // a non-JSON body is still just an unusable answer
  const html = { status: 200, json: () => Promise.reject(new SyntaxError('x')) };
  const plain = createEfrClient({}, { transport: async () => html });
  assert.equal((await plain.state()).reachable, true);
});

test('parseTraC accepts the unwrapped form and rejects garbage', () => {
  assert.equal(parseTraC({ Result: { RC: 'OK' } }).rc, RC.OK);
  assert.equal(parseTraC({ hello: 1 }), null);
  assert.equal(parseTraC(null), null);
});

test('object warnings are readable and a bad Fis tag does not discard the answer', () => {
  const parsed = parseTraC({
    TraC: {
      Result: { RC: 'OK', Warning: [{ Message: 'low paper' }, { Code: 7 }] },
      Fis: { Tag: [null, { Name: 'a', Label: 'A', Value: '1' }, 'x'] },
    },
  });
  assert.equal(parsed.rc, RC.OK);
  assert.deepEqual(parsed.warnings, ['low paper', '{"Code":7}']);
  assert.equal(parsed.fis.tags.length, 1);
});

test('state() never echoes the raw /state payload', async () => {
  const client = createEfrClient({}, { transport: async () => reply(200, { secret: 'x' }) });
  assert.deepEqual(await client.state(), { reachable: true, status: 200 });
});
