import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Role } from '../../common/enums';

export const DEFAULT_SESSION_LOCK_TTL_MS = 15 * 60 * 1000; // 15 minutes from last activity

export interface ActiveSessionLock {
  sessionId: string;
  userId: string;
  username: string;
  fullName: string;
  role: Role;
  startedAt: number;
  lastActivityAt: number;
  expiresAt: number;
}

export interface SessionLockPublicStatus {
  active: boolean;
  ttlSeconds: number;
  holder: {
    userId: string;
    username: string;
    fullName: string;
    role: Role;
    startedAt: string;
    lastActivityAt: string;
    expiresAt: string;
    remainingSeconds: number;
  } | null;
}

/**
 * Single-Active-User Control Session Lock (15-minute inactivity timeout).
 *
 * Rules:
 * - SUPER_ADMIN and SYSTEM_ADMIN are exempt (always allowed, never take or get blocked by lock).
 * - All other roles (EMPLOYEE, PARKING_ATTENDANT, CUSTOMER, OPERATOR, MAINTENANCE_ENGINEER, READ_ONLY)
 *   share a single exclusive control slot.
 * - If another user currently holds the lock, login is rejected with HTTP 409 containing the holder's
 *   name and remaining time.
 * - Same user logging in from a second device replaces their previous session (new sessionId).
 * - Inactivity for 15 minutes automatically expires the lock and signs the previous user out.
 */
@Injectable()
export class SessionLockService {
  private lock: ActiveSessionLock | null = null;
  private ttlMs: number = DEFAULT_SESSION_LOCK_TTL_MS;

  /** Allows unit tests to override TTL without waiting 15 minutes. */
  setTtlMsForTesting(ms: number) {
    this.ttlMs = ms;
  }

  isExempt(role: Role): boolean {
    return role === Role.SUPER_ADMIN || role === Role.SYSTEM_ADMIN;
  }

  private pruneIfExpired(now = Date.now()): void {
    if (this.lock && now >= this.lock.expiresAt) {
      this.lock = null;
    }
  }

  getPublicStatus(now = Date.now()): SessionLockPublicStatus {
    this.pruneIfExpired(now);
    const ttlSeconds = Math.ceil(this.ttlMs / 1000);
    if (!this.lock) {
      return { active: false, ttlSeconds, holder: null };
    }
    const remainingSeconds = Math.max(0, Math.ceil((this.lock.expiresAt - now) / 1000));
    return {
      active: true,
      ttlSeconds,
      holder: {
        userId: this.lock.userId,
        username: this.lock.username,
        fullName: this.lock.fullName,
        role: this.lock.role,
        startedAt: new Date(this.lock.startedAt).toISOString(),
        lastActivityAt: new Date(this.lock.lastActivityAt).toISOString(),
        expiresAt: new Date(this.lock.expiresAt).toISOString(),
        remainingSeconds,
      },
    };
  }

  acquireOnLogin(
    user: { id: string; username: string; fullName: string; role: Role },
    now = Date.now(),
  ): { sessionId: string; status: SessionLockPublicStatus } {
    this.pruneIfExpired(now);

    if (this.isExempt(user.role)) {
      return { sessionId: randomUUID(), status: this.getPublicStatus(now) };
    }

    if (this.lock && this.lock.userId !== user.id) {
      const remainingSeconds = Math.max(1, Math.ceil((this.lock.expiresAt - now) / 1000));
      const remainingMin = Math.max(1, Math.ceil(remainingSeconds / 60));
      const holderName = this.lock.fullName || this.lock.username;
      throw new HttpException(
        {
          statusCode: HttpStatus.CONFLICT,
          error: 'Conflict',
          code: 'SESSION_LOCKED_BY_OTHER_USER',
          message:
            `النظام قيد الاستخدام حالياً من قِبل ${holderName} (${this.lock.username}) — يتبقى ${remainingMin} دقيقة. ` +
            `يرجى إبلاغه بالخروج من التطبيق لتتمكن من الدخول. | ` +
            `System is currently in use by ${holderName} (${this.lock.username}) — ${remainingMin} min remaining. Please ask them to sign out first.`,
          lockedBy: {
            userId: this.lock.userId,
            username: this.lock.username,
            fullName: holderName,
            startedAt: new Date(this.lock.startedAt).toISOString(),
            expiresAt: new Date(this.lock.expiresAt).toISOString(),
            remainingSeconds,
          },
        },
        HttpStatus.CONFLICT,
      );
    }

    // Either no lock exists, or the SAME user is logging in from another device -> replace old session!
    const sessionId = randomUUID();
    this.lock = {
      sessionId,
      userId: user.id,
      username: user.username,
      fullName: user.fullName || user.username,
      role: user.role,
      startedAt: now,
      lastActivityAt: now,
      expiresAt: now + this.ttlMs,
    };
    return { sessionId, status: this.getPublicStatus(now) };
  }

