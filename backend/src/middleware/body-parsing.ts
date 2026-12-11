/**
 * Request body parsers for the API.
 *
 * `inflate: false`: a request body with any `Content-Encoding` other than identity is refused with
 * 415 before it is read. No client of this API compresses request bodies (mobile, website and e2e
 * send plain JSON), and body-parser's gunzip path is where GHSA-27r3-jxmh-p828 crashed the process
 * on a gzip body with trailing bytes (work-r3dq). The patched body-parser closes that bug; refusing
 * compressed bodies keeps the decompression code off the request path altogether.
 */
import express from 'express';

export const jsonBodyParser = express.json({ inflate: false });
export const urlencodedBodyParser = express.urlencoded({ extended: true, inflate: false });

/**
 * A body-parser client error (`http-errors`: 400 malformed body, 413 too large, 415 unsupported
 * encoding or charset). Its `type` names the failure; its message can quote the body, so callers
 * must not echo or log the message.
 */
export interface BodyParserError extends Error {
  status: number;
  type: string;
  expose: boolean;
}

export function isBodyParserClientError(err: unknown): err is BodyParserError {
  if (!(err instanceof Error)) return false;
  const e = err as Partial<BodyParserError>;
  return (
    typeof e.type === 'string' && e.expose === true && typeof e.status === 'number' && e.status >= 400 && e.status < 500
  );
}
