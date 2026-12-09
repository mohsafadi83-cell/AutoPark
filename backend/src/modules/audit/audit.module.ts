import * as fs from 'fs';
import * as path from 'path';
import { Controller, Get, Injectable, Module, Global, Query, Res } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsOptional, IsString } from 'class-validator';
import type { Response } from 'express';
import { Repository } from 'typeorm';
import { RequireAnyPermission, RequirePermissions } from '../../common/decorators';
import { AlarmSeverity, EventCategory } from '../../common/enums';
import { Paginated, pageParams, paginated, PaginationQuery } from '../../common/pagination';
import { Permission } from '../../common/permissions';
import { iso } from '../../common/utils';
import { AuditLogEntity, SystemEventEntity } from '../../database/entities';
import {
  classifyLocation,
  cleanIp,
  detectClientApp,
  getRequestTelemetry,
  parseDeviceInfo,
} from './request-context';

export class AuditFilterQuery extends PaginationQuery {
  @IsOptional() @IsString() action?: string;
  @IsOptional() @IsString() userId?: string;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsString() from?: string;
  @IsOptional() @IsString() to?: string;
}

export class EventFilterQuery extends PaginationQuery {
  @IsOptional() @IsString() category?: EventCategory;
  @IsOptional() @IsString() severity?: AlarmSeverity;
  @IsOptional() @IsString() from?: string;
  @IsOptional() @IsString() to?: string;
}

