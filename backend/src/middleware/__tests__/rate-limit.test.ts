/**
 * AR1-7: the needs share preview calls the model once per live need, so it has a per-user limit of its own on top of
 * the global per-IP one.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

jest.mock('../../controllers/stage3', () => {
  const ok = (_req: Request, res: Response) => res.json({ ok: true });
  return new Proxy({}, { get: () => ok });
});
jest.mock('../auth', () => ({
  requireAuth: (_req: Request, _res: Response, next: NextFunction) => next(),
  requireSessionAccess: (_req: Request, _res: Response, next: NextFunction) => next(),
}));

import { NEEDS_SHARE_PREVIEW_LIMIT_PER_MINUTE, needsSharePreviewRateLimit } from '../rate-limit';
import stage3Routes from '../../routes/stage3';

const previousEnv = { ...process.env };
afterAll(() => {
  process.env = previousEnv;
});
beforeAll(() => {
  delete process.env.E2E_AUTH_BYPASS;
});

/** The stage 3 routes, with the caller named by a header (the auth middleware is mocked). */
function appFor() {
  const app = express();
  app.use((req, _res, next) => {
    const id = req.header('x-test-user');
    if (id) (req as Request & { user?: { id: string } }).user = { id } as never;
    next();
  });
  app.use(stage3Routes);
  return app;
}

const preview = (app: express.Express, user: string) =>
  request(app).post('/sessions/s1/needs/share-preview').set('x-test-user', user).send({});

describe('needs share preview limit (AR1-7)', () => {
  it('lets a user preview up to the limit in a minute, then answers 429 RATE_LIMITED', async () => {
    const app = appFor();
    for (let i = 0; i < NEEDS_SHARE_PREVIEW_LIMIT_PER_MINUTE; i++) {
      expect((await preview(app, 'ada')).status).toBe(200);
    }
    const refused = await preview(app, 'ada');
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
  });

  it('counts per user, not per address: another user on the same IP is not limited', async () => {
    const app = appFor();
    for (let i = 0; i <= NEEDS_SHARE_PREVIEW_LIMIT_PER_MINUTE; i++) await preview(app, 'carol');
    expect((await preview(app, 'carol')).status).toBe(429);
    expect((await preview(app, 'dan')).status).toBe(200);
  });

  it('does not limit the share itself, nor other stage 3 routes', async () => {
    const app = appFor();
    for (let i = 0; i <= NEEDS_SHARE_PREVIEW_LIMIT_PER_MINUTE; i++) await preview(app, 'erin');
    const consent = await request(app).post('/sessions/s1/needs/consent').set('x-test-user', 'erin').send({});
    expect(consent.status).toBe(200);
  });

  it('is the limiter mounted on the preview route', () => {
    type Layer = { route?: { path: string; stack: Array<{ handle: unknown }> } };
    const layer = (stage3Routes as unknown as { stack: Layer[] }).stack.find(
      l => l.route?.path === '/sessions/:id/needs/share-preview',
    );
    expect(layer?.route?.stack.map(s => s.handle)).toContain(needsSharePreviewRateLimit);
  });
});
