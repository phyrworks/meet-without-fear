import { gzipSync } from 'node:zlib';
import express from 'express';
import request from 'supertest';
import { jsonBodyParser, urlencodedBodyParser } from '../body-parsing';
import { errorHandler } from '../errors';
import app from '../../app';

/**
 * work-r3dq (GHSA-27r3-jxmh-p828): body-parser's gunzip path crashed the process on a gzip body with
 * trailing bytes. No client compresses request bodies, so the API refuses them before reading.
 */

const gzipJson = (value: unknown, trailing = Buffer.alloc(0)) =>
  Buffer.concat([gzipSync(Buffer.from(JSON.stringify(value))), trailing]);

function echoApp() {
  const a = express();
  a.use(jsonBodyParser);
  a.use(urlencodedBodyParser);
  a.post('/echo', (req, res) => {
    res.json({ body: req.body });
  });
  a.use(errorHandler);
  return a;
}

describe('request body parsing', () => {
  it('parses an ordinary JSON body', async () => {
    const res = await request(echoApp()).post('/echo').send({ hello: 'world' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ body: { hello: 'world' } });
  });

  it('parses an ordinary urlencoded body', async () => {
    const res = await request(echoApp()).post('/echo').type('form').send('hello=world');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ body: { hello: 'world' } });
  });

  it.each([
    ['gzip JSON', 'application/json', 'gzip'],
    ['deflate JSON', 'application/json', 'deflate'],
    ['gzip urlencoded', 'application/x-www-form-urlencoded', 'gzip'],
  ])('refuses a %s body with 415', async (_label, contentType, encoding) => {
    const res = await request(echoApp())
      .post('/echo')
      .set('Content-Type', contentType)
      .set('Content-Encoding', encoding)
      .send(gzipJson({ hello: 'world' }));

    expect(res.status).toBe(415);
    expect(res.body.success).toBe(false);
  });

  it('answers a malformed JSON body with 400 without echoing it', async () => {
    const res = await request(echoApp())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{"secret-ish body":');

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('secret-ish');
  });
});

describe('the API app', () => {
  const originalClerkKey = process.env.CLERK_SECRET_KEY;
  beforeAll(() => {
    process.env.CLERK_SECRET_KEY = 'sk_test_not_used'; // so an unauthenticated request answers 401, not "not configured"
  });
  afterAll(() => {
    if (originalClerkKey === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = originalClerkKey;
  });

  it('refuses a gzip body with trailing bytes (the crash payload) with 415, before routing', async () => {
    const res = await request(app)
      .post('/api/sessions')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .send(gzipJson({ a: 1 }, Buffer.from('trailing garbage')));

    expect(res.status).toBe(415);
    expect(res.body.success).toBe(false);
  });

  it('still parses an ordinary JSON body (the request reaches auth, not a parse error)', async () => {
    const res = await request(app).post('/api/sessions').send({ a: 1 });

    expect(res.status).toBe(401);
  });
});
