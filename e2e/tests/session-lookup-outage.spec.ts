import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { Actor } from '../src/actors';
import { createCustomer } from '../src/fixtures';
import { primaryRuntime, repoRoot } from '../src/runtime';

/**
 * The API goes away for a moment while a customer is signed in.
 *
 * The web server used to read "I could not ask" as "nobody is signed in" and
 * sent the customer to the login screen. This drives the real pages of a web
 * server of this spec's own, whose only way to the API is a tunnel the test
 * can cut: no other spec loses its API.
 */
const API_PORT = Number(new URL(primaryRuntime.apiUrl).port);

class Tunnel {
  private open = true;
  private refusals: number[] = [];
  private readonly sockets = new Set<Socket>();

  private constructor(private readonly server: Server) {}

  static async start(): Promise<Tunnel> {
    const server = createServer();
    const tunnel = new Tunnel(server);
    server.on('connection', (inbound) => tunnel.accept(inbound));
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    return tunnel;
  }

  get url() {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private accept(inbound: Socket) {
    if (!this.open) {
      this.refusals.push(Date.now());
      inbound.destroy();
      return;
    }
    const outbound = connect(API_PORT, '127.0.0.1');
    for (const socket of [inbound, outbound]) {
      this.sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        this.sockets.delete(socket);
        inbound.destroy();
        outbound.destroy();
      });
    }
    inbound.pipe(outbound);
    outbound.pipe(inbound);
  }

  /** `act` has run into the gap, and nothing has tried the API again for a second. */
  async refusedAndGivenUp(act: () => Promise<unknown>) {
    this.refusals = [];
    await act();
    await expect
      .poll(() => this.refusals.length > 0 && Date.now() - this.refusals.at(-1)! > 1_000, { timeout: 15_000 })
      .toBe(true);
  }

  cut() {
    this.open = false;
    for (const socket of this.sockets) socket.destroy();
  }

  restore() {
    this.open = true;
  }

  async stop() {
    this.cut();
    await new Promise<void>((closed) => this.server.close(() => closed()));
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((closed) => server.close(() => closed()));
  return port;
}

let tunnel: Tunnel;
let web: ChildProcess;
let webUrl: string;

test.beforeAll(async () => {
  tunnel = await Tunnel.start();
  const port = await freePort();
  webUrl = `http://127.0.0.1:${port}`;
  const webDir = resolve(repoRoot, 'apps/web');
  web = spawn(
    process.execPath,
    [resolve(webDir, 'node_modules/next/dist/bin/next'), 'start', '--port', String(port), '--hostname', '127.0.0.1'],
    {
      cwd: webDir,
      stdio: 'ignore',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        TZ: 'UTC',
        AUTH_COOKIE_NAME: 'taktic_session',
        API_INTERNAL_URL: tunnel.url,
        NEXT_PUBLIC_API_URL: tunnel.url,
      },
    },
  );
  await expect
    .poll(() => fetch(`${webUrl}/robots.txt`).then((r) => r.status, () => 0), { timeout: 60_000 })
    .toBe(200);
});

test.afterAll(async () => {
  if (web && web.exitCode === null) {
    const gone = new Promise((exited) => web.once('exit', exited));
    web.kill('SIGTERM');
    await gone;
  }
  await tunnel?.stop();
});

test.afterEach(() => tunnel.restore());

test('a signed-in customer stays on their page through an API gap and "Tekrar dene" brings it back', async ({
  browser,
}) => {
  const account = await createCustomer();
  const actor = await Actor.open(browser, 'kesinti', primaryRuntime);
  try {
    // The session cookie belongs to the host, not the port: both servers see it.
    await actor.loginToWeb(account.email, account.password);
    await actor.page.goto(`${webUrl}/requests/my`);
    const panel = actor.page.getByRole('heading', { level: 1 });
    const title = (await panel.innerText()).trim();

    tunnel.cut();
    await actor.page.goto(`${webUrl}/requests/my`);
    await expect(actor.page.getByRole('heading', { name: 'Bir şeyler ters gitti' })).toBeVisible();
    expect(new URL(actor.page.url()).pathname).toBe('/requests/my');

    // Trying again while the API is still away keeps the same screen. The
    // attempt has to be over first: an API back before then would answer it.
    await tunnel.refusedAndGivenUp(() => actor.page.getByRole('button', { name: 'Tekrar dene' }).click());
    await expect(actor.page.getByRole('heading', { name: 'Bir şeyler ters gitti' })).toBeVisible();
    expect(new URL(actor.page.url()).pathname).toBe('/requests/my');

    tunnel.restore();
    await actor.page.getByRole('button', { name: 'Tekrar dene' }).click();
    await expect(actor.page.getByRole('heading', { level: 1 })).toHaveText(title);
    expect(new URL(actor.page.url()).pathname).toBe('/requests/my');
  } finally {
    await actor.context.close();
  }
});

test('a signed-out visitor is still sent to the login screen, and the home page outlives the gap', async ({ page }) => {
  await page.goto(`${webUrl}/requests/my`);
  await expect(page).toHaveURL(/\/login\?redirectTo=/);

  tunnel.cut();
  const home = await page.goto(`${webUrl}/`);
  expect(home?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Bir şeyler ters gitti' })).toHaveCount(0);
});

test('a receipt opened during the gap never reads as a failed submission', async ({ page }) => {
  tunnel.cut();
  await page.goto(`${webUrl}/requests/success?id=cmfrequestrequestrequestr`);
  await expect(page.getByTestId('request-success')).toHaveAttribute('data-variant', 'plain');
  await expect(page.getByTestId('request-success')).toContainText('yeniden göndermeniz gerekmez');
});
