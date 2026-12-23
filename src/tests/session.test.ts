// Offline tests for signing in with a browser session. `fetch` is stubbed and
// the session file lives in a temp directory. All cookie values are made up.

import { afterEach, beforeEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseCookieHeader, PlanToEat, SignInRequiredError } from '../core/client.js';
import { createSession, importBrowserSession, MissingCredentialsError } from '../core/session.js';

const ENV = ['PLAN_TO_EAT_USERNAME', 'PLAN_TO_EAT_PASSWORD', 'PLAN_TO_EAT_SESSION_FILE'] as const;
const LOGIN_PAGE = '<meta name="csrf-token" content="t"><div class="cf-turnstile"></div>';

const realFetch = globalThis.fetch;
const realEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let dir: string;
let file: string;
/** `_plantoeat_4` values the fake server accepts. */
let live: Set<string>;
let logins: number;

const saved = (): Record<string, string> => JSON.parse(fs.readFileSync(file, 'utf8')).cookies;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pte-session-'));
  file = path.join(dir, 'session.json');
  for (const k of ENV) delete process.env[k];
  process.env.PLAN_TO_EAT_SESSION_FILE = file;
  live = new Set(['good']);
  logins = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    if (pathname === '/login') {
      if (init.method === 'POST') logins += 1;
      return new Response(LOGIN_PAGE, { status: 200 });
    }
    const cookie = (init.headers as Record<string, string>).Cookie;
    const value = /_plantoeat_4=([^;]*)/.exec(cookie)?.[1] ?? '';
    if (!live.has(value)) return new Response('', { status: 302, headers: { location: '/logout?login=true' } });
    return new Response(JSON.stringify({ friends: 0, queued: 0, frozen: 0 }), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV) {
    if (realEnv[k] === undefined) delete process.env[k];
    else process.env[k] = realEnv[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseCookieHeader', () => {
  it('keeps only Plan to Eat cookies, with or without the header name', () => {
    const expected = { cookies: { _plantoeat_4: 'a%2Bb==--c', ptermid2: '7', ptermxt2: 'x' } };
    const value = '_ga=GA1.1; _plantoeat_4=a%2Bb==--c; cf_clearance=z; ptermid2=7; ptermxt2=x';
    assert.deepEqual(parseCookieHeader(value), expected);
    assert.deepEqual(parseCookieHeader(`Cookie: ${value}\n`), expected);
  });

  it('rejects anything else without echoing it', () => {
    for (const input of ['', 'hunter2', '_ga=hunter2', '_plantoeat_4=']) {
      assert.throws(() => parseCookieHeader(input), (e: Error) =>
        /No Plan to Eat cookies/.test(e.message) && !e.message.includes('hunter2'));
    }
  });
});

describe('importBrowserSession', () => {
  it('saves a session Plan to Eat accepts, readable only by the owner', async () => {
    fs.writeFileSync(file, '{}', { mode: 0o644 });
    assert.equal(await importBrowserSession('_plantoeat_4=good'), file);
    assert.deepEqual(saved(), { _plantoeat_4: 'good' });
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('leaves the saved session alone when the new one is rejected', async () => {
    await importBrowserSession('_plantoeat_4=good');
    await assert.rejects(importBrowserSession('_plantoeat_4=stale'), SignInRequiredError);
    assert.deepEqual(saved(), { _plantoeat_4: 'good' });
  });

  it('refuses when saved sessions are disabled', async () => {
    process.env.PLAN_TO_EAT_SESSION_FILE = '';
    await assert.rejects(importBrowserSession('_plantoeat_4=good'), /disables saved sessions/);
  });
});

describe('createSession', () => {
  it('works from a saved session with no credentials', async () => {
    await importBrowserSession('_plantoeat_4=good');
    const session = createSession();
    await session.ensure();
    assert.equal((await session.pte.getCounts()).frozen, 0);
  });

  it('asks for sign-in when there is nothing to use, then picks up an import', async () => {
    const session = createSession();
    await assert.rejects(session.ensure(), MissingCredentialsError);
    await importBrowserSession('_plantoeat_4=good');
    await session.ensure();
  });

  it('recovers from expiry mid-run once a new session is imported', async () => {
    await importBrowserSession('_plantoeat_4=good');
    const session = createSession();
    await session.ensure();

    live = new Set(['newer']);
    await assert.rejects(session.pte.getCounts(), SignInRequiredError);
    // Writes fetch a CSRF token first; that path has to say the same thing.
    await assert.rejects(session.pte.deleteRecipe(1), SignInRequiredError);

    await importBrowserSession('_plantoeat_4=newer');
    session.persist(); // still holds the old cookies: must not overwrite the import
    assert.deepEqual(saved(), { _plantoeat_4: 'newer' });
    await session.ensure();
    await session.pte.getCounts();
  });

  it('does not leak a malformed session file into the warning', async () => {
    fs.writeFileSync(file, 'hunter2');
    const warnings: string[] = [];
    await assert.rejects(createSession((m) => warnings.push(m)).ensure(), SignInRequiredError);
    assert.deepEqual(warnings, ['could not load session file: not valid JSON']);
  });

  it('prefers a saved session over the password', async () => {
    await importBrowserSession('_plantoeat_4=good');
    process.env.PLAN_TO_EAT_USERNAME = 'you@example.com';
    process.env.PLAN_TO_EAT_PASSWORD = 'pw';
    await createSession().ensure();
    assert.equal(logins, 0);
  });

  it('explains the browser check when password login is blocked', async () => {
    process.env.PLAN_TO_EAT_USERNAME = 'you@example.com';
    process.env.PLAN_TO_EAT_PASSWORD = 'pw';
    await assert.rejects(createSession().ensure(), (e: Error) =>
      e instanceof SignInRequiredError && /browser check/.test(e.message) && /plan-to-eat login/.test(e.message));
    assert.equal(logins, 1);
    assert.equal(fs.existsSync(file), false);
  });
});

describe('PlanToEat.login', () => {
  it('still reports other failures by status', async () => {
    globalThis.fetch = (async () => new Response('<meta name="csrf-token" content="t">', { status: 200 })) as typeof fetch;
    await assert.rejects(new PlanToEat().login('a', 'b'), /Login failed: status 200/);
  });
});
