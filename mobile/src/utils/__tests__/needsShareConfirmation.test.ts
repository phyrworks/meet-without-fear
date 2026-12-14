import { ApiClientError } from '../../lib/api';
import { needsShareConfirmation, needsShareErrorMessage } from '../needsShareConfirmation';

describe('needsShareConfirmation (M7)', () => {
  const needs = [
    { needId: 'need-1', sharedText: 'I want our talks to feel calm and safe.' },
    { needId: 'need-2', sharedText: 'I want to feel that my effort counts.' },
  ];

  it('shows the exact text the partner will read for every need, in order', () => {
    const { title, message } = needsShareConfirmation('Alex', needs);

    expect(title).toBe('Send these needs?');
    expect(message).toBe(
      'Alex will read:\n\n' +
        '• I want our talks to feel calm and safe.\n' +
        '• I want to feel that my effort counts.\n\n' +
        'You will not be able to edit these needs after sending.'
    );
  });

  it('says "Your partner" when the partner has no name yet', () => {
    expect(needsShareConfirmation(undefined, needs).message.startsWith('Your partner will read:')).toBe(true);
  });
});

describe('needsShareErrorMessage (M7)', () => {
  it("passes on the server's reason when the share was refused, such as needs changed since the preview", () => {
    const stale = new ApiClientError(
      {
        code: 'VALIDATION_ERROR' as never,
        message: 'The wording to share no longer matches your needs. Review it again before sharing.',
      },
      400
    );
    expect(needsShareErrorMessage(stale)).toBe(
      'The wording to share no longer matches your needs. Review it again before sharing.'
    );
  });

  it('asks to try again after a server or network failure', () => {
    const failed = new ApiClientError({ code: 'INTERNAL_ERROR' as never, message: 'Failed to share needs' }, 500);
    expect(needsShareErrorMessage(failed)).toBe('Your needs were not sent. Please try again.');
    expect(needsShareErrorMessage(new Error('offline'))).toBe('Your needs were not sent. Please try again.');
  });
});
