// What goes back to the caller is matched against whole secrets only (docs/security.md, "Threat model"). The system's data is
// passed on as it came: a text that only shares some characters with a secret is ordinary data, so nothing in it is
// replaced and nothing is withheld, and the answer is the same whatever the secrets of the instance. That holds for
// each secret an instance has: the client secret, the refresh token, the access token Google gives, and a refresh
// token Google rotates. The whole secret, in each of its forms, is still removed, and audit records still have every
// piece of it redacted.
import { describe, expect, it, vi } from 'vitest';
import { FRAGMENT_LENGTH, redactDeep, SecretRedactor } from '../src/errors.js';
import { createGoogleGateway } from '../src/gateway.js';
import { writeAuditEvent } from '../src/google/audit.js';
import { resolveInstancePolicy, runInCallScope } from '../src/google/policy.js';
import { TOKEN_URL, tokenAnswer } from './helpers.js';

/** Made-up, vendor-like secrets that our own texts share nothing with, and a second set for a second instance. */
const SECRETS = {
  clientSecret: 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU', // gitleaks:allow
  refreshToken: 'Hd3Lc8yRn4TbWm9Kv2Xp7qZUeQ1sGf6J', // gitleaks:allow
  accessToken: 'Wm4Tb9Kv2Xp7qZUeHd3Lc8yRn1sGf6JQ', // gitleaks:allow
  rotated: 'Kv2Xp7qZUeQ1sGf6JHd3Lc8yRn4TbWm9',
};
const OTHER = {
  clientSecret: 'Yc6Nd1qVw5Lr8Ft3Bp0Mk7Sj2Hg9Xz4A', // gitleaks:allow
  refreshToken: 'Bp0Mk7Sj2Hg9Xz4AYc6Nd1qVw5Lr8Ft3', // gitleaks:allow
  accessToken: 'Lr8Ft3Bp0Mk7Sj2Hg9Xz4AYc6Nd1qVw5', // gitleaks:allow
  rotated: 'Sj2Hg9Xz4AYc6Nd1qVw5Lr8Ft3Bp0Mk7',
};
type Secrets = typeof SECRETS;
const NAMES = Object.keys(SECRETS) as Array<keyof Secrets>;
/** A secret with a quote, a backslash and a slash, so each of its encoded forms differs. */
const ODD = 'Zq7"pX2\\vK9/mWb4+TnR8=yLc3';
const MARKER = '‹redacted›';
const SHEET = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A gateway whose token endpoint gives `secrets.accessToken` and rotates to `secrets.rotated`; every range has `values`. */
function gatewayFor(secrets: Secrets, values: unknown[][], records?: unknown[]) {
  return createGoogleGateway({
    clientId: 'test-client-id.example',
    clientSecret: secrets.clientSecret,
    refreshToken: secrets.refreshToken,
    maxAttempts: 1,
    fetchImpl: async input =>
      String(input).startsWith(TOKEN_URL)
        ? json(tokenAnswer({ access_token: secrets.accessToken, refresh_token: secrets.rotated }))
        : json({ range: 'A1:C3', majorDimension: 'ROWS', values }),
    policy: { enableWrites: true, ...(records ? { audit: record => void records.push(record) } : {}) },
  });
}

const readRange = (gw: ReturnType<typeof gatewayFor>) => gw.callTool('read_range', { spreadsheet: SHEET, range: 'A1:C3' });

/** Every piece of FRAGMENT_LENGTH characters of a value. */
function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + FRAGMENT_LENGTH <= value.length; i += 1) out.push(value.slice(i, i + FRAGMENT_LENGTH));
  return out;
}

