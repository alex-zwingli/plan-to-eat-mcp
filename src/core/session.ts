// Shared credential + cookie-session bootstrap.
//
// Both adapters (MCP server, CLI) need the same things: restore a cached cookie
// session from disk if one is there, fall back to credentials from the
// environment, and write the session back after any call that may have
// refreshed it.
//
// Two ways to authenticate:
//   - Browser session: the user signs in to Plan to Eat in their browser and
//     saves that session with `plan-to-eat import-session`. No env vars needed.
//   - Email and password: PLAN_TO_EAT_USERNAME + PLAN_TO_EAT_PASSWORD. Used when
//     there is no working saved session. Currently blocked upstream by a
//     browser check on the login page.
//
// Env vars (optional):
//   PLAN_TO_EAT_SESSION_FILE  Path to a JSON file used to persist the cookie
//                             session across restarts. Defaults to
//                             ~/.plan-to-eat-session.json. Set to "" to
//                             disable disk caching (and browser sessions).

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseCookieHeader, PlanToEat, type Session } from './client.js';

export class MissingCredentialsError extends Error {
  constructor() {
    super(
      'Not signed in to Plan to Eat. Sign in at https://app.plantoeat.com in your browser, then run ' +
      '`npx -y -p plan-to-eat-mcp plan-to-eat import-session` in a terminal to reuse that session. ' +
      '(Or set PLAN_TO_EAT_USERNAME and PLAN_TO_EAT_PASSWORD.)',
    );
    this.name = 'MissingCredentialsError';
  }
}

export function sessionFilePath(): string | null {
  const configured = process.env.PLAN_TO_EAT_SESSION_FILE;
  if (configured === '') return null;
  return configured || path.join(os.homedir(), '.plan-to-eat-session.json');
}

const serialize = (session: Session): string => JSON.stringify(session, null, 2);

function readIfPresent(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** The cookies work like a password, so only the owner may read the file. */
function writePrivate(file: string, contents: string): void {
  // `mode` applies only when the file is created; older versions made it 0644.
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, contents, { mode: 0o600 });
}

/**
 * Save the session from a browser the user signed in to, given the `Cookie`
 * request header their browser sends. Checks it with Plan to Eat first, so a
 * bad paste never replaces a working session. Returns the file written.
 */
export async function importBrowserSession(cookieHeader: string): Promise<string> {
  const sessionFile = sessionFilePath();
  if (!sessionFile) {
    throw new Error('PLAN_TO_EAT_SESSION_FILE is empty, which disables saved sessions. Unset it and try again.');
  }
  const pte = new PlanToEat();
  pte.importSession(parseCookieHeader(cookieHeader));
  await pte.getCounts();
  writePrivate(sessionFile, serialize(pte.exportSession()));
  return sessionFile;
}

export interface SessionHandle {
  pte: PlanToEat;
  /**
   * Restore the saved session or log in, once. Safe to await repeatedly: later
   * calls only pick up a session file that something else has rewritten.
   */
  ensure(): Promise<void>;
  /** Write the current cookies back to disk. Never throws. */
  persist(): void;
}

/**
 * Build a client wired to env credentials and the on-disk session cache.
 * `onWarning` receives non-fatal cache problems — the MCP server routes these
 * to stderr so they don't corrupt the stdio protocol stream.
 *
 * Having neither credentials nor a saved session is reported by `ensure()`
 * rather than here, so a running MCP server can say so in a tool result and
 * then pick the session up once the user has imported it.
 */
export function createSession(onWarning: (message: string) => void = () => {}): SessionHandle {
  const email = process.env.PLAN_TO_EAT_USERNAME;
  const password = process.env.PLAN_TO_EAT_PASSWORD;
  const hasCredentials = Boolean(email && password);
  const sessionFile = sessionFilePath();
  if (!hasCredentials && !sessionFile) throw new MissingCredentialsError();

  const pte = new PlanToEat();
  if (email && password) pte.setCredentials({ email, password });

  // Contents of the session file as we last read or wrote it. Anything else on
  // disk was put there by another process: a fresh import, or a second client.
  let known: string | null = null;

  const load = (): void => {
    if (!sessionFile) return;
    try {
      const raw = readIfPresent(sessionFile);
      if (raw === null || raw === known) return;
      known = raw;
      pte.importSession(JSON.parse(raw) as Session);
    } catch (e) {
      // Not the parser's message: it can quote the file, cookies included.
      const reason = e instanceof SyntaxError ? 'not valid JSON' : (e as Error).message;
      onWarning(`could not load session file: ${reason}`);
    }
  };

  const persist = (): void => {
    if (!sessionFile) return;
    try {
      const next = serialize(pte.exportSession());
      const onDisk = readIfPresent(sessionFile);
      // Never clobber a session imported while our call was in flight.
      if (onDisk !== null && onDisk !== known) return;
      if (onDisk !== next) writePrivate(sessionFile, next);
      known = next;
    } catch { /* a cold cache is recoverable; a crash here is not */ }
  };

  let ready: Promise<void> | null = null;
  const ensure = (): Promise<void> => {
    load();
    ready ??= (async () => {
      if (!hasCredentials && known === null) throw new MissingCredentialsError();
      // First call surfaces auth issues early. Auto re-login is handled inside the client.
      await pte.getCounts();
      persist();
    })().catch((e: unknown) => {
      // Let the next call try again: the user may have signed in by then.
      ready = null;
      throw e;
    });
    return ready;
  };

  return { pte, ensure, persist };
}
