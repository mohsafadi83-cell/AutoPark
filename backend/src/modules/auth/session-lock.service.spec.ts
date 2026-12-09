import { HttpException, UnauthorizedException } from '@nestjs/common';
import { Role } from '../../common/enums';
import { SessionLockService } from './session-lock.service';

describe('SessionLockService — Single-Active-User 15-min Inactivity Lock', () => {
  let svc: SessionLockService;

  const empA = { id: 'u-emp-a', username: 'attendant', fullName: 'سعد الزعبي', role: Role.PARKING_ATTENDANT };
  const empB = { id: 'u-emp-b', username: 'customer', fullName: 'عميل مواقف', role: Role.CUSTOMER };
  const superAdmin = { id: 'u-sa', username: 'superadmin', fullName: 'Mohammad Al-Safadi', role: Role.SUPER_ADMIN };
  const sysAdmin = { id: 'u-admin', username: 'admin', fullName: 'خالد الطراونة', role: Role.SYSTEM_ADMIN };

  beforeEach(() => {
    svc = new SessionLockService();
    svc.setTtlMsForTesting(15 * 60 * 1000);
  });

  test('User A acquires lock; User B is blocked with 409 naming User A', () => {
    const t0 = 1_700_000_000_000;
    const resA = svc.acquireOnLogin(empA, t0);
    expect(resA.sessionId).toBeTruthy();
    expect(resA.status.active).toBe(true);
    expect(resA.status.holder?.username).toBe('attendant');

    try {
      svc.acquireOnLogin(empB, t0 + 60_000);
      fail('Expected 409 Conflict when another user holds the lock');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      const body = (err as HttpException).getResponse() as Record<string, any>;
      expect((err as HttpException).getStatus()).toBe(409);
      expect(body.code).toBe('SESSION_LOCKED_BY_OTHER_USER');
      expect(body.message).toContain('سعد الزعبي');
      expect(body.lockedBy.username).toBe('attendant');
      expect(body.lockedBy.remainingSeconds).toBe(14 * 60);
    }
  });

  test('SUPER_ADMIN and SYSTEM_ADMIN are exempt and do not disturb User A lock', () => {
    const t0 = 1_700_000_000_000;
    const resA = svc.acquireOnLogin(empA, t0);

    // Admins can always sign in without error
    const resSA = svc.acquireOnLogin(superAdmin, t0 + 5_000);
    const resAdm = svc.acquireOnLogin(sysAdmin, t0 + 10_000);
    expect(resSA.sessionId).toBeTruthy();
    expect(resAdm.sessionId).toBeTruthy();

    // User A still holds the lock undisturbed
    expect(() => svc.validateAndTouch(empA, resA.sessionId, false, t0 + 20_000)).not.toThrow();
    expect(svc.getPublicStatus(t0 + 20_000).holder?.username).toBe('attendant');
  });

  test('Same user signing in from 2nd device replaces old session (old sessionId rejected)', () => {
    const t0 = 1_700_000_000_000;
    const dev1 = svc.acquireOnLogin(empA, t0);
    const dev2 = svc.acquireOnLogin(empA, t0 + 30_000);
    expect(dev2.sessionId).not.toBe(dev1.sessionId);

    // Device 1 is kicked with SESSION_REPLACED
    expect(() => svc.validateAndTouch(empA, dev1.sessionId, false, t0 + 35_000)).toThrow(UnauthorizedException);
    // Device 2 works fine
    expect(() => svc.validateAndTouch(empA, dev2.sessionId, false, t0 + 35_000)).not.toThrow();
  });

  test('15-min inactivity expires lock automatically and allows User B to enter', () => {
    const t0 = 1_700_000_000_000;
    const resA = svc.acquireOnLogin(empA, t0);

    // Passive poll at +10 min does NOT extend inactivity timer
    svc.validateAndTouch(empA, resA.sessionId, false, t0 + 10 * 60_000);
    expect(svc.getPublicStatus(t0 + 10 * 60_000).holder?.remainingSeconds).toBe(5 * 60);

    // Active user command at +10 min DOES reset 15-min timer
    svc.validateAndTouch(empA, resA.sessionId, true, t0 + 10 * 60_000);
    expect(svc.getPublicStatus(t0 + 10 * 60_000).holder?.remainingSeconds).toBe(15 * 60);

    // After 15 min of inactivity from last activity (+25 min), User A expires and User B can enter
    expect(() => svc.validateAndTouch(empA, resA.sessionId, false, t0 + 25 * 60_000)).toThrow(UnauthorizedException);
    const resB = svc.acquireOnLogin(empB, t0 + 25 * 60_000);
    expect(resB.status.holder?.username).toBe('customer');
  });

  test('Manual logout and Admin forceRelease immediately free the lock for User B', () => {
    const t0 = 1_700_000_000_000;
    svc.acquireOnLogin(empA, t0);
    expect(svc.releaseByUser(empA.id)).toBe(true);
    expect(svc.getPublicStatus(t0 + 1000).active).toBe(false);

    svc.acquireOnLogin(empB, t0 + 2000);
    const forced = svc.forceRelease(t0 + 2500);
    expect(forced.released).toBe(true);
    expect(forced.previousHolder?.username).toBe('customer');
    expect(svc.getPublicStatus(t0 + 3000).active).toBe(false);
  });
});