describe('an answer that holds a piece of a secret', () => {
  it.each(NAMES)('is passed on unchanged, as data and as text (%s)', async name => {
    const secret = SECRETS[name];
    const values = [[secret.slice(0, 6), secret.slice(5, 17), secret.slice(0, -1)], pieces(secret)];
    const result = await readRange(gatewayFor(SECRETS, values));
    expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
    expect(result.structuredContent).toEqual({ range: 'A1:C3', values, rowCount: 2 });
    expect(result.content[0]?.text.endsWith(JSON.stringify(result.structuredContent))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it.each(NAMES)('is the same answer whatever the secrets of the instance (%s)', async name => {
    const secret = SECRETS[name];
    // Many short values that share five characters with the secret; one of them shares six.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const values = [[...alphabet].map(next => `${secret.slice(0, 5)}${next}`)];
    expect(values[0]!.filter(value => secret.includes(value))).toHaveLength(1);
    const result = await readRange(gatewayFor(SECRETS, values));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ range: 'A1:C3', values, rowCount: 1 });
    expect(result).toEqual(await readRange(gatewayFor(OTHER, values)));
  });

  it.each(NAMES)('is not changed in an error text either: an unknown tool and an unknown field are named as they came (%s)', async name => {
    const piece = SECRETS[name].slice(4, 12);
    for (const call of [
      (gw: ReturnType<typeof gatewayFor>) => gw.callTool(`get_event_${piece}`, {}),
      (gw: ReturnType<typeof gatewayFor>) => gw.callTool('get_event', { eventId: 'e1', [piece]: 1 }),
    ]) {
      const result = await call(gatewayFor(SECRETS, []));
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain(piece);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(result).toEqual(await call(gatewayFor(OTHER, [])));
    }
  });
});

describe('the whole secret', () => {
  it.each(NAMES)('is still removed in each of its forms, from values and texts (%s)', async name => {
    const secret = SECRETS[name];
    const encoded = encodeURIComponent(secret);
    const values = [[`before ${secret} after`, `https://shop.example/?k=${encoded}`, JSON.stringify({ k: secret })]];
    const result = await readRange(gatewayFor(SECRETS, values));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      range: 'A1:C3',
      values: [[`before ${MARKER} after`, `https://shop.example/?k=${MARKER}`, `{"k":"${MARKER}"}`]],
      rowCount: 1,
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('is still removed in each of its forms when it has a quote, a backslash and a slash', async () => {
    const secrets = { ...SECRETS, refreshToken: ODD };
    const encoded = encodeURIComponent(ODD);
    const escaped = JSON.stringify(ODD).slice(1, -1);
    const values = [[`before ${ODD} after`, `https://shop.example/?k=${encoded}`, JSON.stringify({ k: ODD })]];
    const result = await readRange(gatewayFor(secrets, values));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      range: 'A1:C3',
      values: [[`before ${MARKER} after`, `https://shop.example/?k=${MARKER}`, `{"k":"${MARKER}"}`]],
      rowCount: 1,
    });
    const serialised = JSON.stringify(result);
    for (const form of [ODD, encoded, escaped]) expect(serialised).not.toContain(form);
  });

  it.each(NAMES)('is still removed from an error text (%s)', async name => {
    const secret = SECRETS[name];
    const gw = gatewayFor(SECRETS, []);
    // The access token and the rotated refresh token are known once a call has fetched them.
    await readRange(gw);
    const result = await gw.callTool(`get_event ${secret}`, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(MARKER);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe('audit records', () => {
  it.each(NAMES)('still have every piece of the secret redacted: they never go back to the caller (%s)', async name => {
    const secret = SECRETS[name];
    const records: unknown[] = [];
    const piece = secret.slice(4, 12);
    const gw = gatewayFor(SECRETS, [['x']], records);
    await gw.callTool('read_range', { spreadsheet: SHEET, range: 'A1:C3' }, { caller: `person ${piece}`, requestId: 'r1' });
    await gw.callTool(`get_event_${piece}`, {}, { caller: 'person-1', requestId: 'r2' });
    expect(records.length).toBeGreaterThan(1);
    const written = JSON.stringify(records);
    expect(written).toContain(MARKER);
    expect(pieces(secret).filter(part => written.includes(part))).toEqual([]);
  });

  it('gives the tool back in the error of a refused write with the whole secret removed only', async () => {
    const secret = SECRETS.clientSecret;
    const piece = secret.slice(4, 12);
    const redactor = new SecretRedactor().addSecret(secret);
    const policy = resolveInstancePolicy(
      {
        audit: () => {
          throw new Error('sink is down');
        },
      },
      [],
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let message = '';
    try {
      await runInCallScope({ policy, redactor }, () =>
        writeAuditEvent({ requestId: 'r1', tool: `get_${piece}_${secret}`, action: 'start' }, { required: true }),
      );
    } catch (error) {
      message = (error as Error).message;
    } finally {
      stderr.mockRestore();
    }
    expect(message).toBe(`Audit log is not writable on this instance; get_${piece}_${MARKER} was not run.`);
  });
});

describe('SecretRedactor', () => {
  it('matches and redacts whole secrets only; forRecords also takes every piece', () => {
    const key = SECRETS.refreshToken;
    const redactor = new SecretRedactor().addSecret(key);
    const piece = key.slice(0, 12);
    expect(redactor.matches(piece)).toBe(false);
    expect(redactor.redact(`a ${piece} b`)).toBe(`a ${piece} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor)).toEqual({ [piece]: [piece] });
    expect(redactor.matches(`a ${key} b`)).toBe(true);
    expect(redactor.redact(`a ${key} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [key]: [key] }, redactor)).toEqual({ [MARKER]: [MARKER] });

    expect(redactor.forRecords.matches(piece)).toBe(true);
    expect(redactor.forRecords.redact(`a ${piece} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.forRecords.redact(`a ${key} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor.forRecords)).toEqual({ [MARKER]: [MARKER] });
  });

  it('replaces the longer of two secrets first, so one that contains another is removed whole', () => {
    const key = SECRETS.clientSecret;
    const redactor = new SecretRedactor().addSecret(key.slice(0, 16)).addSecret(key);
    expect(redactor.redact(`a ${key} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.redact(`a ${key.slice(0, 16)} b`)).toBe(`a ${MARKER} b`);
  });

  it('matches a derived value whole and never by piece, in records either, also after a secret is removed', () => {
    // Base64 of a public id and the secret: its beginning is known to anyone who knows the id.
    const derived = Buffer.from(`public-client-id:${SECRETS.clientSecret}`).toString('base64');
    const redactor = new SecretRedactor().addSecret(SECRETS.clientSecret).addDerived(derived).addSecret(SECRETS.accessToken);
    // An expired access token is let go; the rest is rebuilt, the derived value as derived.
    redactor.removeSecret(SECRETS.accessToken);
    expect(redactor.matches(SECRETS.accessToken)).toBe(false);
    expect(redactor.forRecords.matches(SECRETS.accessToken.slice(0, 8))).toBe(false);
    expect(redactor.matches(derived)).toBe(true);
    expect(redactor.redact(`Basic ${derived}`)).toBe(`Basic ${MARKER}`);
    for (const view of [redactor, redactor.forRecords]) {
      for (const part of [derived.slice(0, 12), derived.slice(8, 30), derived.slice(-12)]) {
        expect(view.matches(part), part).toBe(false);
        expect(view.redact(`a ${part} b`), part).toBe(`a ${part} b`);
      }
    }
    // The secret itself is still taken by piece in records.
    expect(redactor.forRecords.matches(SECRETS.clientSecret.slice(0, 8))).toBe(true);
  });

  it('checks a new token against our own fixed texts by piece, as before', () => {
    // A token Google gives is refused when it shares a piece with the fallbacks or the tool list (src/gateway.ts).
    const own = new SecretRedactor().addSecret('xx-get_event-yy-0123456789').forRecords;
    expect(own.matches('google_get_event')).toBe(true);
    expect(new SecretRedactor().addSecret('xx-get_event-yy-0123456789').matches('google_get_event')).toBe(false);
  });
});
