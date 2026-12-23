// Offline tests for `login --existing-profile`. The browser is a stand-in for
// the global WebSocket, plus a port to find open. Cookie values are made up.

import { afterEach, beforeEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { readExistingProfile } from '../cli/existing_profile.js';

interface Tab { targetId: string; url: string; browserContextId: string }

const PTE = 'https://app.plantoeat.com/recipes';
const realHome = process.env.HOME;
const realWebSocket = globalThis.WebSocket;
const realError = console.error;
let home: string;
let server: net.Server;
let tabs: Tab[];
let allow: boolean;
let sent: { method: string; params: Record<string, unknown> }[];

class FakeWebSocket extends EventTarget {
  constructor(readonly url: string) {
    super();
    setTimeout(() => this.dispatchEvent(new Event(allow ? 'open' : 'error')), 0);
  }
  send(message: string): void {
    const { id, method, params } = JSON.parse(message);
    sent.push({ method, params });
    const results: Record<string, unknown> = {
      'Target.getTargets': { targetInfos: tabs },
      'Target.attachToTarget': { sessionId: 's' },
      'Network.getCookies': { cookies: [{ name: '_plantoeat_4', value: 'good' }] },
    };
    const data = JSON.stringify({ id, result: results[method] });
    this.dispatchEvent(Object.assign(new Event('message'), { data }));
  }
  close(): void { /* nothing to release */ }
}

describe('login --existing-profile', { skip: process.platform === 'win32' }, () => {
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pte-existing-'));
    process.env.HOME = home;
    server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const dir = process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')
      : path.join(home, '.config', 'google-chrome');
    fs.mkdirSync(dir, { recursive: true });
    const { port } = server.address() as net.AddressInfo;
    fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), `${port}\n/devtools/browser/x`);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    console.error = () => {};
    tabs = [
      { targetId: 'other', url: 'https://example.com/?u=https://app.plantoeat.com/', browserContextId: 'a' },
      { targetId: 'pte', url: PTE, browserContextId: 'b' },
    ];
    allow = true;
    sent = [];
  });

  afterEach(() => {
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    globalThis.WebSocket = realWebSocket;
    console.error = realError;
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('attaches only to the Plan to Eat tab and asks only for its cookies', async () => {
    assert.equal(await readExistingProfile(), '_plantoeat_4=good');
    assert.deepEqual(sent.slice(1), [
      { method: 'Target.attachToTarget', params: { targetId: 'pte', flatten: true } },
      { method: 'Network.getCookies', params: { urls: ['https://app.plantoeat.com/'] } },
    ]);
  });

  it('does not guess between two profiles', async () => {
    tabs.push({ targetId: 'pte2', url: PTE, browserContextId: 'c' });
    await assert.rejects(readExistingProfile(), /more than one profile/);
    assert.equal(sent.length, 1);
  });

  it('explains a missing tab, a refusal, and a setting that is off', async () => {
    tabs = [];
    await assert.rejects(readExistingProfile(), /No Plan to Eat tab is open in Chrome/);
    allow = false;
    await assert.rejects(readExistingProfile(), /Chrome did not allow the connection/);
    // The address file is still there, but nothing listens any more.
    await new Promise((resolve) => { server.close(resolve); });
    await assert.rejects(readExistingProfile(), /not turned on/);
  });
});
