/**
 * Error Handling Middleware
 *
 * Centralized error handling for the API with standardized error responses.
 */

import { Request, Response, NextFunction } from 'express';
import { ErrorCode, ApiError, ApiResponse } from '@meet-without-fear/shared';
import { ZodError } from 'zod';
import { logger } from '../lib/logger';
import { logPath, scrubPgDetail } from '../lib/log-redact';
import { Prisma } from '../generated/prisma/client';
import { isBodyParserClientError } from './body-parsing';

// ============================================================================
// API Error Classes
// ============================================================================

export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public statusCode: number = 500,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super(ErrorCode.UNAUTHORIZED, message, 401);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Access denied') {
    super(ErrorCode.FORBIDDEN, message, 403);
  }
}

/** First login with no verified primary email: no account is created for it. */
export class EmailNotVerifiedError extends AppError {
  constructor(message = 'A verified primary email address is required to use this account') {
    super(ErrorCode.EMAIL_NOT_VERIFIED, message, 403);
  }
}

/**
 * First login whose email already belongs to an account bound to a different
 * (or no) sign-in identity. The account is never re-bound automatically.
 */
export class AccountLinkConflictError extends AppError {
  constructor(message = 'This email address is already linked to another sign-in. Contact support.') {
    super(ErrorCode.ACCOUNT_LINK_CONFLICT, message, 409);
  }
}

/**
 * First login whose verified email the database's `email` domain refuses (length, format or shape: 23514 / 23502
 * from app.create_user; platform L3, work-k5fk.34). Was a 400 VALIDATION_ERROR the client could not explain.
 */
export class EmailNotAcceptedError extends AppError {
  constructor(message = "This account's email address can't be used here. Contact support.") {
    super(ErrorCode.EMAIL_NOT_ACCEPTED, message, 403);
  }
}

export class NotFoundError extends AppError {
  constructor(resource = 'Resource', message?: string) {
    super(ErrorCode.NOT_FOUND, message || `${resource} not found`, 404);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource already exists') {
    super(ErrorCode.CONFLICT, message, 409);
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Validation failed', details?: Record<string, unknown>) {
    super(ErrorCode.VALIDATION_ERROR, message, 400, details);
  }
}

export class ConsentRequiredError extends AppError {
  constructor(message = 'Consent required to access this resource') {
    super(ErrorCode.CONSENT_REQUIRED, message, 403);
  }
}

export class SessionNotActiveError extends AppError {
  constructor(message = 'Session is not active') {
    super(ErrorCode.SESSION_NOT_ACTIVE, message, 400);
  }
}

export class GateNotSatisfiedError extends AppError {
  constructor(message = 'Gate requirements not satisfied') {
    super(ErrorCode.GATE_NOT_SATISFIED, message, 400);
  }
}

export class InternalServerError extends AppError {
  constructor(message = 'Internal server error') {
    super(ErrorCode.INTERNAL_ERROR, message, 500);
  }
}

// ============================================================================
// Error Handler Middleware
// ============================================================================

/**
 * Formats a Zod validation error into a details object
 */
function formatZodError(error: ZodError): Record<string, string[]> {
  const details: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const path = issue.path.join('.') || 'value';
    if (!details[path]) {
      details[path] = [];
    }
    details[path].push(issue.message);
  }
  return details;
}

const BODY_PARSER_MESSAGES: Record<number, string> = {
  413: 'Request body too large',
  415: 'Unsupported request body encoding',
};

/**
 * Error handler middleware
 * Must be registered last in the middleware chain
 */
