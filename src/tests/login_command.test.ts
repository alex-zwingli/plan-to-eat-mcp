// Offline tests for `plan-to-eat login`. The browser is a small script that
// records how it was started, and `fetch` is stubbed. Cookie values are made up.

import { afterEach, beforeEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { login } from '../cli/login.js';

const ENV = ['PLAN_TO_EAT_SESSION_FILE', 'PLAN_TO_EAT_BROWSER', 'FAKE_LOG', 'FAKE_VALUE', 'FAKE_BREAK'] as const;

// Started normally it quits at once, as if the user had. Started for reading, it
// answers the three DevTools commands `login` sends.
const FAKE_BROWSER = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
if (args.includes('--remote-debugging-pipe') && !process.env.FAKE_BREAK) {
  const results = {
    'Target.createTarget': { targetId: 't' },
    'Target.attachToTarget': { sessionId: 's' },
    'Network.getCookies': { cookies: [{ name: 'plan_view', value: 'month' }, { name: '_plantoeat_4', value: process.env.FAKE_VALUE }] },
  };
  fs.createReadStream(null, { fd: 3 }).on('data', (d) => {
    for (const m of d.toString().split('\\0').filter(Boolean)) {
      const { id, method } = JSON.parse(m);
      fs.writeSync(4, JSON.stringify({ id, result: results[method] }) + '\\0');
    }
  });
}
`;

const realFetch = globalThis.fetch;
const realLog = console.log;
const realError = console.error;
const realEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let dir: string;
let file: string;
let printed: string;

const starts = (): string[][] =>
  fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
const profileOf = (args: string[]): string => args[0].replace('--user-data-dir=', '');

describe('login command', { skip: process.platform === 'win32' }, () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pte-login-test-'));
    file = path.join(dir, 'session.json');
    const browser = path.join(dir, 'browser');
    fs.writeFileSync(browser, FAKE_BROWSER, { mode: 0o755 });
    process.env.PLAN_TO_EAT_SESSION_FILE = file;
    process.env.PLAN_TO_EAT_BROWSER = browser;
    process.env.FAKE_LOG = path.join(dir, 'log');
    process.env.FAKE_VALUE = 'good';
    delete process.env.FAKE_BREAK;
    printed = '';
    console.log = console.error = (...args: unknown[]) => { printed += `${args.join(' ')}\n`; };
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const { Cookie } = init.headers as Record<string, string>;
      return Cookie === '_plantoeat_4=good'
        ? new Response('{"friends":0,"queued":0,"frozen":0}', { status: 200 })
        : new Response('', { status: 302 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.error = realError;
    for (const k of ENV) {
      if (realEnv[k] === undefined) delete process.env[k];
      else process.env[k] = realEnv[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('saves the session, prints no cookie, and deletes the profile', async () => {
    await login();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { cookies: { _plantoeat_4: 'good' } });
    assert.ok(!printed.includes('good'));
    assert.equal(fs.existsSync(profileOf(starts()[0])), false);
  });

  it('leaves the sign-in window unautomated and the read offline', async () => {
    await login();
    const [signIn, read] = starts();
    assert.equal(profileOf(signIn), profileOf(read));
    assert.equal(signIn.at(-1), 'https://app.plantoeat.com/login');
    assert.ok(!signIn.some((a) => /remote-debugging|automation|headless/i.test(a)));
    assert.ok(read.includes('--host-resolver-rules=MAP * ~NOTFOUND'));
  });

  it('keeps the old session when the window was not signed in', async () => {
    fs.writeFileSync(file, 'old');
    process.env.FAKE_VALUE = 'anonymous';
    await assert.rejects(login(), (e: Error) => /not signed in/.test(e.message) && !e.message.includes('anonymous'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
    assert.equal(fs.existsSync(profileOf(starts()[0])), false);
  });

  it('gives up cleanly when the browser quits instead of answering', async () => {
    process.env.FAKE_BREAK = '1';
    await assert.rejects(login(), /Could not read the session back/);
    assert.equal(fs.existsSync(profileOf(starts()[0])), false);
  });

  it('says so when the configured browser is missing', async () => {
    process.env.PLAN_TO_EAT_BROWSER = path.join(dir, 'nope');
    await assert.rejects(login(), /does not exist/);
  });
});
