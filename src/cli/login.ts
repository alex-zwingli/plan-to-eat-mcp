// `plan-to-eat login`: open a browser window, let the user sign in, keep the
// session.
//
// Plan to Eat's login page has a Cloudflare check that automated browsers are
// not meant to pass, so nothing here automates the sign-in. It takes two steps:
//
//   1. Start the user's own Chrome (or Edge, Brave, Chromium) as a normal window
//      with an empty temporary profile. No debugging port, nothing attached.
//      The user signs in, then the browser quits.
//   2. Start it again on that profile, headless and with networking blocked,
//      only to ask it for the cookies it would send to Plan to Eat.
//
// The temporary profile is deleted afterwards. The user's everyday profile is
// never opened. As in `import-session`, never print a cookie.

import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { SignInRequiredError } from '../core/client.js';
import { importBrowserSession, sessionFilePath } from '../core/session.js';
import { UsageError } from './args.js';

export const LOGIN_COMMAND = 'login';

const APP = 'https://app.plantoeat.com';
const QUIT_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 30_000;

export function loginHelp(bin: string): string {
  return [
    `${bin} ${LOGIN_COMMAND}`,
    '',
    'Sign in to Plan to Eat in a browser window and save the session.',
    '',
    'Opens a separate, temporary window of Chrome, Edge, Brave or Chromium. Sign in',
    'there as usual, then come back to the terminal and press Enter. Your everyday',
    'browser profile is not touched, and your password is never seen by this command.',
    '',
    'Run it again when the session expires.',
    '',
    'Environment:',
    '  PLAN_TO_EAT_BROWSER  path to a Chromium-based browser, if yours is not found',
    '',
    `No such browser on this computer? Use \`${bin} import-session\`.`,
  ].join('\n');
}

function browserCandidates(): string[] {
  const { env, platform } = process;
  if (platform === 'darwin') {
    const apps = ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'];
    return ['/Applications', path.join(os.homedir(), 'Applications')].flatMap((dir) =>
      apps.map((app) => path.join(dir, `${app}.app`, 'Contents', 'MacOS', app)));
  }
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((d): d is string => Boolean(d));
    return [
      ['Google', 'Chrome', 'Application', 'chrome.exe'],
      ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
      ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
    ].flatMap((exe) => roots.map((root) => path.join(root, ...exe)));
  }
  const names = ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'brave-browser', 'chromium', 'chromium-browser'];
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return names.flatMap((name) => dirs.map((dir) => path.join(dir, name)));
}

function findBrowser(): string {
  const configured = process.env.PLAN_TO_EAT_BROWSER;
  const found = (configured ? [configured] : browserCandidates()).find((file) => fs.existsSync(file));
  if (found) return found;
  throw new UsageError(
    configured
      ? `PLAN_TO_EAT_BROWSER points to ${configured}, which does not exist.`
      : 'Could not find Chrome, Edge, Brave or Chromium. Set PLAN_TO_EAT_BROWSER to its path, ' +
        'or use `import-session` with another browser.',
  );
}

const profileArgs = (profile: string): string[] => [
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  // Encrypt this throwaway profile with a fixed key instead of asking for the
  // system keychain. Both starts must agree or the second can't read cookies.
  '--use-mock-keychain',
  '--password-store=basic',
];

/** Resolves when the process is gone; rejects if it could not start. */
function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('exit', () => resolve());
    child.once('error', (e) => reject(new UsageError(`could not start the browser: ${e.message}`)));
  });
}

async function quit(child: ChildProcess, gone: Promise<void>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM'); // a normal quit, which writes cookies to disk
  const force = setTimeout(() => {
    // Take the helper processes too; they would keep writing to the profile.
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }, QUIT_TIMEOUT_MS);
  await gone.catch(() => {});
  clearTimeout(force);
}

/** Step 1. Returns once the user is done and the browser has quit. */
async function signInWindow(browser: string, profile: string, cancelled: Promise<never>): Promise<void> {
  const child = spawn(browser, [...profileArgs(profile), `${APP}/login`], {
    stdio: 'ignore',
    detached: process.platform !== 'win32', // Ctrl+C should reach us, not the browser
  });
  const gone = exited(child);
  // On Windows a kill is never a clean quit, so there the user closes the window.
  const canQuit = process.platform !== 'win32' && process.stdin.isTTY;
  console.error('A browser window is opening. Sign in to Plan to Eat there.');
  console.error(canQuit
    ? 'When you can see your recipes, come back here and press Enter.'
    : 'When you can see your recipes, quit that browser window.');

  let rl: readline.Interface | undefined;
  const done: Promise<void>[] = [gone, cancelled];
  if (canQuit) {
    rl = readline.createInterface({ input: process.stdin, terminal: false });
    const lines = rl;
    done.push(new Promise((resolve) => { lines.once('line', () => resolve()); }));
  }
  try {
    await Promise.race(done);
  } finally {
    rl?.close();
    await quit(child, gone);
  }
}

