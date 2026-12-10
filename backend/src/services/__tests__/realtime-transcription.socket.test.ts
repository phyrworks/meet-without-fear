/**
 * The /realtime WebSocket over a real socket (work-3f6g, API-10; GHSA-96hv-2xvq-fx4p, GHSA-37g9-w4hg-h9qr).
 * AssemblyAI is replaced by a local ws server; Clerk and the AssemblyAI token fetch are mocked.
 * (realtime-transcription.test.ts covers the first-message auth logic with ws mocked out.)
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type WebSocketType from 'ws';

// Redirect the service's upstream connection (wss://streaming.assemblyai.com/...) to the local fake.
const mockUpstream = { url: '' };
jest.mock('ws', () => {
  const actual = jest.requireActual('ws');
  class RedirectingWebSocket extends actual {
    constructor(address: string | URL, ...rest: unknown[]) {
      const target = String(address);
      super(
        target.startsWith('wss://streaming.assemblyai.com') ? mockUpstream.url + new URL(target).search : address,
        ...rest,
      );
    }
  }
  return RedirectingWebSocket;
});

jest.mock('@clerk/express', () => ({ verifyToken: jest.fn() }));

const WS: typeof WebSocketType = jest.requireActual('ws');

/** 1000 ms of 16 kHz 16-bit mono PCM: the largest chunk AssemblyAI streaming accepts. */
const ONE_SECOND_PCM_BYTES = 32_000;

describe('/realtime over a real socket', () => {
  let server: http.Server;
  let upstream: WebSocketType.Server;
  let upstreamReceived: number;
  let port: number;
  let verifyToken: jest.Mock;
  let userSeq = 0;
  const openSockets: WebSocketType[] = [];

  beforeAll(async () => {
    process.env.CLERK_SECRET_KEY = 'sk_test_socket';
    process.env.ASSEMBLYAI_API_KEY = 'aai_test_socket';

    upstream = new WS.Server({ port: 0 });
    await new Promise<void>(resolve => upstream.once('listening', () => resolve()));
    mockUpstream.url = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}/v3/ws`;
    upstream.on('connection', socket => {
      socket.send(JSON.stringify({ type: 'Begin' }));
      socket.on('message', (data: Buffer) => {
        upstreamReceived += data.length;
        if (upstreamReceived >= ONE_SECOND_PCM_BYTES) {
          socket.send(
            JSON.stringify({
              type: 'Turn',
              transcript: 'hello',
              end_of_turn: true,
              turn_is_formatted: true,
              turn_order: 0,
            }),
          );
        }
      });
    });

    let attachRealtimeWebSocket!: (s: http.Server) => void;
    jest.isolateModules(() => {
      // The service reads its keys at module load.
      ({ attachRealtimeWebSocket } = require('../realtime-transcription'));
    });
    verifyToken = jest.requireMock('@clerk/express').verifyToken;

    server = http.createServer();
    attachRealtimeWebSocket(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  beforeEach(() => {
    upstreamReceived = 0;
    userSeq += 1;
    verifyToken.mockResolvedValue({ sub: `user_socket_${userSeq}` });
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ token: 'aai-temp' }) } as Response);
  });

  afterEach(() => {
    for (const s of openSockets.splice(0)) s.terminate();
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.ASSEMBLYAI_API_KEY;
  });

  function connect(): Promise<WebSocketType> {
    const client = new WS(`ws://127.0.0.1:${port}/realtime`);
    openSockets.push(client);
    return new Promise((resolve, reject) => {
      client.once('open', () => resolve(client));
      client.once('error', reject);
    });
  }

  /** The close code the server sends, or -1 if the socket is still open after 3 s. */
  const closeCode = (client: WebSocketType) =>
    new Promise<number>(resolve => {
      const timer = setTimeout(() => resolve(-1), 3000);
      client.once('close', (code: number) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

  function nextMessage(client: WebSocketType, type: string): Promise<Record<string, unknown>> {
    return new Promise(resolve => {
      const onMessage = (data: Buffer) => {
        const message = JSON.parse(data.toString());
        if (message.message_type === type) {
          client.off('message', onMessage);
          resolve(message);
        }
      };
      client.on('message', onMessage);
    });
  }

  it('closes an unauthenticated socket that sends an oversized frame with 1009, before any auth check', async () => {
    const client = await connect();
    const closed = closeCode(client);

    client.send(JSON.stringify({ type: 'auth', token: 'x'.repeat(100_000) }));

    expect(await closed).toBe(1009);
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it('closes an authenticated session that sends an oversized frame with 1009', async () => {
    const client = await connect();
    const ready = nextMessage(client, 'SessionReady');
    client.send(JSON.stringify({ type: 'auth', token: 'valid-jwt' }));
    await ready;

    const closed = closeCode(client);
    client.send(JSON.stringify({ audio_data: Buffer.alloc(4 * ONE_SECOND_PCM_BYTES).toString('base64') }));

    expect(await closed).toBe(1009);
  });

  it('relays a normal session: auth, one second of audio in one frame, transcript back', async () => {
    const client = await connect();
    const ready = nextMessage(client, 'SessionReady');
    client.send(JSON.stringify({ type: 'auth', token: 'valid-jwt' }));
    await ready;

    const transcript = nextMessage(client, 'FinalTranscript');
    client.send(JSON.stringify({ audio_data: Buffer.alloc(ONE_SECOND_PCM_BYTES).toString('base64') }));

    expect(await transcript).toMatchObject({ text: 'hello' });
    expect(upstreamReceived).toBe(ONE_SECOND_PCM_BYTES);
    expect(verifyToken).toHaveBeenCalledWith('valid-jwt', expect.any(Object));
  });
});