function csvEscape(v: unknown): string {
  const s = v == null ? '' : String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function formatAuditRow(r: AuditLogEntity): Record<string, unknown> {
  const rawDetails = (r.details && typeof r.details === 'object' ? { ...r.details } : null) as
    | Record<string, unknown>
    | null;
  const meta = (rawDetails?._meta && typeof rawDetails._meta === 'object'
    ? (rawDetails._meta as Record<string, unknown>)
    : null);

  const ip = cleanIp((meta?.ipAddress as string | undefined) || r.ipAddress || '');
  const ua = r.userAgent || '';
  const parsed = parseDeviceInfo(ua);

  const deviceType = (meta?.deviceType as string | undefined) || parsed.deviceType;
  const deviceName = (meta?.deviceName as string | undefined) || parsed.deviceName;
  const clientApp = (meta?.clientApp as string | undefined) || detectClientApp(null, null, null, ua);
  const location = (meta?.location as string | undefined) || classifyLocation(ip);

  // Strip internal _meta from user-facing details object
  let cleanDetails: Record<string, unknown> | null = null;
  if (rawDetails) {
    const rest = { ...rawDetails };
    delete rest._meta;
    if (Object.keys(rest).length > 0) cleanDetails = rest;
  }

  return {
    id: r.id,
    userId: r.userId,
    username: r.username,
    action: r.action,
    entity: r.entity,
    entityId: r.entityId,
    ipAddress: ip || r.ipAddress,
    userAgent: r.userAgent,
    clientApp,
    deviceType,
    deviceName,
    location,
    details: cleanDetails,
    createdAt: iso(r.createdAt),
  };
}

@Injectable()
export class AuditService {
  constructor(
    @InjectRepository(AuditLogEntity) private readonly auditRepo: Repository<AuditLogEntity>,
    @InjectRepository(SystemEventEntity) private readonly eventRepo: Repository<SystemEventEntity>,
  ) {}

  private appendDailyActivityFile(line: string): void {
    if (process.env.NODE_ENV === 'test') return;
    try {
      const logsDir = path.resolve(process.cwd(), 'logs');
      if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
      const day = new Date().toISOString().slice(0, 10);
      const file = path.join(logsDir, `activity-${day}.log`);
      fs.appendFile(file, `${line}\n`, 'utf8', () => {
        // Best-effort file logging; never fail the request
      });
    } catch {
      // Ignore filesystem errors
    }
  }

  async log(entry: {
    userId?: string | null;
    username?: string | null;
    action: string;
    entity?: string | null;
    entityId?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    details?: Record<string, unknown> | null;
  }) {
    const ctx = getRequestTelemetry();
    const resolvedIp = cleanIp(entry.ipAddress || ctx?.ipAddress || null);
    const resolvedUa = entry.userAgent ?? ctx?.userAgent ?? null;
    const parsed = parseDeviceInfo(resolvedUa || '');
    const clientApp = ctx?.clientApp || detectClientApp(null, null, null, resolvedUa || '');
    const deviceType = ctx?.deviceType || parsed.deviceType;
    const deviceName = ctx?.deviceName || parsed.deviceName;
    const location = ctx?.location || classifyLocation(resolvedIp);

    const enrichedDetails: Record<string, unknown> = {
      ...(entry.details ?? {}),
      _meta: {
        ipAddress: resolvedIp,
        clientApp,
        deviceType,
        deviceName,
        location,
        ...(ctx?.deviceId ? { deviceId: ctx.deviceId } : {}),
        ...(ctx?.deviceMac ? { deviceMac: ctx.deviceMac } : {}),
      },
    };

    const saved = await this.auditRepo.save({
      userId: entry.userId ?? null,
      username: entry.username ?? null,
      action: entry.action,
      entity: entry.entity ?? null,
      entityId: entry.entityId ?? null,
      ipAddress: resolvedIp || null,
      userAgent: resolvedUa,
      details: enrichedDetails,
    });

    const ts = saved.createdAt ? saved.createdAt.toISOString() : new Date().toISOString();
    const extra = entry.details ? ` | details=${JSON.stringify(entry.details)}` : '';
    this.appendDailyActivityFile(
      `[${ts}] user=${entry.username ?? entry.userId ?? 'anonymous'} | action=${entry.action}` +
        (entry.entity ? ` | target=${entry.entity}${entry.entityId ? ':' + entry.entityId : ''}` : '') +
        ` | app="${clientApp}" | device="${deviceType} / ${deviceName}" | ip=${resolvedIp} | location="${location}"${extra}`,
    );

    return saved;
  }

  async recordEvent(entry: {
    eventType: string;
    category: EventCategory;
    severity?: AlarmSeverity;
    message: string;
    source?: string;
    data?: Record<string, unknown> | null;
  }) {
    return this.eventRepo.save({
      eventType: entry.eventType,
      category: entry.category,
      severity: entry.severity ?? AlarmSeverity.INFO,
      message: entry.message,
      source: entry.source ?? 'BACKEND',
      data: entry.data ?? null,
    });
  }

  private buildAuditQuery(q: AuditFilterQuery) {
    const qb = this.auditRepo.createQueryBuilder('a').orderBy('a.created_at', 'DESC');
    if (q.action) qb.andWhere('a.action ILIKE :action', { action: `%${q.action}%` });
    if (q.userId) qb.andWhere('a.user_id = :userId', { userId: q.userId });
    if (q.q) {
      qb.andWhere(
        `(a.username ILIKE :q OR a.action ILIKE :q OR COALESCE(a.entity, '') ILIKE :q OR COALESCE(a.ip_address, '') ILIKE :q OR CAST(COALESCE(a.details, '{}'::jsonb) AS text) ILIKE :q)`,
        { q: `%${q.q}%` },
      );
    }
    if (q.from) qb.andWhere('a.created_at >= :from', { from: new Date(q.from) });
    if (q.to) qb.andWhere('a.created_at <= :to', { to: new Date(q.to) });
    return qb;
  }

  async findAuditLogs(q: AuditFilterQuery): Promise<Paginated<Record<string, unknown>>> {
    const { page, limit, skip, take } = pageParams(q);
    const qb = this.buildAuditQuery(q).skip(skip).take(take);
    const [rows, total] = await qb.getManyAndCount();
    return paginated(rows.map(formatAuditRow), total, page, limit);
  }

  async exportAuditCsv(q: AuditFilterQuery): Promise<string> {
    const rows = await this.buildAuditQuery(q).take(5000).getMany();
    const header = [
      'Date/Time',
      'User',
      'Action',
      'Target',
      'Program / App',
      'Device Type',
      'Device Name',
      'IP Address',
      'Location',
      'Details',
    ].join(',');
    const lines = rows.map((r) => {
      const f = formatAuditRow(r);
      return [
        f.createdAt,
        f.username ?? f.userId ?? '',
        f.action,
        f.entity ? `${f.entity}${f.entityId ? ' ' + f.entityId : ''}` : '',
        f.clientApp,
        f.deviceType,
        f.deviceName,
        f.ipAddress,
        f.location,
        f.details ? JSON.stringify(f.details) : '',
      ]
        .map(csvEscape)
        .join(',');
    });
    return `\uFEFF${header}\n${lines.join('\n')}`;
  }

  async findEvents(q: EventFilterQuery): Promise<Paginated<Record<string, unknown>>> {
    const { page, limit, skip, take } = pageParams(q);
    const qb = this.eventRepo.createQueryBuilder('e').orderBy('e.created_at', 'DESC').skip(skip).take(take);
    if (q.category) qb.andWhere('e.category = :cat', { cat: q.category });
    if (q.severity) qb.andWhere('e.severity = :sev', { sev: q.severity });
    if (q.from) qb.andWhere('e.created_at >= :from', { from: new Date(q.from) });
    if (q.to) qb.andWhere('e.created_at <= :to', { to: new Date(q.to) });
    const [rows, total] = await qb.getManyAndCount();
    return paginated(
      rows.map((e) => ({
        id: e.id,
        eventType: e.eventType,
        category: e.category,
        severity: e.severity,
        message: e.message,
        source: e.source,
        data: e.data,
        createdAt: iso(e.createdAt),
      })),
      total,
      page,
      limit,
    );
  }
}

@Controller()
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get('audit')
  @RequirePermissions(Permission.AUDIT_VIEW)
  getAudit(@Query() q: AuditFilterQuery) {
    return this.auditService.findAuditLogs(q);
  }

  @Get('audit/export')
  @RequirePermissions(Permission.AUDIT_VIEW)
  async exportAudit(@Query() q: AuditFilterQuery, @Res() res: Response) {
    const csv = await this.auditService.exportAuditCsv(q);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="autopark-activity-log-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    res.send(csv);
  }

  @Get('events')
  @RequireAnyPermission(Permission.HISTORY_VIEW_ALL, Permission.DIAGNOSTICS_VIEW)
  getEvents(@Query() q: EventFilterQuery) {
    return this.auditService.findEvents(q);
  }
}

@Global()
@Module({
  providers: [AuditService],
  controllers: [AuditController],
  exports: [AuditService],
})
export class AuditModule {}
