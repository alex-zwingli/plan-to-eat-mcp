// `plan-to-eat login --existing-profile`: use a Chrome or Edge profile where the
// user is already signed in.
//
// Since version 136 these browsers ignore the remote debugging switches for a
// person's real profiles, because malware used them to steal cookies. What they
// offer instead is a setting on chrome://inspect that lets an app ask to connect
// to the running browser, with a dialog the user has to accept each time:
// https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session
// We go through that, and never open the profile's files, which also means it
// doesn't matter that the browser is running.
//
// An accepted connection reaches every open profile, so keep to the minimum:
// list tabs, then ask the Plan to Eat one for Plan to Eat's cookies.

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { UsageError } from './args.js';
import { APP, devTools, readCookieHeader, type DevTools } from './devtools.js';

const APPROVAL_TIMEOUT_MS = 120_000;

export const EXISTING_PROFILE_STEPS = [
  '1. In the Chrome or Edge profile you want to use, open https://app.plantoeat.com/recipes',
  '   and make sure you are signed in. Leave that tab open.',
  '2. In the same browser, open chrome://inspect/#remote-debugging (in Edge: edge://inspect,',
  '   then "Remote debugging") and tick "Allow remote debugging for this browser instance".',
];

const TURN_OFF = 'You can now untick "Allow remote debugging" in the browser again.';

interface Browser { name: string; dataDir: string }

/** Where each browser keeps its profiles, and announces its debugging port. */
function browsers(): Browser[] {
  const home = os.homedir();
  const dirs: Record<string, [string, string]> = {
    darwin: [
      path.join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
      path.join(home, 'Library', 'Application Support', 'Microsoft Edge'),
    ],
    win32: [
      path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'User Data'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Edge', 'User Data'),
    ],
    linux: [path.join(home, '.config', 'google-chrome'), path.join(home, '.config', 'microsoft-edge')],
  };
  const [chrome, edge] = dirs[process.platform] ?? dirs.linux;
  return [{ name: 'Chrome', dataDir: chrome }, { name: 'Edge', dataDir: edge }];
}

/** The browser's DevTools address, or null if the setting is off. */
async function endpoint({ dataDir }: Browser): Promise<string | null> {
  let contents: string;
  try { contents = fs.readFileSync(path.join(dataDir, 'DevToolsActivePort'), 'utf8'); }
  catch { return null; }
  const [port, route] = contents.trim().split('\n');
  if (!/^\d+$/.test(port) || !route?.startsWith('/devtools/browser/')) return null;
  // The file outlives the browser, so check that something is listening.
  const listening = await new Promise<boolean>((resolve) => {
    const socket = net.connect(Number(port), '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  return listening ? `ws://127.0.0.1:${port}${route}` : null;
}

/** Connect, which makes the browser ask the user, and run `use`. */
async function withBrowser<T>(name: string, url: string, use: (browser: DevTools) => Promise<T>): Promise<T> {
  const socket = new WebSocket(url);
  const browser = devTools((message) => socket.send(message));
  socket.addEventListener('message', (e) => browser.receive(String(e.data)));
  let timer: NodeJS.Timeout | undefined;
  const lost = new Promise<never>((_resolve, reject) => {
    const refuse = (): void => reject(new UsageError(`${name} did not allow the connection, so nothing was saved.`));
    socket.addEventListener('error', refuse);
    socket.addEventListener('close', refuse);
    timer = setTimeout(refuse, APPROVAL_TIMEOUT_MS);
  });
  try {
    const opened = new Promise<void>((resolve) => { socket.addEventListener('open', () => resolve()); });
    await Promise.race([opened, lost]);
    return await Promise.race([use(browser), lost]);
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

/** Null when no tab has Plan to Eat open. */
async function readFromTab(browser: DevTools): Promise<string | null> {
  const { targetInfos } = await browser.send<{
    targetInfos: { targetId: string; url: string; browserContextId?: string }[];
  }>('Target.getTargets', { filter: [{ type: 'page' }] });
  const tabs = targetInfos.filter((t) => t.url.startsWith(`${APP}/`));
  if (!tabs.length) return null;
  // Each profile is its own browser context. The open tab is how the user picks
  // one, so don't guess between two.
  if (new Set(tabs.map((t) => t.browserContextId)).size > 1) {
    throw new UsageError(
      'Plan to Eat is open in more than one profile. Close it in the ones you do not want to use, then try again.');
  }
  return readCookieHeader(browser, tabs[0].targetId);
}

async function pressEnter(): Promise<void> {
  if (!process.stdin.isTTY) return;
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  await new Promise<void>((resolve) => { rl.once('line', () => resolve()); });
  rl.close();
}

/** The `Cookie` header from the profile that has Plan to Eat open. */
export async function readExistingProfile(): Promise<string> {
  if (typeof WebSocket === 'undefined') {
    throw new UsageError('--existing-profile needs Node 22 or newer. Without the option, `login` works on this version.');
  }
  for (const line of EXISTING_PROFILE_STEPS) console.error(line);
  console.error('3. Press Enter here, then click Allow when the browser asks.');
  await pressEnter();

  const connected: string[] = [];
  for (const candidate of browsers()) {
    const url = await endpoint(candidate);
    if (!url) continue;
    connected.push(candidate.name);
    console.error(`Waiting for you to click Allow in ${candidate.name}...`);
    const header = await withBrowser(candidate.name, url, readFromTab);
    if (header !== null) {
      console.error(TURN_OFF);
      return header;
    }
  }
  throw new UsageError(connected.length
    ? `No Plan to Eat tab is open in ${connected.join(' or ')}. Open ${APP}/recipes there and try again.`
    : 'Remote debugging is not turned on in Chrome or Edge. Do step 2 above and try again.');
}
