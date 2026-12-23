// The little of the Chrome DevTools Protocol that signing in needs: send a
// command, get its reply, and ask one tab for Plan to Eat's cookies.
// https://chromedevtools.github.io/devtools-protocol/

export const APP = 'https://app.plantoeat.com';

interface Reply { id?: number; result?: unknown; error?: { message: string } }

export interface DevTools {
  send<T>(method: string, params: object, sessionId?: string): Promise<T>;
  /** Feed one message from the browser in. */
  receive(message: string): void;
}

export function devTools(post: (message: string) => void): DevTools {
  const waiting = new Map<number, (reply: Reply) => void>();
  let lastId = 0;
  return {
    async send<T>(method: string, params: object, sessionId?: string): Promise<T> {
      const id = ++lastId;
      const reply = await new Promise<Reply>((resolve) => {
        waiting.set(id, resolve);
        post(JSON.stringify({ id, method, params, sessionId }));
      });
      waiting.delete(id);
      if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
      return reply.result as T;
    },
    receive(message) {
      const reply = JSON.parse(message) as Reply;
      if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
    },
  };
}

/** The `Cookie` header this tab's profile would send to Plan to Eat. */
export async function readCookieHeader(browser: DevTools, targetId: string): Promise<string> {
  const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  // Asking by URL means cookies of other sites never leave the browser.
  const { cookies } = await browser.send<{ cookies: { name: string; value: string }[] }>(
    'Network.getCookies', { urls: [`${APP}/`] }, sessionId);
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}
