/**
 * work-k5fk.38 J8: the app client's type omits invitation.inviteeName (app_access has no SELECT on it, H1), so reading
 * it off a default result does not compile. Type-level: the function is never called; ts-jest fails the suite if the
 * @ts-expect-error below stops being an error.
 */
import type { AppPrismaClient } from '../prisma';

describe('the app Prisma client type omits invitation.inviteeName (J8)', () => {
  it('a default invitation row has no inviteeName', () => {
    const readsIt = async (client: AppPrismaClient) => {
      const row = await client.invitation.findFirst({ where: { id: 'x' } });
      // @ts-expect-error inviteeName is omitted from the app client's invitation rows
      return row?.inviteeName;
    };
    expect(typeof readsIt).toBe('function');
  });
});