export function errorHandler(
  err: Error,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _next: NextFunction,
): void {
  // A body-parser refusal (malformed body, too large, compressed or unsupported charset) is the
  // client's error: answer with its status. Its message can quote the body, so neither log nor echo it.
  if (isBodyParserClientError(err)) {
    if (process.env.NODE_ENV !== 'test') {
      logger.warn(`[BodyParser] ${err.type}`, { status: err.status, path: logPath(req.path), method: req.method });
    }
    const response: ApiResponse<never> = {
      success: false,
      error: { code: ErrorCode.VALIDATION_ERROR, message: BODY_PARSER_MESSAGES[err.status] ?? 'Invalid request body' },
    };
    res.status(err.status).json(response);
    return;
  }

  // A Postgres constraint violation carries the offending row (or key values)
  // in its detail. Classify it from the safe fields only, before anything is
  // logged or echoed.
  const violation = getPgConstraintViolation(err);

  // Log error — use warn for expected client errors (4xx) so they don't reach Sentry.
  // Constraint violations log at error level: they mean the app tried to write
  // data the schema forbids, which is a bug worth seeing in Sentry.
  // Everything logged goes through scrubPgDetail; a constraint violation logs
  // only its classification, never the driver's message.
  if (process.env.NODE_ENV !== 'test') {
    const is4xx = !violation && err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500;
    const logFn = is4xx ? logger.warn.bind(logger) : logger.error.bind(logger);
    const safeMessage = violation ? describeViolation(violation) : scrubPgDetail(err.message);
    logFn(`[${err.name}] ${safeMessage}`, {
      ...(is4xx ? {} : { stack: safeStack(err, safeMessage) }),
      ...(violation ? { sqlState: violation.sqlState, constraint: violation.constraint } : {}),
      path: logPath(req.path),
      method: req.method,
    });
  }

  if (violation) {
    const response: ApiResponse<never> = {
      success: false,
      error: {
        code: violation.status === 409 ? ErrorCode.CONFLICT : ErrorCode.VALIDATION_ERROR,
        message: describeViolation(violation),
        ...(violation.constraint ? { details: { constraint: violation.constraint } } : {}),
      },
    };
    res.status(violation.status).json(response);
    return;
  }

  // Handle Zod validation errors
  if (err instanceof ZodError) {
    const response: ApiResponse<never> = {
      success: false,
      error: {
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Validation failed',
        details: formatZodError(err),
      },
    };
    res.status(400).json(response);
    return;
  }

  // A malformed id. Every primary key is a Postgres uuid, so a lookup by an id
  // that is not one fails in the database (P2007, or P2010 from a raw query)
  // where it used to find nothing.
  // Answer as the lookup used to: the resource does not exist.
  if (isMalformedIdError(err)) {
    const response: ApiResponse<never> = {
      success: false,
      error: { code: ErrorCode.NOT_FOUND, message: 'Resource not found' },
    };
    res.status(404).json(response);
    return;
  }

  // Handle our custom AppError
  if (err instanceof AppError) {
    const apiError: ApiError = {
      code: err.code,
      message: scrubPgDetail(err.message),
      details: err.details,
    };
    const response: ApiResponse<never> = {
      success: false,
      error: apiError,
    };
    res.status(err.statusCode).json(response);
    return;
  }

  // Handle unknown errors
  const response: ApiResponse<never> = {
    success: false,
    error: {
      code: ErrorCode.INTERNAL_ERROR,
      message: process.env.NODE_ENV === 'production' ? 'An unexpected error occurred' : scrubPgDetail(err.message),
    },
  };
  res.status(500).json(response);
}

// ============================================================================
// Postgres constraint violations
// ============================================================================
//
// Postgres reports a constraint violation with a `detail` that quotes the data:
//   CHECK / NOT NULL   "Failing row contains (<every column of the row>)."
//   UNIQUE / FK / EXCL "Key (<cols>)=(<values>) already exists." (etc.)
// For this app the row can be private message content, so neither may reach a
// client or a log (and through the logger, Sentry).
//
// How they surface (observed, Prisma 7.10 + @prisma/adapter-pg, PG 18):
//   - PrismaClientKnownRequestError P2010 (raw query), P2039 (model query,
//     unmapped SQLSTATE such as 23514), P2002 (unique), P2003 (FK), P2011
//     (null). The SQLSTATE is in meta.driverAdapterError.cause.originalCode;
//     for unmapped codes (CHECK) the cause also carries `detail`.
//   - Prisma 6-style raw errors: meta.code (SQLSTATE) + meta.message, where the
//     message can embed "DETAIL: ...".
//   - A raw `pg` DatabaseError: own `code`, `constraint`, `column`, `detail`.
// Only the SQLSTATE, the constraint name and the column name are read; they
// are schema identifiers, not data.

type ViolationKind = 'check' | 'not_null' | 'unique' | 'foreign_key' | 'exclusion' | 'restrict';

export interface PgConstraintViolation {
  kind: ViolationKind;
  sqlState: string;
  status: 400 | 409;
  /** Constraint name, or the column name for NOT NULL (which has no constraint name). */
  constraint?: string;
}

const SQLSTATE_KINDS: Record<string, { kind: ViolationKind; status: 400 | 409 }> = {
  '23514': { kind: 'check', status: 400 },
  '23502': { kind: 'not_null', status: 400 },
  '23505': { kind: 'unique', status: 409 },
  '23P01': { kind: 'exclusion', status: 409 },
  '23503': { kind: 'foreign_key', status: 409 },
  '23001': { kind: 'restrict', status: 409 },
};

/** Prisma codes that are constraint violations even when no SQLSTATE is attached. */
const PRISMA_CODE_SQLSTATE: Record<string, string> = {
  P2002: '23505',
  P2003: '23503',
  P2004: '23514',
  P2011: '23502',
};

