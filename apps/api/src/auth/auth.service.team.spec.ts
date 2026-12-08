import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

/**
 * Removing a teammate really removes them, inviting them back restores the
 * same person, and an admin's reset reaches only their own account.
 */
function setup(user: any) {
  const prisma: any = {
    organization: { findUnique: jest.fn(async () => ({ id: 'org1', maxUsers: 10 })) },
    user: {
      findUnique: jest.fn(async () => user),
      update: jest.fn(async ({ data }: any) => ({ ...user, ...data, organization: { id: 'org1', name: 'Org' } })),
      count: jest.fn(async () => 2),
      create: jest.fn(),
    },
    brand: { findMany: jest.fn(async () => []) },
  };
  const config: any = { get: () => 'secret' };
  return { prisma, svc: new AuthService(prisma, config, {} as any) };
}

describe('removing a teammate', () => {
  it('deactivates them, keeping the row and its history', async () => {
    const { svc, prisma } = setup({ id: 'u2', organizationId: 'org1', deactivatedAt: null });
    await expect(svc.removeUser('org1', 'u1', 'u2')).resolves.toEqual({ success: true });
    const { where, data } = prisma.user.update.mock.calls[0][0];
    expect(where).toEqual({ id: 'u2' });
    expect(data.deactivatedAt).toBeInstanceOf(Date);
    expect(data.passwordResetToken).toBeNull();
  });

  it('will not remove yourself or someone in another account', async () => {
    const { svc } = setup({ id: 'u2', organizationId: 'org2', deactivatedAt: null });
    await expect(svc.removeUser('org1', 'u1', 'u1')).rejects.toThrow(/yourself/);
    await expect(svc.removeUser('org1', 'u1', 'u2')).rejects.toThrow(/not found/);
  });

  it('refuses sign-in to a removed person, after the password matched', async () => {
    const password = await bcrypt.hash('right', 4);
    const { svc } = setup({ id: 'u2', email: 'x@y.com', password, organizationId: 'org1', deactivatedAt: new Date(), organization: {} });
    await expect(svc.login('x@y.com', 'wrong')).rejects.toThrow('Invalid credentials');
    await expect(svc.login('x@y.com', 'right')).rejects.toThrow(/removed from the team/);
  });

  it('sends a removed person no reset link', async () => {
    const { svc, prisma } = setup({ id: 'u2', email: 'x@y.com', deactivatedAt: new Date() });
    await expect(svc.forgotPassword('x@y.com')).resolves.toEqual({ success: true });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('brings the same person back when they are invited again', async () => {
    const { svc, prisma } = setup({ id: 'u2', email: 'x@y.com', firstName: 'Old', lastName: 'Name', role: 'AGENT', organizationId: 'org1', deactivatedAt: new Date() });
    await svc.inviteUser({ email: 'x@y.com', firstName: 'Pat', lastName: 'Lee', role: 'ADMIN', organizationId: 'org1', tempPassword: 'temp-pass-1' });
    expect(prisma.user.create).not.toHaveBeenCalled();
    const { where, data } = prisma.user.update.mock.calls[0][0];
    expect(where).toEqual({ id: 'u2' });
    expect(data).toMatchObject({ deactivatedAt: null, firstName: 'Pat', role: 'ADMIN' });
  });
});

describe('an admin resetting a password', () => {
  it('reaches only a teammate in their own account', async () => {
    const { svc, prisma } = setup({ organizationId: 'org2' });
    await expect(svc.resetPassword('org1', 'u9', 'new-pass-123')).rejects.toThrow(/not found/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('resets a teammate in the same account', async () => {
    const { svc, prisma } = setup({ organizationId: 'org1' });
    await expect(svc.resetPassword('org1', 'u2', 'new-pass-123')).resolves.toEqual({ success: true });
    expect(prisma.user.update).toHaveBeenCalled();
  });
});
