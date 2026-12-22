import { type AddressInfo, connect, createServer, type Socket } from 'node:net';

export type ProxyMode = 'up' | 'down' | 'hang';

export interface FlakyProxy {
  url: string;
  mode(m: ProxyMode): void;
  /** The status of every response the app has sent through the proxy, in order. */
  statuses(): number[];
  close(): Promise<void>;
}

/**
 * A TCP proxy in front of the app, used to lose the network. Unlike
 * `context.setOffline` it can also stall a connection, and it affects service
 * workers the same way in every browser.
 *
 * - `up`: forwards everything, including connections made or stalled in `hang`.
 * - `down`: destroys every open socket, and each new one as it arrives.
 * - `hang`: keeps sockets open and accepts new ones, but forwards nothing.
 */
export async function startProxy(targetPort: number): Promise<FlakyProxy> {
  let current: ProxyMode = 'up';
  // Each browser socket, and its socket to the app once there is one.
  const connections = new Map<Socket, Socket | undefined>();
  const statuses: number[] = [];

  const forward = (client: Socket) => {
    let upstream = connections.get(client);
    if (!upstream) {
      const created = connect(targetPort, '127.0.0.1');
      created.on('error', () => client.destroy());
      created.on('data', chunk => {
        const status = /^HTTP\/1\.1 (\d{3})/.exec(chunk.toString('latin1'));
        if (status) statuses.push(Number(status[1]));
      });
      connections.set(client, created);
      upstream = created;
    }
    client.pipe(upstream);
    upstream.pipe(client);
  };

  const stall = (client: Socket, upstream: Socket | undefined) => {
    if (!upstream) return;
    client.unpipe(upstream).pause();
    upstream.unpipe(client).pause();
  };

  const server = createServer(client => {
    if (current === 'down') {
      client.destroy();
      return;
    }
    connections.set(client, undefined);
    client.on('error', () => client.destroy());
    client.on('close', () => {
      connections.get(client)?.destroy();
      connections.delete(client);
    });
    if (current === 'up') forward(client);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const destroyAll = () => {
    for (const [client, upstream] of connections) {
      client.destroy();
      upstream?.destroy();
    }
  };

  return {
    // Service workers need a secure context, which `localhost` is in every browser.
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    mode(m) {
      if (m === current) return;
      current = m;
      if (m === 'down') destroyAll();
      else if (m === 'hang') connections.forEach((upstream, client) => stall(client, upstream));
      else for (const client of [...connections.keys()]) forward(client);
    },
    statuses: () => [...statuses],
    close() {
      current = 'down';
      destroyAll();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}
