/**
 * work-k5fk.30: a log line never carries what a Postgres constraint error quotes from the row. The errors are
 * built in the shapes the drivers raise them (errors.ts lists them): node-postgres' DatabaseError with its own
 * `detail`, and a Prisma known-request error whose adapter cause carries the detail and the original message.
 * They are logged the way the services log them — `logger.error('… failed:', error)` — through the real logger's
 * format, and the line that reaches a transport (the console, Sentry) is inspected.
 */

import winston from 'winston';
import Transport from 'winston-transport';
import { DatabaseError } from 'pg';
import { Prisma } from '../../generated/prisma/client';
import { logPath, redactForLog, redactLogInfo, scrubJsonParseSnippet, scrubPgDetail } from '../log-redact';

const SECRET = 'PROBE_PRIVATE_LINE';

function checkViolation(): DatabaseError {
  const e = new DatabaseError('new row for relation "message" violates check constraint "message_check"', 120, 'error');
  e.code = '23514';
  e.severity = 'ERROR';
  e.table = 'message';
  e.constraint = 'message_check';
  e.detail = `Failing row contains (0190…, 1, ${SECRET}, USER, …).`;
  return e;
}

function prismaCheckViolation(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    `Raw query failed. Code: \`23514\`. Message: \`new row violates check constraint "need_check" DETAIL: Failing row contains (${SECRET})\``,
    {
      code: 'P2010',
      clientVersion: '7.10.0',
      meta: {
        driverAdapterError: {
          cause: {
            originalCode: '23514',
            originalMessage: `new row for relation "need" violates check constraint "need_check"`,
            kind: 'postgres',
            detail: `Failing row contains (${SECRET}).`,
            constraint: { index: 'need_check' },
          },
        },
      },
    },
  );
}

/** What a transport receives from the real logger's format pipeline (logger.ts). */
async function logged(...args: unknown[]): Promise<string> {
  const lines: string[] = [];
  class Capture extends Transport {
    log(info: Record<string | symbol, unknown>, done: () => void) {
      const splat = info[Symbol.for('splat')];
      lines.push(JSON.stringify({ ...info, splat }), String(info[Symbol.for('message')]));
      done();
    }
  }
  const { logger } = await import('../logger');
  const l = winston.createLogger({ level: 'debug', format: logger.format, transports: [new Capture()] });
  (l.error as (...a: unknown[]) => void)(...args);
  return lines.join('\n');
}

describe('log redaction of Postgres row data (work-k5fk.30)', () => {
  it('a node-postgres CHECK violation logged as meta keeps its code and constraint, not the row', async () => {
    const out = await logged('[BrainService] Failed to start activity:', checkViolation());
    expect(out).not.toContain(SECRET);
    expect(out).toContain('23514');
    expect(out).toContain('message_check');
  });

  it('a Prisma error keeps its codes and constraint, not the adapter cause’s detail or message tail', async () => {
    const out = await logged('Failed:', prismaCheckViolation());
    expect(out).not.toContain(SECRET);
    expect(out).toContain('P2010');
    expect(out).toContain('need_check');
  });

  it('nested in a meta object, or as one of several arguments, it is redacted too', async () => {
    expect(await logged('x', { error: checkViolation(), sessionId: 's1' })).not.toContain(SECRET);
    expect(await logged('x %s', 'a', { cause: prismaCheckViolation() })).not.toContain(SECRET);
    expect(
      await logged(`failed: ${checkViolation().message} DETAIL: Key (id)=(${SECRET}) already exists`),
    ).not.toContain(SECRET);
  });

  it('leaves ordinary log data alone', () => {
    const meta = { sessionId: 's1', count: 3, at: new Date(0), list: ['a', 'b'] };
    expect(redactForLog(meta)).toEqual(meta);
    expect(redactLogInfo({ message: 'Stage transition', level: 'info', from: 'HELD' })).toEqual({
      message: 'Stage transition',
      level: 'info',
      from: 'HELD',
    });
    expect(scrubPgDetail('no data here')).toBe('no data here');
  });

  it('survives a cycle', () => {
    const a: Record<string, unknown> = { detail: `Failing row contains (${SECRET})` };
    a.self = a;
    expect(JSON.stringify(redactForLog(a))).not.toContain(SECRET);
  });
});