/** Delete the temporary profile. It holds the session, so say so if we can't. */
async function deleteProfile(profile: string): Promise<void> {
  // Browser helper processes can outlive the main one briefly and still write.
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
      return;
    } catch {
      if (attempt === 20) {
        console.error(`warning: could not delete ${profile}. It holds your session, so please delete it yourself.`);
        return;
      }
      await new Promise((resolve) => { setTimeout(resolve, 250); });
    }
  }
}

interface Reply { id?: number; result?: Record<string, unknown>; error?: { message: string } }

/** Step 2. The `Cookie` header this profile would send to Plan to Eat. */
async function readCookieHeader(browser: string, profile: string, cancelled: Promise<never>): Promise<string> {
  const child = spawn(browser, [
    ...profileArgs(profile),
    '--headless',
    '--remote-debugging-pipe', // commands on fd 3, replies on fd 4; no open port
    '--no-startup-window',
    // The app session cookie has no expiry date, and a browser drops those on
    // start unless it is resuming the last session.
    '--restore-last-session',
    '--host-resolver-rules=MAP * ~NOTFOUND', // stay offline
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const gone = exited(child);
  const input = child.stdio[3] as Writable;
  const output = child.stdio[4] as Readable;
  // The pipes break when the browser quits; `gone` already covers that.
  input.on('error', () => {});
  output.on('error', () => {});

  const waiting = new Map<number, (reply: Reply) => void>();
  let buffered = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    const messages = (buffered + chunk).split('\0');
    buffered = messages.pop() ?? '';
    for (const message of messages) {
      const reply = JSON.parse(message) as Reply;
      if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
    }
  });
  let lastId = 0;
  const send = async <T>(method: string, params: object, sessionId?: string): Promise<T> => {
    const id = ++lastId;
    const reply = await new Promise<Reply>((resolve) => {
      waiting.set(id, resolve);
      input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result as T;
  };

  const read = async (): Promise<string> => {
    const { targetId } = await send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    // Asking by URL means cookies of other sites never leave the browser.
    const { cookies } = await send<{ cookies: { name: string; value: string }[] }>(
      'Network.getCookies', { urls: [`${APP}/`] }, sessionId);
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  };

  const failed = 'Could not read the session back from the browser, so nothing was saved. Try `import-session` instead.';
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      read(),
      cancelled,
      gone.then(() => { throw new UsageError(failed); }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new UsageError(failed)), READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await quit(child, gone);
  }
}

export async function login(): Promise<void> {
  if (!sessionFilePath()) {
    throw new UsageError('PLAN_TO_EAT_SESSION_FILE is empty, which disables saved sessions. Unset it and try again.');
  }
  const browser = findBrowser();

  // Turn Ctrl+C into a rejection, so the profile below is always cleaned up.
  let cancel = (): void => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(new UsageError('cancelled, nothing was saved'));
  });
  cancelled.catch(() => {}); // it may fire while nothing is awaiting it
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const s of signals) process.on(s, cancel);

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-to-eat-login-')); // created 0700
  try {
    await signInWindow(browser, profile, cancelled);
    const header = await readCookieHeader(browser, profile, cancelled);
    if (!/(^|; )(_plantoeat|pterm)/.test(header)) {
      throw new UsageError('The browser closed before Plan to Eat loaded, so nothing was saved. Try again.');
    }
    const file = await importBrowserSession(header);
    console.log(`Signed in. Session saved to ${file}`);
  } catch (e) {
    if (e instanceof SignInRequiredError) {
      throw new UsageError(
        'Plan to Eat says that window was not signed in, so nothing was saved. ' +
        'Run this again and finish signing in before you come back here.',
      );
    }
    throw e;
  } finally {
    await deleteProfile(profile);
    for (const s of signals) process.off(s, cancel);
  }
}