  /**
   * Validates an incoming authenticated request against the active session lock.
   * When `touchActivity` is true (mutating user action or explicit extend), resets the 15-min timer.
   */
  validateAndTouch(
    user: { id: string; role: Role },
    sessionId: string | undefined,
    touchActivity: boolean,
    now = Date.now(),
  ): void {
    this.pruneIfExpired(now);
    if (this.isExempt(user.role)) return;

    if (!this.lock) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        error: 'Unauthorized',
        code: 'SESSION_EXPIRED_INACTIVITY',
        message:
          'انتهت مدة جلستك تلقائياً بعد 15 دقيقة من عدم النشاط لإتاحة الدخول لغيرك. | ' +
          'Your session expired automatically after 15 minutes of inactivity so other users can access the system.',
      });
    }

    if (this.lock.userId !== user.id || (sessionId && this.lock.sessionId !== sessionId)) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        error: 'Unauthorized',
        code: 'SESSION_REPLACED',
        message:
          'تم إنهاء جلستك أو استبدالها بتسجيل دخول جديد من جهاز آخر. | ' +
          'Your session was ended or replaced by a sign-in from another device.',
      });
    }

    if (touchActivity) {
      this.lock.lastActivityAt = now;
      this.lock.expiresAt = now + this.ttlMs;
    }
  }

  /** Called during refresh token rotation so an expired/replaced session cannot silently refresh. */
  validateOnRefresh(
    user: { id: string; role: Role },
    now = Date.now(),
  ): string {
    this.pruneIfExpired(now);
    if (this.isExempt(user.role)) return randomUUID();
    if (!this.lock || this.lock.userId !== user.id) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        error: 'Unauthorized',
        code: 'SESSION_EXPIRED_INACTIVITY',
        message:
          'انتهت مدة جلستك تلقائياً — يرجى تسجيل الدخول مجدداً. | Session expired — please sign in again.',
      });
    }
    return this.lock.sessionId;
  }

  /** Explicit "Extend 15 minutes" call by the active holder. */
  touchByUser(userId: string, role: Role, now = Date.now()): SessionLockPublicStatus {
    this.pruneIfExpired(now);
    if (!this.isExempt(role) && this.lock && this.lock.userId === userId) {
      this.lock.lastActivityAt = now;
      this.lock.expiresAt = now + this.ttlMs;
    }
    return this.getPublicStatus(now);
  }

  releaseByUser(userId: string): boolean {
    if (this.lock && this.lock.userId === userId) {
      this.lock = null;
      return true;
    }
    return false;
  }

  forceRelease(now = Date.now()): { released: boolean; previousHolder: { username: string; fullName: string } | null } {
    this.pruneIfExpired(now);
    if (!this.lock) return { released: false, previousHolder: null };
    const prev = { username: this.lock.username, fullName: this.lock.fullName };
    this.lock = null;
    return { released: true, previousHolder: prev };
  }
}