// M20 (API-9): an unclaimed invitation's id is its bearer secret — whoever holds it can claim it. The request log
// prints the path of every request; it names the route, never the id.
describe('logPath', () => {
  const id = '019b1e2a-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

  it.each([
    [`/api/v1/invitations/${id}`, '/api/v1/invitations/:id'],
    [`/api/invitations/${id}/accept`, '/api/invitations/:id/accept'],
    [`/api/invitations/${id}/decline`, '/api/invitations/:id/decline'],
    [`/api/v1/invitations/${id}/acknowledge`, '/api/v1/invitations/:id/acknowledge'],
  ])('%s is logged as %s', (path, logged) => {
    expect(logPath(path)).toBe(logged);
  });

  it('leaves every other path as it is', () => {
    expect(logPath('/api/sessions/s-1/invitation/confirm')).toBe('/api/sessions/s-1/invitation/confirm');
    expect(logPath('/health')).toBe('/health');
  });

  // AR2-1 (review 2026-12-10): a URL's query can hold the user's words (TTS `?text=`, knowledge-base `?q=`), and the
  // topic-timeline path names a theme drawn from their content. A logged path keeps neither.
  it.each([
    ['/api/tts?text=I%20am%20scared%20of%20him', '/api/tts'],
    ['/api/knowledge-base/search?q=divorce#top', '/api/knowledge-base/search'],
    ['/api/knowledge-base/topics/infidelity', '/api/knowledge-base/topics/:tag'],
    [
      '/api/v1/inner-thoughts/knowledge-base/topics/fear%20of%20being%20left',
      '/api/v1/inner-thoughts/knowledge-base/topics/:tag',
    ],
    [
      // AR3-8: Express routes /Invitations/<id> case-insensitively, so the log does too.
      '/api/v1/Invitations/0193b0a4-1111-7aaa-8bbb-123456789abc/accept',
      '/api/v1/Invitations/:id/accept',
    ],
    ['/API/INVITATIONS/0193b0a4-1111-7aaa-8bbb-123456789abc', '/API/INVITATIONS/:id'],
    [
      // AR3-2: an apostrophe does not end the tag.
      "/api/inner-thoughts/knowledge-base/topics/partner's%20lies%20about%20money",
      '/api/inner-thoughts/knowledge-base/topics/:tag',
    ],
    [
      '/api/inner-thoughts/knowledge-base/topics/fear of being left?x=1',
      '/api/inner-thoughts/knowledge-base/topics/:tag',
    ],
    [
      `https://api.example.com/api/v1/invitations/${id}/accept?ref=mail`,
      'https://api.example.com/api/v1/invitations/:id/accept',
    ],
  ])('%s is logged as %s (AR2-1)', (path, logged) => {
    expect(logPath(path)).toBe(logged);
  });
});

// AR3-1 (review round 3): since Node 20 a JSON.parse SyntaxError quotes its input; a model reply or a transcript
// that fails to parse would be logged in part. The log redactor replaces the quoted snippet with a fixed marker.
describe('JSON.parse messages (AR3-1)', () => {
  const parseError = (input: string): Error => {
    try {
      JSON.parse(input);
    } catch (error) {
      return error as Error;
    }
    throw new Error('parsed');
  };

  it.each([
    ['I am scared to go home', 'scare'],
    ['Sorry, I cannot help with that', 'Sorry'],
    ['scared', 'scared'],
    ['{"summary": "Ada says Tom hit her", "x": oops and more', 'oops'],
  ])('the parse error of %p is logged without its input', async (input, secret) => {
    const error = parseError(input);
    expect(error.message).toContain(secret); // what V8 quotes
    const out = await logged('[Bedrock] Failed to parse tool input JSON:', error);
    expect(out).toContain('is not valid JSON');
    expect(out).not.toContain(secret);
  });

  it.each([
    [`Unexpected token 'S', "Sorry, I c"... is not valid JSON`, 'Unexpected token [snippet] is not valid JSON'],
    [
      `Unexpected token 'o', ..."er", "x": oops and m"... is not valid JSON`,
      'Unexpected token [snippet] is not valid JSON',
    ],
    [`"undefined" is not valid JSON`, '[snippet] is not valid JSON'],
    ['Unexpected token I in JSON at position 0', 'Unexpected token [snippet] in JSON at position 0'],
    ['x: Unexpected token o in JSON at position 3; next', 'x: Unexpected token [snippet] in JSON at position 3; next'],
    ['Unexpected end of JSON input', 'Unexpected end of JSON input'],
    [
      "Expected ':' after property name in JSON at position 4",
      "Expected ':' after property name in JSON at position 4",
    ],
  ])('%s → %s', (input, expected) => {
    expect(scrubJsonParseSnippet(input)).toBe(expected);
    expect(scrubJsonParseSnippet(expected)).toBe(expected);
  });
});
