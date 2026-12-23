// `plan-to-eat import-session`: save the session from the user's own browser.
//
// Plan to Eat's login page has a check only a real browser can pass, so the
// user signs in there and hands us the resulting cookies. Those work like a
// password: read them from a hidden prompt or stdin, never from argv, and never
// print them back.

import * as readline from 'node:readline';
import { Writable } from 'node:stream';
import { SignInRequiredError } from '../core/client.js';
import { importBrowserSession } from '../core/session.js';
import { UsageError } from './args.js';

export const IMPORT_SESSION_COMMAND = 'import-session';

const STEPS = [
  '1. Sign in at https://app.plantoeat.com/recipes in your browser.',
  '2. Open the developer tools (F12, or Cmd+Option+I on a Mac), choose the Network tab,',
  '   and reload the page.',
  '3. Click the "recipes" request. Under Request Headers, copy the whole value of "Cookie".',
];

export function importSessionHelp(bin: string): string {
  return [
    `${bin} ${IMPORT_SESSION_COMMAND}`,
    '',
    'Reuse the Plan to Eat session from your browser instead of an email and password.',
    '',
    ...STEPS,
    '4. Run this command and paste the value when asked. It stays hidden.',
    '',
    'The value can also be piped in, for example on a Mac:',
    `  pbpaste | ${bin} ${IMPORT_SESSION_COMMAND}`,
    '',
    'The cookie works like a password. Do not share it or paste it into a chat.',
    'Run the command again when the session expires.',
  ].join('\n');
}

function readHidden(prompt: string): Promise<string> {
  process.stderr.write(prompt);
  // terminal: true puts the TTY in raw mode. That is what hides the paste, and
  // it also avoids the 1024-byte line limit macOS applies in cooked mode, which
  // a Cookie header easily exceeds.
  const rl = readline.createInterface({
    input: process.stdin,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
    historySize: 0,
  });
  return new Promise((resolve, reject) => {
    rl.once('line', (line) => { resolve(line); rl.close(); });
    rl.once('close', () => {
      process.stderr.write('\n');
      reject(new UsageError('cancelled, nothing was saved')); // no-op after a line
    });
  });
}

async function readAll(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function importSession(): Promise<void> {
  const header = process.stdin.isTTY
    ? await readHidden(`${STEPS.join('\n')}\n\nPaste the Cookie value and press Enter (it stays hidden): `)
    : await readAll();

  let file: string;
  try {
    file = await importBrowserSession(header);
  } catch (e) {
    if (e instanceof SignInRequiredError) {
      throw new UsageError(
        'Plan to Eat did not accept that session, so nothing was saved. ' +
        'Check that you are signed in in the browser, then copy the Cookie value again.',
      );
    }
    // Plain messages from parsing the paste or the environment, not crashes.
    throw e instanceof Error && e.name === 'Error' ? new UsageError(e.message) : e;
  }
  console.log(`Signed in. Session saved to ${file}`);
}