const KIND_LABEL: Record<ViolationKind, string> = {
  check: 'check constraint',
  not_null: 'not-null constraint on column',
  unique: 'unique constraint',
  foreign_key: 'foreign key constraint',
  exclusion: 'exclusion constraint',
  restrict: 'restrict constraint',
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** `... constraint "name"` or `... column "name"` from a Postgres message (identifiers only). */
function nameFromMessage(message: string | undefined, kind: ViolationKind): string | undefined {
  if (!message) return undefined;
  const re = kind === 'not_null' ? /column "((?:[^"]|"")+)"/ : /constraint "((?:[^"]|"")+)"/;
  return scrubPgDetail(message).match(re)?.[1];
}

/**
 * Classifies a Postgres constraint violation from any shape it surfaces in.
 * Returns null for everything else. Reads only SQLSTATE and identifiers.
 */
export function getPgConstraintViolation(err: unknown): PgConstraintViolation | null {
  const e = asRecord(err);
  if (!e) return null;

  let sqlState: string | undefined;
  let constraint: string | undefined;
  let message: string | undefined; // a Postgres message, used only to extract identifiers

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const meta = asRecord(err.meta);
    const cause = asRecord(asRecord(meta?.driverAdapterError)?.cause);
    sqlState = str(cause?.originalCode) ?? str(meta?.code) ?? PRISMA_CODE_SQLSTATE[err.code];
    message = str(cause?.originalMessage) ?? str(meta?.message) ?? err.message;
    const c = asRecord(cause?.constraint);
    constraint =
      str(c?.index) ??
      (Array.isArray(c?.fields) ? (c?.fields as unknown[]).join(', ') : undefined) ??
      str(meta?.constraint) ??
      (Array.isArray(meta?.target) ? (meta?.target as unknown[]).join(', ') : str(meta?.target));
  } else if (typeof e.code === 'string' && typeof e.severity === 'string') {
    // node-postgres DatabaseError
    sqlState = e.code;
    constraint = e.code === '23502' ? str(e.column) : str(e.constraint);
    message = str(e.message);
  } else {
    return null;
  }

  const mapped = sqlState ? SQLSTATE_KINDS[sqlState] : undefined;
  if (!sqlState || !mapped) return null;

  return {
    ...mapped,
    sqlState,
    constraint:
      (mapped.kind === 'not_null' ? undefined : constraint) ?? nameFromMessage(message, mapped.kind) ?? constraint,
  };
}

/**
 * The SQLSTATE of a database error in any shape it surfaces in (the three
 * above), or undefined. For a caller that maps a function's own refusals
 * (e.g. app.session_archive: P0002 / 42501 / 23514) to HTTP answers.
 */
export function getPgSqlState(err: unknown): string | undefined {
  const e = asRecord(err);
  if (!e) return undefined;
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const meta = asRecord(err.meta);
    const cause = asRecord(asRecord(meta?.driverAdapterError)?.cause);
    return str(cause?.originalCode) ?? str(meta?.code) ?? PRISMA_CODE_SQLSTATE[err.code];
  }
  if (typeof e.code === 'string' && typeof e.severity === 'string') return e.code;
  return undefined;
}

function describeViolation(v: PgConstraintViolation): string {
  const label = KIND_LABEL[v.kind];
  return v.constraint ? `Request violates ${label} "${v.constraint}"` : `Request violates a ${label}`;
}

// scrubPgDetail lives in lib/log-redact.ts, where the logger's format uses it on every line (work-k5fk.30).
export { scrubPgDetail };

/** The stack as logged: unchanged unless its header quoted data, else rebuilt from the safe message. */
function safeStack(err: Error, safeMessage: string): string | undefined {
  if (!err.stack) return undefined;
  if (safeMessage === err.message && scrubPgDetail(err.stack) === err.stack) return err.stack;
  const frames = err.stack.split('\n').filter(line => /^\s+at /.test(line));
  return [`${err.name}: ${safeMessage}`, ...frames].join('\n');
}

/**
 * Prisma's error for a value Postgres rejects as a uuid ("invalid input syntax
 * for type uuid", SQLSTATE 22P02): P2007 from a model query, P2010 from a raw
 * one (`${id}::uuid`). A valid uuid of another version is not this: a model
 * query binds it as plain uuid and finds nothing; a `::uuid7` cast or a write
 * fails the domain CHECK (23514), which the constraint branch answers 400.
 */
export function isMalformedIdError(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code === 'P2007') return /type uuid/.test(err.message);
  if (err.code === 'P2010') {
    const cause = asRecord(asRecord(asRecord(err.meta)?.driverAdapterError)?.cause);
    return cause?.originalCode === '22P02' && /type uuid/.test(str(cause?.originalMessage) ?? '');
  }
  return false;
}

/**
 * 404 handler for unmatched routes
 */
export function notFoundHandler(req: Request, res: Response): void {
  const response: ApiResponse<never> = {
    success: false,
    error: {
      code: ErrorCode.NOT_FOUND,
      message: `Route ${req.method} ${req.path} not found`,
    },
  };
  res.status(404).json(response);
}

/**
 * Async handler wrapper to catch async errors
 */
export function asyncHandler<T>(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<T>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
