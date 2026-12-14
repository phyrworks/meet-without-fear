/**
 * AR2-1 (review 2026-12-10): the request log names each request's route. It writes no query string (TTS `?text=`,
 * knowledge-base `?q=` carry the user's words) and no free-text path segment (a topic tag drawn from their content).
 */
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

import request from 'supertest';
import app from '../../app';

const logged = () => JSON.stringify(Object.values(mockLogger).flatMap(fn => fn.mock.calls));

describe('request log (AR2-1)', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['/api/tts?text=I%20am%20scared%20of%20him', 'scared'],
    ['/api/knowledge-base/search?q=divorce', 'divorce'],
    ['/api/knowledge-base/topics/infidelity', 'infidelity'],
    ['/api/v1/inner-thoughts/knowledge-base/topics/fear%20of%20being%20left', 'being'],
  ])('%s', async (path, secret) => {
    await request(app).get(path);
    expect(logged()).toContain('GET /api/');
    expect(logged()).not.toContain(secret);
  });
});
