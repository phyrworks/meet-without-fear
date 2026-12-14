/**
 * AR2-9 (work-vvcv): POST /sessions/:id/consent/decide is gone. It was a second need-share writer with none of the
 * checks of POST /needs/consent (length, label and evidence, preview); no server code creates the undecided consent
 * it decided. Every consent is created decided by the route that shares. The other consent routes stay.
 * The consent router alone, on a bare app: the full app's auth runs before routing and needs a database.
 */
jest.mock('../../middleware/auth', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireSessionAccess: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.mock('../../controllers/consent', () => {
  const ok = (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ ok: true });
  return { getPendingConsents: ok, revokeConsent: ok, getConsentHistory: ok, decideConsent: ok };
});

import express from 'express';
import request from 'supertest';
import consentRoutes from '../consent';

const app = express().use(express.json()).use(consentRoutes);
const SESSION = '01900000-0000-7000-8000-000000000001';

it('POST /sessions/:id/consent/decide is not a route', async () => {
  const res = await request(app).post(`/sessions/${SESSION}/consent/decide`).send({ decision: 'GRANTED' });
  expect(res.status).toBe(404);
});

it.each([
  ['get', 'pending'],
  ['post', 'revoke'],
  ['get', 'history'],
] as const)('%s /sessions/:id/consent/%s is still routed', async (method, name) => {
  expect((await request(app)[method](`/sessions/${SESSION}/consent/${name}`)).status).toBe(200);
});
