/**
 * AR3-1 (review round 3): a hidden block the model wrote that does not parse is logged by its error class only. The
 * block is the model's account of the user's needs or proposals; a parse error's message quotes it (V8's
 * JSON.parse snippet, or the extractor's).
 */
const mockWarn = jest.fn();
jest.mock('../../lib/logger', () => ({
  logger: { warn: (...a: unknown[]) => mockWarn(...a), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { parseMicroTagResponse } from '../micro-tag-parser';

const BAD = 'Tom hit Ada and she is scared {"x": oops';

beforeEach(() => mockWarn.mockReset());

it.each([
  ['needs', `<needs>${BAD}</needs>`],
  ['need', `<need>${BAD}</need>`],
  ['stage4_proposals', `<stage4_proposals>${BAD}</stage4_proposals>`],
  ['stage4_walkthrough', `<stage4_walkthrough>${BAD}</stage4_walkthrough>`],
])('a <%s> block that does not parse is logged without its text', (_tag, block) => {
  parseMicroTagResponse(`<thinking>t</thinking>${block}Visible reply.`);
  expect(mockWarn).toHaveBeenCalled();
  for (const args of mockWarn.mock.calls) {
    for (const arg of args) expect(arg).not.toBeInstanceOf(Error);
    const text = JSON.stringify(args);
    for (const secret of ['Tom', 'scared', 'oops']) expect(text).not.toContain(secret);
  }
});
