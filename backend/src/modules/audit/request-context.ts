import { AsyncLocalStorage } from 'async_hooks';
import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

export interface RequestTelemetry {
  ipAddress: string;
  userAgent: string;
  clientApp: string;
  deviceType: string;
  deviceName: string;
  location: string;
  deviceId: string | null;
  deviceMac: string | null;
}

const storage = new AsyncLocalStorage<RequestTelemetry>();

export function getRequestTelemetry(): RequestTelemetry | undefined {
  return storage.getStore();
}

export function cleanIp(raw?: string | null): string {
  if (!raw) return '127.0.0.1';
  const first = raw.split(',')[0].trim();
  if (!first) return '127.0.0.1';
  if (first === '::1') return '127.0.0.1';
  if (first.startsWith('::ffff:')) return first.slice(7);
  return first;
}

export function isPrivateIp(ip: string): boolean {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === 'localhost' || ip === '::1') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (ip.startsWith('172.')) {
    const second = parseInt(ip.split('.')[1] ?? '', 10);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function classifyLocation(ip: string, explicitLocation?: string | null): string {
  const custom = explicitLocation?.trim();
  if (custom && custom.length > 0 && custom.length <= 160) {
    return custom;
  }
  if (ip === '127.0.0.1' || ip === 'localhost') {
    return 'Company Server (Localhost 127.0.0.1)';
  }
  if (isPrivateIp(ip)) {
    return `Company LAN — On-Site (${ip})`;
  }
  return `External Network — Remote (${ip})`;
}

export function parseDeviceInfo(
  userAgent: string,
  explicitType?: string | null,
  explicitName?: string | null,
): { deviceType: string; deviceName: string } {
  const ua = userAgent || '';
  const uaLower = ua.toLowerCase();

  let browser = '';
  if (uaLower.includes('edg/')) browser = 'Edge';
  else if (uaLower.includes('crios/') || (uaLower.includes('chrome/') && !uaLower.includes('edg/'))) browser = 'Chrome';
  else if (uaLower.includes('firefox/') || uaLower.includes('fxios/')) browser = 'Firefox';
  else if (uaLower.includes('safari/') && !uaLower.includes('chrome/')) browser = 'Safari';

  let detectedType = 'Unknown';
  let detectedName = 'Unknown Device';

  if (uaLower.includes('iphone')) {
    detectedType = 'Mobile';
    detectedName = browser ? `iPhone (${browser})` : 'iPhone';
  } else if (uaLower.includes('ipad')) {
    detectedType = 'Tablet';
    detectedName = browser ? `iPad (${browser})` : 'iPad';
  } else if (uaLower.includes('android')) {
    const isTablet = !uaLower.includes('mobile');
    detectedType = isTablet ? 'Tablet' : 'Mobile';
    const modelMatch = ua.match(/Android [^;]+;\s*([^)]+)\)/i);
    const model = modelMatch?.[1]?.replace(/\s*Build\/.*$/i, '').trim();
    if (model && model.toLowerCase() !== 'k') {
      detectedName = browser ? `${model} (${browser})` : model;
    } else {
      detectedName = isTablet
        ? (browser ? `Android Tablet (${browser})` : 'Android Tablet')
        : (browser ? `Android Mobile (${browser})` : 'Android Mobile');
    }
  } else if (uaLower.includes('windows')) {
    detectedType = 'PC / Laptop';
    detectedName = browser ? `Windows PC (${browser})` : 'Windows PC';
  } else if (uaLower.includes('macintosh') || uaLower.includes('mac os x')) {
    detectedType = 'Laptop / PC';
    detectedName = browser ? `Mac (${browser})` : 'Mac';
  } else if (uaLower.includes('linux') || uaLower.includes('cros')) {
    detectedType = 'PC / Laptop';
    detectedName = browser ? `Linux PC (${browser})` : 'Linux PC';
  } else if (uaLower.includes('dart/')) {
    detectedType = 'Mobile';
    detectedName = 'Mobile App (Flutter)';
  }

  const finalType = explicitType?.trim() || detectedType;
  const finalName = explicitName?.trim() || detectedName;
  return { deviceType: finalType, deviceName: finalName };
}

export function detectClientApp(
  explicitApp: string | null | undefined,
  clientType: string | null | undefined,
  referer: string | null | undefined,
  userAgent: string,
): string {
  const custom = explicitApp?.trim();
  if (custom) return custom;

  const refLower = (referer || '').toLowerCase();
  const uaLower = (userAgent || '').toLowerCase();
  const ctLower = (clientType || '').toLowerCase();

  if (refLower.includes('/mobile')) return 'AutoPark Mobile Web (PWA)';
  if (ctLower === 'mobile') {
    if (uaLower.includes('iphone') || uaLower.includes('ipad') || uaLower.includes('ios')) {
      return 'AutoPark Mobile (iOS)';
    }
    if (uaLower.includes('android')) {
      return 'AutoPark Mobile (Android APK)';
    }
    return 'AutoPark Mobile';
  }
  if (ctLower === 'desktop' || uaLower.includes('autopark-desktop')) {
    return 'AutoPark Desktop (EXE)';
  }
  if (refLower.startsWith('http://') || refLower.startsWith('https://')) {
    return 'AutoPark Web Admin';
  }
  if (uaLower.includes('mozilla/')) return 'AutoPark Web';
  return 'API Client';
}

export function extractRequestTelemetry(req: Request): RequestTelemetry {
  const hdr = (name: string): string | null => {
    const v = req.headers[name.toLowerCase()];
    if (Array.isArray(v)) return v[0] ?? null;
    return typeof v === 'string' ? v : null;
  };

  const ipAddress = cleanIp(
    hdr('x-forwarded-for') || hdr('x-real-ip') || req.ip || req.socket?.remoteAddress || null,
  );
  const userAgent = hdr('user-agent') || '';
  const { deviceType, deviceName } = parseDeviceInfo(
    userAgent,
    hdr('x-device-type'),
    hdr('x-device-name') || hdr('x-device-model'),
  );
  const clientApp = detectClientApp(
    hdr('x-client-app'),
    hdr('x-client-type'),
    hdr('referer'),
    userAgent,
  );
  const location = classifyLocation(ipAddress, hdr('x-client-location'));

  return {
    ipAddress,
    userAgent,
    clientApp,
    deviceType,
    deviceName,
    location,
    deviceId: hdr('x-device-id'),
    deviceMac: hdr('x-device-mac'),
  };
}

@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(req: Request, _res: Response, next: NextFunction): void {
    const telemetry = extractRequestTelemetry(req);
    storage.run(telemetry, () => next());
  }
}
