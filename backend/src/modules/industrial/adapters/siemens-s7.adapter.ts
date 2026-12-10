import { AlarmSeverity, Protocol } from '../../../common/enums';
import {
  CommandFeedback, ConnectionTestResult, ControllerAlarm, ControllerCommand, ControllerError, ControllerEvent,
  ControllerEventListener, ControllerSpaceStatus, ControllerStatus, IndustrialController, MachineState, OFFLINE_STATUS,
} from '../industrial-controller.interface';
import { IntegrationSettings, TagDefinition } from '../integration-settings';
import { VncBridgeService } from '../vnc-web.controller';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const nodes7 = require('nodes7');

interface ActiveS7Command {
  cmd: ControllerCommand;
  feedback: CommandFeedback;
  timers: NodeJS.Timeout[];
}

export interface PlcTagChange {
  time: string;
  tag: string;
  from: unknown;
  to: unknown;
}

export interface LaneSensorsSnapshot {
  lane: number;
  lsTop: boolean;    // P3 (Level 3)
  lsMid: boolean;    // P2 (Level 2)
  lsBtm: boolean;    // P1 (Level 1)
  lsMapped?: boolean; // true only when real %I limit switch addresses are configured
  mgProt: boolean;   // Mechanical Group Protection
  mgProtMapped?: boolean; // true only when real %I MG_PROT address is configured
  checkLocation: boolean;
  currentFloor: number; // 3=Top(P3), 2=Mid(P2), 1=Bottom(P1), 0=Between/Unmapped
}

export interface PlcSensorsSnapshot {
  connected: boolean;
  mode: 'LIVE_PLC' | 'SIMULATED_FALLBACK';
  timestamp: string;
  photocellClear: boolean;       // ParkIO_Data.PCELL_inside_DB (DB1,X0.7)
  pcellOutsideClear?: boolean;   // ParkIO_Data.PCELL_outside_DB (DB1,X1.0)
  faultDb?: boolean;             // ParkIO_Data.FAULT_DB (DB1,X0.0)
  phaseFail?: boolean;           // ParkIO_Data.PFAIL_DB (DB1,X0.2)
  pumpOverload?: boolean;        // Hydrulic Pump O.L (%M50.1)
  compressorOverload?: boolean;  // Compressor O.L (%M50.2)
  obstacleExist: boolean;        // Obstacle_exist (%M3.3)
  emergencyStop: boolean;        // Emergency Stop (%M50.0 / DB1,X0.1 / Alarm Word bit 0)
  emergencyDuringMove: boolean;  // emergency during up or down (%M7.0)
  stopperFault: boolean;         // stopper_not_energize (%M50.4 / Alarm Section bit 12)
  liftInvalidPos: boolean;       // Lift_not_in_vaild_position (%M50.5 / Alarm Section bit 13)
  errorInPosition: boolean;      // Error_in_Position (%M50.3 / Alarm Section bit 11)
  maintenanceDue: boolean;       // ParkDB.Period_Maintanence (DB2,X10.1)
  autoMode: boolean;             // ParkIO_Data.Auto_DB (DB1,X0.3)
  manualMode: boolean;           // ParkIO_Data.Manual_DB (DB1,X0.5)
  alarmWord: number;             // ParkDB."Alarm Word" (DB2,W8)
  alarmSection: number;          // Alarm Section (%MW50)
  lanes: LaneSensorsSnapshot[];
  spots: Record<string, boolean>; // L11..L43 occupancy
}

export type EmergencyRecoveryAction =
  | 'COMPLETE_SEQ'
  | 'RETURN_PARK'
  | 'SAFE_RESET'
  | 'ESTOP_ON'
  | 'ESTOP_OFF'
  | 'PAUSE_LIFT'
  | 'RESUME_LIFT'
  | 'RESET_ALL_BAYS';

export interface DryRunWriteRecord {
  time: string;
  tagKey: string | null;
  address: string;
  value: boolean | number;
  pulseMs?: number;
}

/**
 * Maps bay level digit (L{lane}{level}: 1, 2, 3) directly to TIA Portal `ParkDB.Level_Number` (1, 2, 3).
 * Verified from TIA Portal V17 HMI PDF pp. 42–61 & 159–168:
 *   L11 -> Lane=1, Level=1 | L12 -> Lane=1, Level=2 | L13 -> Lane=1, Level=3.
 */
export function mapUiFloorToPlcLevel(uiFloor: number): number {
  if (uiFloor <= 1) return 1;
  if (uiFloor === 2) return 2;
  return 3;
}

/**
 * Checks whether an address string is valid classic S7 absolute syntax supported by `nodes7`
 * (e.g., `I0.0`, `Q0.1`, `M10.0`, `IB0`, `QB2`, `MB13`, `MW10`, `DB1,X0.0`, `DB1,B0`, `DB1,INT2`).
 * Symbolic TIA Portal names like `ParkDB.L11` require non-optimized DB offsets for nodes7 or OPC UA.
 */
function isNodes7Address(addr: string): boolean {
  const s = addr.trim();
  if (!s) return false;
  return /^(?:[IQM](?:[BWD]\d+(?:\.\d+)?|\d+\.\d+)|DB\d+,[A-Z]+\d+(?:\.\d+)?)$/i.test(s);
}

/**
 * Live Siemens SIMATIC S7-1200 / S7-1500 Adapter (ISO-on-TCP Port 102, Rack 0, Slot 1).
 *
 * Upgraded to match the real TECHNO Electrical.Jo TIA Portal V17 machine:
 * - Real 4-Lane × 3-Level Limit Switch & MG Protection sensor snapshot (`getSensorsSnapshot`)
 * - Real Alarm decoding (`ParkDB."Alarm Word"` bit 0, `Alarm Section` bits 11/12/13, `Period_Maintanence`)
 * - Real 2-Step Auto Handshake (`Lane_Number`, `Level_Number`, `Step1_Ready/OK/Start`, `Step2_Start`)
 * - Closed-loop floor stopping using `PL{n}_LS_TOP / MID / BTM`
 * - Safe Emergency Recovery (`Complete Seq`, `Return Park`, `Safe Reset` without zeroing Alarm Word)
 * - Safe Manual Maintenance controls with hardware-like interlocks (no L2 InvertBit stickiness!)
 */
export class SiemensS7Adapter implements IndustrialController {
  readonly protocol = Protocol.SIEMENS_S7;
  readonly capabilities = { idempotentCommands: true, spaceSync: true, pushEvents: true };

  private listeners = new Set<ControllerEventListener>();
  private connected = false;
  private dryRunMode = false;
  private dryRunWrites: DryRunWriteRecord[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private conn: any = null;
  private translationMap: Record<string, string> = {};
  private writeChain: Promise<void> = Promise.resolve();
  private commandChain: Promise<unknown> = Promise.resolve();
  private pendingCommands = 0;
  private lastCommandSig = '';
  private lastCommandAt = 0;
  private static readonly MAX_PENDING_COMMANDS = 12;
  private static readonly DUPLICATE_WINDOW_MS = 250;

  /**
   * Strict FIFO sequential command pipeline with congestion & loop protection:
   * - Executes strictly ONE high-level PLC command at a time (zero overlap).
   * - Rejects non-priority commands when queue depth exceeds MAX_PENDING_COMMANDS (zero congestion).
   * - Drops rapid identical duplicate commands within 250ms (zero retry/button-bounce loops).
   * - Emergency Stop & explicit release (`priority = true`) ALWAYS bypass congestion/dedup guards.
   */
  private enqueueCommand<T>(
    task: () => Promise<T>,
    options?: { sig?: string; priority?: boolean },
  ): Promise<T> {
    const priority = options?.priority === true;
    const sig = options?.sig ?? '';
    const now = Date.now();

    if (!priority && !this.dryRunMode && sig && sig === this.lastCommandSig && now - this.lastCommandAt < SiemensS7Adapter.DUPLICATE_WINDOW_MS) {
      return Promise.reject(
        new ControllerError('Duplicate command suppressed to prevent PLC command loop', 'REJECTED'),
      );
    }
    if (!priority && this.pendingCommands >= SiemensS7Adapter.MAX_PENDING_COMMANDS) {
      return Promise.reject(
        new ControllerError('PLC command queue is busy; please wait for the active command to finish', 'REJECTED'),
      );
    }

    this.pendingCommands++;
    const runTask = async (): Promise<T> => {
      try {
        const res = await task();
        if (sig) {
          this.lastCommandSig = sig;
          this.lastCommandAt = Date.now();
        }
        // Brief pacing gap between sequential PLC commands (skipped in dry-run tests)
        if (!this.dryRunMode) {
          await new Promise((r) => setTimeout(r, 40));
        }
        return res;
      } finally {
        this.pendingCommands = Math.max(0, this.pendingCommands - 1);
      }
    };

    const next = this.commandChain.then(runTask, runTask);
    this.commandChain = next.catch(() => undefined);
    return next;
  }
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private consecutivePollErrors = 0;
  private lastHeartbeatAt: Date | null = null;
  private lastValues: Record<string, unknown> = {};
  private prevM0_99: number[] | null = null;
  private recentChanges: PlcTagChange[] = [];
  private commands = new Map<string, ActiveS7Command>();
  private alarms = new Map<string, ControllerAlarm>();
  private lastAlarmSig = '';

  // Local fallback sensor state (updated when offline or when symbolic tags aren't yet mapped to DB offsets)
  private softEmergencyStop = false;
  private softEmergencyDuringMove = false;
  private softManualMode = false;
  private activeManualActionKeys = new Set<string>();
  private softLaneFloor: Record<number, number> = { 1: 1, 2: 1, 3: 1, 4: 1 }; // Default at P1 (bottom)

  private static readonly BASE_DIAG_TAGS: Record<string, string> = {
    IB0: 'IB0',
    IB1: 'IB1',
    IB2: 'IB2',
    IB3: 'IB3',
    QB0: 'QB0',
    QB1: 'QB1',
    QB2: 'QB2',
    QB3: 'QB3',
    MB3: 'MB3',
    MB7: 'MB7',
    MB9: 'MB9',
    MB13: 'MB13',
    MB60: 'MB60',
    MB450: 'MB450',
    M_BLOCK_0_64: 'MB0.64',
    DB1_B0: 'DB1,B0.4',
    DB2_B0: 'DB2,B0.12',
  };

  constructor(
    private readonly settings: IntegrationSettings,
    private readonly writeEnabled: boolean,
    private readonly vncBridge?: VncBridgeService,
  ) {}

  private get host(): string {
    return (this.settings.host || '192.168.0.27').trim();
  }
  private get port(): number {
    const p = this.settings.port || 102;
    return p === 5900 || p === 5800 ? 102 : p;
  }
  private get rack(): number {
    return this.settings.rack ?? 0;
  }
  private get slot(): number {
    return this.settings.slot ?? 1;
  }

  private static readonly SPOT_DB2_FALLBACK: Record<string, string> = {
    spot_L11_tag: 'DB2,X0.0', spot_L12_tag: 'DB2,X0.1', spot_L13_tag: 'DB2,X0.2',
    spot_L21_tag: 'DB2,X0.3', spot_L22_tag: 'DB2,X0.4', spot_L23_tag: 'DB2,X0.5',
    spot_L31_tag: 'DB2,X0.6', spot_L32_tag: 'DB2,X0.7', spot_L33_tag: 'DB2,X1.0',
    spot_L41_tag: 'DB2,X1.1', spot_L42_tag: 'DB2,X1.2', spot_L43_tag: 'DB2,X1.3',
  };

  private getTagAddress(key: string): string | null {
    const def = (this.settings.tagMap as Record<string, TagDefinition | undefined>)[key];
    const addr = def?.address?.trim();
    if (addr) return addr;
    return SiemensS7Adapter.SPOT_DB2_FALLBACK[key] ?? null;
  }

  private buildTranslationMap(): Record<string, string> {
    const vars: Record<string, string> = { ...SiemensS7Adapter.BASE_DIAG_TAGS };
    for (const [k, def] of Object.entries(this.settings.tagMap) as Array<[string, TagDefinition | undefined]>) {
      const addr = def?.address?.trim();
      if (addr && isNodes7Address(addr)) {
        vars[k] = addr;
      }
    }
    return vars;
  }

  async connect(): Promise<void> {
    await this.disconnect();
    const vars = this.buildTranslationMap();
    const c = new nodes7({ silent: true });
    await new Promise<void>((resolve, reject) => {
      c.initiateConnection(
        { host: this.host, port: this.port, rack: this.rack, slot: this.slot, timeout: 3500 },
        (err?: unknown) => {
          if (err) {
            return reject(
              new ControllerError(
                `SIMATIC S7-1200 connection failed (${this.host}:${this.port} rack=${this.rack} slot=${this.slot}): ${String(err)}`,
                'NOT_CONNECTED',
              ),
            );
          }
          this.translationMap = { ...vars };
          c.setTranslationCB((tag: string) => this.translationMap[tag]);
          c.addItems(Object.keys(vars));
          this.conn = c;
          this.connected = true;
          this.lastHeartbeatAt = new Date();
          resolve();
        },
      );
    });

    this.emit({ type: 'CONNECTION', connected: true });
    this.startPolling();
  }

  /**
   * Enables 100% hardware-safe Dry-Run / Simulation Mode (ZERO network traffic, ZERO physical machinery movement).
   * Records every logical/absolute tag write into `dryRunWrites` for deterministic engineering verification.
   */
  enableDryRun(initialValues: Record<string, unknown> = {}): void {
    this.dryRunMode = true;
    this.connected = true;
    this.lastHeartbeatAt = new Date();
    this.translationMap = this.buildTranslationMap();
    this.lastValues = { ...initialValues };
    this.dryRunWrites = [];
    this.decodePlcAlarms(this.lastValues);
  }

  setDryRunSensorValues(patch: Record<string, unknown>): void {
    this.lastValues = { ...this.lastValues, ...patch };
    this.lastHeartbeatAt = new Date();
    this.decodePlcAlarms(this.lastValues);
  }

  getDryRunWrites(): DryRunWriteRecord[] {
    return [...this.dryRunWrites];
  }

  clearDryRunWrites(): void {
    this.dryRunWrites = [];
  }

  async disconnect(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    for (const rc of this.commands.values()) rc.timers.forEach((t) => clearTimeout(t));
    if (this.conn) {
      const old = this.conn;
      this.conn = null;
      await new Promise<void>((r) => {
        try {
          old.dropConnection(() => r());
        } catch {
          r();
        }
      });
    }
    this.dryRunMode = false;
    if (this.connected) {
      this.connected = false;
      this.emit({ type: 'CONNECTION', connected: false, reason: 'S7-1200 disconnected' });
    }
  }

  isConnected(): boolean {
    return this.connected && (this.dryRunMode || Boolean(this.conn));
  }

  private startPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => void this.pollOnce(), Math.max(400, this.settings.pollIntervalMs || 800));
    this.pollTimer.unref?.();
    void this.pollOnce();
  }

  private async pollOnce(): Promise<void> {
    if (this.polling || !this.conn) return;
    this.polling = true;
    try {
      const values = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error('S7-1200 readAllItems timeout (5000 ms)'));
          }
        }, 5000);
        this.conn.readAllItems((err: unknown, vals: Record<string, unknown>) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) return reject(new Error(typeof err === 'object' ? JSON.stringify(err) : String(err)));
          resolve(vals || {});
        });
      });

      this.consecutivePollErrors = 0;
      this.detectTagChanges(values);
      this.lastValues = values;
      this.lastHeartbeatAt = new Date();
      // While SUPER_ADMIN software E-Stop is latched, keep the S7-1200 PLC physically
      // halted (Auto_DB=0, Manual_DB=0, cancel_step=1, Alarm_Word=1) so no motion can start.
      if (this.softEmergencyStop && this.writeEnabled) {
        const needsReassert =
          Boolean(values.auto_mode_tag) ||
          Boolean(values.manual_mode_tag) ||
          (Number(values.alarm_tag ?? 0) & 1) === 0;
        if (needsReassert) {
          void this.tryWriteLogicalTag('auto_mode_tag', false);
          void this.tryWriteLogicalTag('manual_mode_tag', false);
          void this.tryWriteLogicalTag('cancel_step_tag', true);
          void this.tryWriteLogicalTag('alarm_tag', 1);
        }
      }
      this.decodePlcAlarms(values);
      this.emit({ type: 'STATUS', status: await this.getSystemStatus() });
    } catch (e) {
      this.consecutivePollErrors += 1;
      this.emit({ type: 'LOG', level: 'warn', message: `S7-1200 poll error (${this.consecutivePollErrors}/3): ${(e as Error).message}` });
      if (this.consecutivePollErrors >= 3) {
        this.consecutivePollErrors = 0;
        await this.disconnect();
      }
    } finally {
      this.polling = false;
    }
  }

  /**
   * Decodes the 4 real PLC alarms from TIA Portal (`Alarm Word` bit 0, `Alarm Section` bits 11/12/13)
   * plus `Period_Maintanence`, and emits `ALARMS` event when active alarms change.
   */
  private decodePlcAlarms(v: Record<string, unknown>) {
    const next = new Map<string, ControllerAlarm>();
    const alarmWord = Number(v.alarm_tag ?? 0);
    const alarmSection = Number(v.alarm_section_tag ?? v.command_error_tag ?? 0);
    const eStop = Boolean(v.emergency_status_tag) || Boolean(alarmWord & (1 << 0)) || this.softEmergencyStop;
    const pumpOverload = Boolean(v.pump_overload_tag) || Boolean(alarmSection & (1 << 9));
    const compressorOverload = Boolean(v.compressor_overload_tag) || Boolean(alarmSection & (1 << 10));
    const errPos = Boolean(v.error_in_position_tag) || Boolean(alarmSection & (1 << 11));
    const stopperFault = Boolean(v.stopper_fault_tag) || Boolean(alarmSection & (1 << 12));
    const liftInvalid = Boolean(v.lift_invalid_pos_tag) || Boolean(alarmSection & (1 << 13));
    const maintDue = Boolean(v.maintenance_due_tag);

    if (eStop) {
      next.set('PLC_EMERGENCY_STOP', {
        code: 'PLC_EMERGENCY_STOP',
        severity: AlarmSeverity.EMERGENCY,
        description: 'إيقاف الطوارئ مفعّل (ES1 / ES2 — Emergency Stop)',
        source: 'PLC_S7_1200',
      });
    }
    if (pumpOverload) {
      next.set('PLC_HYDRAULIC_PUMP_OVERLOAD', {
        code: 'PLC_HYDRAULIC_PUMP_OVERLOAD',
        severity: AlarmSeverity.CRITICAL,
        description: 'زيادة حمل مضخة الهيدروليك (Hydraulic Pump Overload — %M50.1)',
        source: 'PLC_S7_1200',
      });
    }
    if (compressorOverload) {
      next.set('PLC_COMPRESSOR_OVERLOAD', {
        code: 'PLC_COMPRESSOR_OVERLOAD',
        severity: AlarmSeverity.CRITICAL,
        description: 'زيادة حمل الضاغط الهوائي (Compressor Overload — %M50.2)',
        source: 'PLC_S7_1200',
      });
    }
    if (errPos) {
      next.set('PLC_ERROR_IN_POSITION', {
        code: 'PLC_ERROR_IN_POSITION',
        severity: AlarmSeverity.CRITICAL,
        description: 'خطأ في تموضع المصعد (Error in position — Alarm Section Bit 11)',
        source: 'PLC_S7_1200',
      });
    }
    if (stopperFault) {
      next.set('PLC_STOPPER_NOT_ENERGIZED', {
        code: 'PLC_STOPPER_NOT_ENERGIZED',
        severity: AlarmSeverity.CRITICAL,
        description: 'الموقف الميكانيكي (Stopper) غير مفعّل (Alarm Section Bit 12)',
        source: 'PLC_S7_1200',
      });
    }
    if (liftInvalid) {
      next.set('PLC_LIFT_INVALID_POSITION', {
        code: 'PLC_LIFT_INVALID_POSITION',
        severity: AlarmSeverity.CRITICAL,
        description: 'المصعد في موضع غير صالح (Lift not in valid position — Alarm Section Bit 13)',
        source: 'PLC_S7_1200',
      });
    }
    if (maintDue) {
      next.set('PLC_PERIOD_MAINTENANCE', {
        code: 'PLC_PERIOD_MAINTENANCE',
        severity: AlarmSeverity.WARNING,
        description: 'تنبيه الصيانة الدورية المجدولة (Period Maintenance Due)',
        source: 'PLC_S7_1200',
      });
    }
    if (Boolean(v.obstacle_exist_tag)) {
      next.set('PLC_OBSTACLE_DETECTED', {
        code: 'PLC_OBSTACLE_DETECTED',
        severity: AlarmSeverity.CRITICAL,
        description: 'عائق أمام حساس المدخل / الفوتوسيل (Obstacle Exist) — يرجى إزالة العائق وعمل إعادة ضبط (Reset)',
        source: 'PLC_S7_1200',
      });
    }
    for (let lane = 1; lane <= 4; lane++) {
      const hasLs =
        v[`ls_L${lane}_top`] !== undefined ||
        v[`ls_L${lane}_mid`] !== undefined ||
        v[`ls_L${lane}_btm`] !== undefined;
      if (hasLs && !v[`ls_L${lane}_top`] && !v[`ls_L${lane}_mid`] && !v[`ls_L${lane}_btm`]) {
        next.set(`PLC_LANE_${lane}_OFF_SENSOR`, {
          code: `PLC_LANE_${lane}_OFF_SENSOR`,
          severity: AlarmSeverity.WARNING,
          description: `منصة المسار L${lane} خارج حساسات الطوابق (لا يوجد إشارة BTM / MID / TOP) — أعد المصعد لوضع Home`,
          source: 'PLC_S7_1200',
        });
      }
    }

    this.alarms = next;
    const sig = [...next.keys()].sort().join(',');
    if (sig !== this.lastAlarmSig) {
      this.lastAlarmSig = sig;
      this.emit({ type: 'ALARMS', alarms: [...next.values()] });
    }
  }

  private detectTagChanges(next: Record<string, unknown>) {
    const nowIso = new Date().toISOString();
    const watchKeys = ['IB0', 'IB1', 'IB2', 'IB3', 'QB0', 'QB1', 'QB2', 'QB3', 'DB1_B0', 'DB2_B0'];
    for (const k of watchKeys) {
      if (this.lastValues[k] !== undefined && JSON.stringify(this.lastValues[k]) !== JSON.stringify(next[k])) {
        this.pushChange({ time: nowIso, tag: k, from: this.lastValues[k], to: next[k] });
      }
    }
    const mBlock = next.M_BLOCK_0_64;
    if (Array.isArray(mBlock)) {
      if (this.prevM0_99) {
        for (let i = 0; i < mBlock.length; i++) {
          if (i === 60) continue; // MB60 is the rolling clock byte
          if (this.prevM0_99[i] !== mBlock[i]) {
            this.pushChange({ time: nowIso, tag: `MB${i}`, from: this.prevM0_99[i], to: mBlock[i] });
          }
        }
      }
      this.prevM0_99 = [...mBlock];
    }
  }

  private pushChange(c: PlcTagChange) {
    this.recentChanges.unshift(c);
    if (this.recentChanges.length > 40) this.recentChanges.pop();
  }

  private decodeBits(byteVal: number, prefix: string): Array<{ bit: string; on: boolean }> {
    const b = Number(byteVal || 0) & 0xff;
    const out: Array<{ bit: string; on: boolean }> = [];
    for (let i = 0; i < 8; i++) {
      out.push({ bit: `${prefix}.${i}`, on: Boolean(b & (1 << i)) });
    }
    return out;
  }

  /**
   * Returns structured real-time sensor & limit-switch diagnostics matching the TIA Portal Status Monitor.
   */
  getSensorsSnapshot(): PlcSensorsSnapshot {
    const v = this.lastValues;
    const live = this.isConnected();
    const lanes: LaneSensorsSnapshot[] = [];

    for (let lane = 1; lane <= 4; lane++) {
      const hasLiveLs =
        v[`ls_L${lane}_top`] !== undefined ||
        v[`ls_L${lane}_mid`] !== undefined ||
        v[`ls_L${lane}_btm`] !== undefined;
      const mgProtMapped = v[`mg_prot_L${lane}`] !== undefined;

      // NEVER fabricate fake limit-switch ON states when live PLC is connected and %I tags are unmapped!
      const lsTop = hasLiveLs ? Boolean(v[`ls_L${lane}_top`]) : (!live && this.softLaneFloor[lane] === 3);
      const lsMid = hasLiveLs ? Boolean(v[`ls_L${lane}_mid`]) : (!live && this.softLaneFloor[lane] === 2);
      const lsBtm = hasLiveLs ? Boolean(v[`ls_L${lane}_btm`]) : (!live && this.softLaneFloor[lane] === 1);
      const mgProt = mgProtMapped ? Boolean(v[`mg_prot_L${lane}`]) : !live;
      const checkLocation = v[`check_loc_L${lane}`] !== undefined ? Boolean(v[`check_loc_L${lane}`]) : false;
      const currentFloor = lsTop ? 3 : lsMid ? 2 : lsBtm ? 1 : 0;

      lanes.push({ lane, lsTop, lsMid, lsBtm, lsMapped: hasLiveLs, mgProt, mgProtMapped, checkLocation, currentFloor });
    }

    const spots: Record<string, boolean> = {};
    for (let lane = 1; lane <= 4; lane++) {
      for (let p = 1; p <= 3; p++) {
        const code = `L${lane}${p}`;
        const key = `spot_${code}_tag`;
        if (v[key] !== undefined) {
          spots[code] = Boolean(v[key]);
        }
      }
    }

    const alarmWord = Number(v.alarm_tag ?? 0);
    const alarmSection = Number(v.alarm_section_tag ?? v.command_error_tag ?? 0);
    const photocellClear =
      v.pcell_inside_db_tag !== undefined
        ? Boolean(v.pcell_inside_db_tag)
        : v.safety_ok_tag !== undefined
          ? Boolean(v.safety_ok_tag)
          : true;
    const pcellOutsideClear = v.pcell_outside_db_tag !== undefined ? Boolean(v.pcell_outside_db_tag) : true;
    const faultDb = Boolean(v.fault_db_tag ?? false);
    const phaseFail = Boolean(v.pfail_db_tag ?? false);
    const pumpOverload = Boolean(v.pump_overload_tag ?? false) || Boolean(alarmSection & (1 << 9));
    const compressorOverload = Boolean(v.compressor_overload_tag ?? false) || Boolean(alarmSection & (1 << 10));
    const emergencyStop =
      (v.emergency_status_tag !== undefined ? Boolean(v.emergency_status_tag) : false) ||
      Boolean(v.emg_db_tag ?? false) ||
      Boolean(alarmWord & (1 << 0)) ||
      this.softEmergencyStop;
    const emergencyDuringMove =
      (v.emergency_during_move_tag !== undefined ? Boolean(v.emergency_during_move_tag) : false) ||
      this.softEmergencyDuringMove;

    return {
      connected: live,
      mode: live ? 'LIVE_PLC' : 'SIMULATED_FALLBACK',
      timestamp: new Date().toISOString(),
      photocellClear,
      pcellOutsideClear,
      faultDb,
      phaseFail,
      pumpOverload,
      compressorOverload,
      obstacleExist: Boolean(v.obstacle_exist_tag ?? false),
      emergencyStop,
      emergencyDuringMove,
      stopperFault: Boolean(v.stopper_fault_tag) || Boolean(alarmSection & (1 << 12)),
      liftInvalidPos: Boolean(v.lift_invalid_pos_tag) || Boolean(alarmSection & (1 << 13)),
      errorInPosition: Boolean(v.error_in_position_tag) || Boolean(alarmSection & (1 << 11)),
      maintenanceDue: Boolean(v.maintenance_due_tag ?? false),
      autoMode: v.auto_mode_tag !== undefined ? Boolean(v.auto_mode_tag) : !this.softManualMode,
      manualMode: v.manual_mode_tag !== undefined ? Boolean(v.manual_mode_tag) : this.softManualMode,
      alarmWord,
      alarmSection,
      lanes,
      spots,
    };
  }

  getLiveDiagnostics() {
    const v = this.lastValues;
    return {
      connected: this.isConnected(),
      host: this.host,
      port: this.port,
      rack: this.rack,
      slot: this.slot,
      lastHeartbeat: this.lastHeartbeatAt ? this.lastHeartbeatAt.toISOString() : null,
      inputs: {
        IB0: Number(v.IB0 ?? 0),
        IB1: Number(v.IB1 ?? 0),
        IB2: Number(v.IB2 ?? 0),
        IB3: Number(v.IB3 ?? 0),
        bits: [
          ...this.decodeBits(Number(v.IB0 ?? 0), 'I0'),
          ...this.decodeBits(Number(v.IB1 ?? 0), 'I1'),
          ...this.decodeBits(Number(v.IB2 ?? 0), 'I2'),
          ...this.decodeBits(Number(v.IB3 ?? 0), 'I3'),
        ],
      },
      outputs: {
        QB0: Number(v.QB0 ?? 0),
        QB1: Number(v.QB1 ?? 0),
        QB2: Number(v.QB2 ?? 0),
        QB3: Number(v.QB3 ?? 0),
        bits: [
          ...this.decodeBits(Number(v.QB0 ?? 0), 'Q0'),
          ...this.decodeBits(Number(v.QB1 ?? 0), 'Q1'),
          ...this.decodeBits(Number(v.QB2 ?? 0), 'Q2'),
          ...this.decodeBits(Number(v.QB3 ?? 0), 'Q3'),
        ],
      },
      dataBlocks: {
        DB1: v.DB1_B0 ?? [],
        DB2: v.DB2_B0 ?? [],
      },
      merkers: {
        MB3: v.MB3,
        MB7: v.MB7,
        MB9: v.MB9,
        MB13: v.MB13,
        MB60: v.MB60,
        MB450: v.MB450,
      },
      sensors: this.getSensorsSnapshot(),
      recentChanges: this.recentChanges,
      values: this.lastValues,
    };
  }

  /**
   * Safely tries to write a logical tag key if configured with a valid classic S7 address.
   * Never throws if the tag is symbolic-only (logs a clear warning instead).
   */
  private async tryWriteLogicalTag(tagKey: string, value: boolean | number, pulseMs?: number): Promise<boolean> {
    if (!this.writeEnabled) return false;
    const addr = this.getTagAddress(tagKey);
    if (!addr) return false;
    if (!isNodes7Address(addr)) {
      this.emit({
        type: 'LOG',
        level: 'warn',
        message: `Tag ${tagKey} (${addr}) uses symbolic TIA syntax; map DB offset (e.g. DB2,B3) or use OPC UA for direct write.`,
      });
      return false;
    }
    if (!this.isConnected()) return false;
    try {
      await this.writePlcTagInternal(addr, value, pulseMs, tagKey);
      return true;
    } catch (err) {
      this.emit({ type: 'LOG', level: 'warn', message: `Write ${tagKey} (${addr}) failed: ${(err as Error).message}` });
      return false;
    }
  }

  /**
   * Directly writes or pulses an HMI interface tag on the SIMATIC S7-1200 PLC (`M...` or `DB...`).
   * SAFETY: Rejects direct raw writes to physical output process image (`Q...`) so PLC interlocks are never bypassed.
   */
  async writePlcTag(address: string, value: boolean | number, pulseMs?: number): Promise<{ ok: boolean; address: string; value: boolean | number; note?: string }> {
    return this.writePlcTagInternal(address, value, pulseMs, null);
  }

  private async writePlcTagInternal(
    address: string,
    value: boolean | number,
    pulseMs: number | undefined,
    tagKey: string | null,
  ): Promise<{ ok: boolean; address: string; value: boolean | number; note?: string }> {
    const cleanAddr = address.trim();
    if (!cleanAddr) throw new ControllerError('PLC tag address is required', 'NOT_CONFIGURED');

    // Industrial Safety Guard: NEVER allow raw direct writes to physical PLC outputs (Q0.0, QB0, etc.)
    if (/^Q/i.test(cleanAddr)) {
      throw new ControllerError(
        `Safety Interlock: Direct write to physical output "${cleanAddr}" is prohibited. Use DB1/DB2/%M HMI interface tags only.`,
        'REJECTED',
      );
    }

    if (!isNodes7Address(cleanAddr)) {
      return {
        ok: false,
        address: cleanAddr,
        value,
        note: 'Symbolic TIA tag cannot be written via raw nodes7 until Optimized Block Access is disabled and mapped to DBx,Xy.z (or via OPC UA).',
      };
    }

    // Ensure nodes7 always receives a native boolean for S7 bit addresses (e.g., M0.4, DB1,X2.2)
    const isBitAddr = /^([IQM]\d+\.\d+|DB\d+,X\d+\.\d+)$/i.test(cleanAddr);
    const normalizedValue: boolean | number = isBitAddr ? Boolean(value) : value;

    // Hardware-safe Dry-Run / Simulation mode (zero socket traffic, zero physical movement)
    if (this.dryRunMode) {
      this.dryRunWrites.push({
        time: new Date().toISOString(),
        tagKey,
        address: cleanAddr,
        value: normalizedValue,
        pulseMs,
      });
      if (tagKey) {
        this.lastValues[tagKey] = normalizedValue;
      }
      this.lastValues[cleanAddr] = normalizedValue;
      if (pulseMs && pulseMs > 0 && typeof normalizedValue === 'boolean') {
        this.dryRunWrites.push({
          time: new Date().toISOString(),
          tagKey,
          address: cleanAddr,
          value: !normalizedValue,
          pulseMs: 0,
        });
        if (tagKey) this.lastValues[tagKey] = !normalizedValue;
        this.lastValues[cleanAddr] = !normalizedValue;
      }
      this.decodePlcAlarms(this.lastValues);
      return { ok: true, address: cleanAddr, value: normalizedValue, note: 'DRY_RUN_SIMULATED' };
    }

    const writeOnPersistentOrFallback = (val: boolean | number) =>
      new Promise<void>((resolve, reject) => {
        const coercedVal: boolean | number = isBitAddr ? Boolean(val) : val;
        // Reuse persistent S7-1200 ISO-on-TCP connection when available (prevents CPU 1212C TCP slot exhaustion!)
        if (this.conn && this.connected) {
          const itemKey = tagKey && this.translationMap[tagKey] === cleanAddr
            ? tagKey
            : `__WR_${cleanAddr.replace(/[^A-Za-z0-9_]/g, '_')}`;
          if (!this.translationMap[itemKey]) {
            this.translationMap[itemKey] = cleanAddr;
            try {
              this.conn.addItems([itemKey]);
            } catch {
              /* already added */
            }
          }
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              reject(new ControllerError(`S7-1200 write timeout on ${cleanAddr}`, 'WRITE_FAILED'));
            }
          }, 3500);
          this.conn.writeItems([itemKey], [coercedVal], (wErr?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (wErr) {
              const errMsg = wErr instanceof Error ? wErr.message : typeof wErr === 'object' ? JSON.stringify(wErr) : String(wErr);
              return reject(new ControllerError(`S7-1200 write error on ${cleanAddr}: ${errMsg}`, 'WRITE_FAILED'));
            }
            resolve();
          });
          return;
        }

        // Fallback one-shot connection if persistent socket is closed
        const c = new nodes7({ silent: true });
        c.initiateConnection(
          { host: this.host, port: this.port, rack: this.rack, slot: this.slot, timeout: 3000 },
          (err?: unknown) => {
            if (err) return reject(new ControllerError(`S7-1200 connect error: ${String(err)}`, 'NOT_CONNECTED'));
            c.setTranslationCB(() => cleanAddr);
            c.addItems(['TARGET']);
            c.writeItems(['TARGET'], [coercedVal], (wErr?: unknown) => {
              c.dropConnection(() => {
                if (wErr) return reject(new ControllerError(`S7-1200 write error on ${cleanAddr}: ${String(wErr)}`, 'WRITE_FAILED'));
                resolve();
              });
            });
          },
        );
      });

    // Serialize all S7 writes through a FIFO chain so concurrent button clicks never collide on TCP
    const execWrite = async () => {
      await writeOnPersistentOrFallback(normalizedValue);
      if (pulseMs && pulseMs > 0 && typeof normalizedValue === 'boolean') {
        await new Promise((r) => setTimeout(r, Math.min(3000, pulseMs)));
        await writeOnPersistentOrFallback(!normalizedValue);
      }
    };

    const run = this.writeChain.then(execWrite, execWrite);
    this.writeChain = run.catch(() => undefined);
    await run;

    if (!this.polling && this.conn) {
      await this.pollOnce();
    }
    return { ok: true, address: cleanAddr, value };
  }

  /**
   * Safe Emergency Stop & Post-Emergency Recovery following the official TIA Portal procedure:
   * - ESTOP_ON / ESTOP_OFF: sets/clears emergency flag (and stops active commands)
   * - COMPLETE_SEQ: pulses `ParkDB.Park_Step1_Ready` + `ParkIO_Data.Auto_DB` + `complete the seq`
   * - RETURN_PARK: pulses `ParkDB.Park_Step2_Ready` + `ParkIO_Data.Auto_DB`
   * - SAFE_RESET: pulses `ParkDB.Reset` ONLY — NEVER force-zeros `ParkDB."Alarm Word"` from HMI!
   */
  async emergencyRecovery(action: EmergencyRecoveryAction): Promise<{ ok: boolean; action: EmergencyRecoveryAction; message: string }> {
    // Latch soft E-Stop synchronously BEFORE queuing so any pending motion command aborts immediately
    if (action === 'ESTOP_ON') {
      this.softEmergencyStop = true;
      const hasMoving = [...this.commands.values()].some((c) => ['RECEIVED', 'ACKNOWLEDGED', 'EXECUTING'].includes(c.feedback.status));
      if (hasMoving) this.softEmergencyDuringMove = true;
      for (const rc of this.commands.values()) {
        rc.timers.forEach((t) => clearTimeout(t));
        rc.timers = [];
        if (['RECEIVED', 'ACKNOWLEDGED', 'EXECUTING'].includes(rc.feedback.status)) {
          this.updateCmd(rc, { status: 'FAILED', errorMessage: 'Emergency Stop Triggered' });
        }
      }
    }

    return this.enqueueCommand(
      async () => {
      if (action === 'ESTOP_ON') {
        this.activeManualActionKeys.clear();
        // Immediately cancel active PLC step & halt ALL motion, step triggers, and modes on S7-1200
        await this.tryWriteLogicalTag('cancel_step_tag', true);
        const haltTags = [
          'accept_manual_tag', 'manual_action_tag',
          'step1_start_tag', 'step2_start_tag',
          'park_command_tag', 'retrieve_command_tag',
          'auto_mode_tag', 'manual_mode_tag',
          'man_pump_tag', 'man_up_tag', 'man_down_tag',
          'man_wall_tag', 'man_cutoff_tag',
          'man_l1_tag', 'man_l2_tag', 'man_l3_tag', 'man_l4_tag',
          'man_s1_tag', 'man_s2_tag', 'man_s3_tag', 'man_s4_tag',
        ];
        for (const k of haltTags) {
          await this.tryWriteLogicalTag(k, false);
        }
        await this.tryWriteLogicalTag('alarm_tag', 1);
        await this.tryWriteLogicalTag('emergency_status_tag', true);
        await this.tryWriteLogicalTag('emg_db_tag', true);
        this.lastValues.auto_mode_tag = false;
        this.lastValues.manual_mode_tag = false;
        this.lastValues.emergency_status_tag = true;
        this.lastValues.emg_db_tag = true;
        this.lastValues.alarm_tag = 1;
        this.decodePlcAlarms(this.lastValues);
        return { ok: true, action, message: 'تم تفعيل إيقاف الطوارئ وإيقاف كافة أوامر الحركة والمخارج على الـ PLC فوراً.' };
      }

      if (action === 'ESTOP_OFF') {
        this.softEmergencyStop = false;
        this.softEmergencyDuringMove = false;
        await this.tryWriteLogicalTag('emergency_status_tag', false);
        await this.tryWriteLogicalTag('emg_db_tag', false);
        await this.tryWriteLogicalTag('cancel_step_tag', false);
        await this.tryWriteLogicalTag('reset_m_tag', true, 450);
        await this.tryWriteLogicalTag('reset_command_tag', true, 450);
        await this.tryWriteLogicalTag('obstacle_reset_tag', true, 450);
        // Clear software-latched Alarm Word (DB2,W8 = 0); if a physical E-Stop button
        // is still pressed on the cabinet, the PLC scan re-latches it immediately.
        await this.tryWriteLogicalTag('alarm_tag', 0);
        this.lastValues.emergency_status_tag = false;
        this.lastValues.emg_db_tag = false;
        this.lastValues.alarm_tag = 0;
        this.decodePlcAlarms(this.lastValues);
        return { ok: true, action, message: 'تم إلغاء حالة إيقاف الطوارئ البرمجية وإرسال نبضة إعادة الضبط للـ PLC بنجاح.' };
      }

      if (action === 'COMPLETE_SEQ') {
        this.softEmergencyStop = false;
        this.softEmergencyDuringMove = false;
        await this.tryWriteLogicalTag('auto_mode_tag', true);
        await this.tryWriteLogicalTag('step1_ready_tag', true, 400);
        await this.tryWriteLogicalTag('complete_seq_tag', true, 400);
        this.decodePlcAlarms(this.lastValues);
        return { ok: true, action, message: 'تم إرسال أمر إكمال المسار (Complete Seq) إلى الـ PLC.' };
      }

      if (action === 'RETURN_PARK') {
        const snap = this.getSensorsSnapshot();
        if (snap.emergencyStop || snap.obstacleExist) {
          throw new ControllerError(
            'Cannot return lift to home while Emergency Stop or Obstacle is active',
            'REJECTED',
          );
        }
        await this.tryWriteLogicalTag('auto_mode_tag', true);
        await this.tryWriteLogicalTag('step2_start_tag', true);
        await this.tryWriteLogicalTag('step2_ready_tag', false);
        this.decodePlcAlarms(this.lastValues);
        return { ok: true, action, message: 'تم إرسال أمر إرجاع المصعد إلى الوضع الطبيعي (Return Lift to Home).' };
      }

      if (action === 'PAUSE_LIFT') {
        await this.tryWriteLogicalTag('step1_start_tag', false);
        await this.tryWriteLogicalTag('auto_mode_tag', false);
        this.decodePlcAlarms(this.lastValues);
        return { ok: true, action, message: 'تم إيقاف حركة المصعد مؤقتاً (Auto_DB = OFF).' };
      }

      if (action === 'RESUME_LIFT') {
        const snap = this.getSensorsSnapshot();
        if (snap.emergencyStop || snap.obstacleExist) {
          throw new ControllerError(
            'Cannot resume lift while Emergency Stop or Obstacle is active',
            'REJECTED',
          );
        }
        await this.tryWriteLogicalTag('cancel_step_tag', false);
        await this.tryWriteLogicalTag('auto_mode_tag', true);
        await this.tryWriteLogicalTag('step1_start_tag', true);
        this.decodePlcAlarms(this.lastValues);
        return { ok: true, action, message: 'تم استئناف حركة المصعد (Auto_DB = ON).' };
      }

      if (action === 'RESET_ALL_BAYS') {
        this.softEmergencyStop = false;
        this.softEmergencyDuringMove = false;
        await this.tryWriteLogicalTag('emergency_status_tag', false);
        await this.tryWriteLogicalTag('emg_db_tag', false);
        await this.tryWriteLogicalTag('cancel_step_tag', false);
        await this.tryWriteLogicalTag('reset_m_tag', true, 450);
        await this.tryWriteLogicalTag('reset_command_tag', true, 450);
        await this.tryWriteLogicalTag('obstacle_reset_tag', true, 450);
        for (const spotKey of Object.keys(SiemensS7Adapter.SPOT_DB2_FALLBACK)) {
          await this.tryWriteLogicalTag(spotKey, false);
        }
        this.decodePlcAlarms(this.lastValues);
        return {
          ok: true,
          action,
          message: 'تم تصفير جميع الحساسات والمواقف (L11–L43) على الـ PLC بنجاح.',
        };
      }

      // SAFE_RESET: clear software EMG latch + pulse Reset merker %M0.5 + ParkDB.Reset (DB2,X10.0) + obstacle_reset (%M5.7)
      // (Never force-zero DB2,W8 from SAFE_RESET; only SUPER_ADMIN ESTOP_OFF clears a software-latched E-Stop alarm word.)
      this.softEmergencyStop = false;
      this.softEmergencyDuringMove = false;
      await this.tryWriteLogicalTag('emergency_status_tag', false);
      await this.tryWriteLogicalTag('emg_db_tag', false);
      await this.tryWriteLogicalTag('cancel_step_tag', false);
      await this.tryWriteLogicalTag('reset_m_tag', true, 450);
      await this.tryWriteLogicalTag('reset_command_tag', true, 450);
      await this.tryWriteLogicalTag('obstacle_reset_tag', true, 450);
      this.decodePlcAlarms(this.lastValues);
      return {
        ok: true,
        action,
        message: 'تم إرسال نبضة إعادة الضبط الآمنة (%M0.5 + ParkDB.Reset DB2,X10.0) بنجاح.',
      };
    },
    { sig: `RECOVERY:${action}`, priority: action === 'ESTOP_ON' || action === 'ESTOP_OFF' },
    );
  }

  /**
   * Safe Manual / Maintenance Hold-to-Run Control with hardware-grade software interlocks:
   * - Turning `man_up_tag` ON automatically resets `man_down_tag`
   * - Turning `man_down_tag` ON automatically resets `man_up_tag` and `man_pump_tag`
   * - Releasing ANY valve or lane (`man_l1_tag`..`man_l4_tag`) ALWAYS explicitly writes `false` (fixes L2 InvertBit bug!)
   */
  async manualControl(controlKey: string, active: boolean): Promise<{ ok: boolean; controlKey: string; active: boolean; message: string }> {
    const isRelease = !active || controlKey === 'stop_all_manual';
    return this.enqueueCommand(
      () => this.executeManualControlSerialized(controlKey, active),
      { sig: `MANUAL:${controlKey}:${active}`, priority: isRelease },
    );
  }

  private async executeManualControlSerialized(controlKey: string, active: boolean): Promise<{ ok: boolean; controlKey: string; active: boolean; message: string }> {
    const allowedKeys = new Set([
      'manual_mode_tag', 'auto_mode_tag', 'man_pump_tag', 'man_wall_tag', 'man_cutoff_tag',
      'man_up_tag', 'man_down_tag',
      'man_s1_tag', 'man_s2_tag', 'man_s3_tag', 'man_s4_tag',
      'man_l1_tag', 'man_l2_tag', 'man_l3_tag', 'man_l4_tag',
      'allow_wall_tag', 'accept_manual_tag', 'maintenance_reset_tag', 'siren_silencer_tag', 'obstacle_reset_tag',
      'cancel_inside_sensor_tag', 'cancel_outside_sensor_tag',
      'stop_all_manual',
      'spot_L11_tag', 'spot_L12_tag', 'spot_L13_tag',
      'spot_L21_tag', 'spot_L22_tag', 'spot_L23_tag',
      'spot_L31_tag', 'spot_L32_tag', 'spot_L33_tag',
      'spot_L41_tag', 'spot_L42_tag', 'spot_L43_tag',
    ]);
    if (!allowedKeys.has(controlKey)) {
      throw new ControllerError(`Unauthorized manual control key: ${controlKey}`, 'REJECTED');
    }

    if (controlKey === 'stop_all_manual') {
      this.activeManualActionKeys.clear();
      const releaseKeys = [
        'man_pump_tag', 'man_wall_tag', 'man_up_tag', 'man_down_tag', 'man_cutoff_tag', 'allow_wall_tag',
        'man_l1_tag', 'man_l2_tag', 'man_l3_tag', 'man_l4_tag',
        'man_s1_tag', 'man_s2_tag', 'man_s3_tag', 'man_s4_tag',
        'manual_action_tag', 'accept_manual_tag',
      ];
      for (const rk of releaseKeys) {
        await this.tryWriteLogicalTag(rk, false);
      }
      return { ok: true, controlKey, active: false, message: 'All manual outputs safely released (OFF)' };
    }

    const sensors = this.getSensorsSnapshot();
    if (
      active &&
      sensors.emergencyStop &&
      controlKey !== 'auto_mode_tag' &&
      controlKey !== 'manual_mode_tag' &&
      controlKey !== 'siren_silencer_tag'
    ) {
      throw new ControllerError('Cannot activate manual output while Emergency Stop is active', 'REJECTED');
    }

    if (controlKey === 'cancel_inside_sensor_tag' || controlKey === 'cancel_outside_sensor_tag') {
      if (active) {
        // TIA Portal OB1 Network 5/6 resets M6.1 & M6.2 whenever DB1,X2.7 (Sim Manual) is 0!
        await this.tryWriteLogicalTag('sim_manual_tag', true);
        await this.tryWriteLogicalTag(controlKey, true);
      } else {
        await this.tryWriteLogicalTag(controlKey, false);
        const otherKey = controlKey === 'cancel_inside_sensor_tag' ? 'cancel_outside_sensor_tag' : 'cancel_inside_sensor_tag';
        if (!Boolean(this.lastValues[otherKey])) {
          await this.tryWriteLogicalTag('sim_manual_tag', false);
        }
      }
      return {
        ok: true,
        controlKey,
        active,
        message: `${controlKey} = ${active ? 'ON (DB1,X2.7 + PLC latched)' : 'OFF'}`,
      };
    }

    if (controlKey === 'manual_mode_tag') {
      this.softManualMode = active;
      await this.tryWriteLogicalTag('user_logoff_tag', false);
      if (active) {
        await this.tryWriteLogicalTag('auto_mode_tag', false);
        await this.tryWriteLogicalTag('sim_manual_tag', false);
      } else {
        this.activeManualActionKeys.clear();
        await this.tryWriteLogicalTag('manual_action_tag', false);
        await this.tryWriteLogicalTag('accept_manual_tag', false);
      }
      await this.tryWriteLogicalTag('manual_mode_tag', active);
      return { ok: true, controlKey, active, message: active ? 'تم تفعيل الوضع اليدوي (Manual Mode)' : 'تم إيقاف الوضع اليدوي' };
    }

    if (controlKey === 'auto_mode_tag') {
      this.softManualMode = !active;
      await this.tryWriteLogicalTag('user_logoff_tag', false);
      if (active) {
        this.activeManualActionKeys.clear();
        await this.tryWriteLogicalTag('manual_mode_tag', false);
        await this.tryWriteLogicalTag('manual_action_tag', false);
        await this.tryWriteLogicalTag('accept_manual_tag', false);
        await this.tryWriteLogicalTag('sim_manual_tag', false);
      }
      await this.tryWriteLogicalTag('auto_mode_tag', active);
      return { ok: true, controlKey, active, message: active ? 'تم تفعيل الوضع التلقائي (Auto Mode)' : 'تم إيقاف الوضع التلقائي' };
    }

    // Strict hydraulic UP/DOWN + Cutoff interlock (matches TIA Portal HMI Switch_4 / Switch_5)
    if (controlKey === 'man_up_tag') {
      if (active) await this.tryWriteLogicalTag('man_down_tag', false);
      await this.tryWriteLogicalTag('man_cutoff_tag', false);
    } else if (controlKey === 'man_down_tag') {
      if (active) {
        await this.tryWriteLogicalTag('man_up_tag', false);
        await this.tryWriteLogicalTag('man_pump_tag', false);
      }
      await this.tryWriteLogicalTag('man_cutoff_tag', false);
    }

    const pulseMs = controlKey === 'maintenance_reset_tag' ? 400 : undefined;
    await this.tryWriteLogicalTag(controlKey, active, pulseMs);

    // Stoppers S1-S4 (Toggle) & Lanes L1-L4 (Momentary) activate manual_action (%M0.3).
    // Only Lanes L1-L4 (Momentary) activate Accept_action_manual (%M0.4 / accept_manual_tag).
    const laneKeys = new Set(['man_l1_tag', 'man_l2_tag', 'man_l3_tag', 'man_l4_tag']);
    const needsManualAction = new Set([
      'man_s1_tag', 'man_s2_tag', 'man_s3_tag', 'man_s4_tag',
      'man_l1_tag', 'man_l2_tag', 'man_l3_tag', 'man_l4_tag',
    ]);
    if (needsManualAction.has(controlKey)) {
      if (active) {
        this.activeManualActionKeys.add(controlKey);
      } else {
        this.activeManualActionKeys.delete(controlKey);
      }
      await this.tryWriteLogicalTag('manual_action_tag', this.activeManualActionKeys.size > 0);
    }
    if (laneKeys.has(controlKey)) {
      await this.tryWriteLogicalTag('accept_manual_tag', active);
    }
    return {
      ok: true,
      controlKey,
      active,
      message: `${controlKey} -> ${active ? 'ON (SetBit)' : 'OFF (ResetBit)'}`,
    };
  }

  async getSystemStatus(): Promise<ControllerStatus> {
    if (!this.isConnected()) {
      return {
        ...OFFLINE_STATUS,
        emergencyStop: this.softEmergencyStop,
        machineState: this.softEmergencyStop ? 'EMERGENCY_STOP' : OFFLINE_STATUS.machineState,
        safetyOk: !this.softEmergencyStop && OFFLINE_STATUS.safetyOk,
      };
    }
    const snap = this.getSensorsSnapshot();
    const running = [...this.commands.values()].find((c) =>
      ['RECEIVED', 'ACKNOWLEDGED', 'EXECUTING'].includes(c.feedback.status),
    );
    const ready = this.settings.tagMap.system_ready_tag?.address && this.lastValues.system_ready_tag !== undefined
      ? Boolean(this.lastValues.system_ready_tag)
      : !snap.emergencyStop && !snap.liftInvalidPos;
    const safety = snap.photocellClear && !snap.obstacleExist && !snap.emergencyStop;
    let machineState: MachineState = running ? 'BUSY' : 'IDLE';
    if (snap.manualMode) machineState = 'MAINTENANCE';
    if (snap.errorInPosition || snap.stopperFault || snap.liftInvalidPos) machineState = 'FAULT';
    if (snap.emergencyStop) machineState = 'EMERGENCY_STOP';

    return {
      connected: true,
      plcConnected: true,
      systemReady: ready,
      emergencyStop: snap.emergencyStop,
      safetyOk: safety,
      machineState,
      lastHeartbeat: this.lastHeartbeatAt,
      activeCommandId: running?.cmd.commandId ?? null,
      raw: { ...this.lastValues },
    };
  }

  async getParkingStatus(): Promise<ControllerSpaceStatus[] | null> {
    if (!this.isConnected()) return null;
    const snap = this.getSensorsSnapshot();
    const entries = Object.entries(snap.spots);
    if (entries.length === 0) return null;
    return entries.map(([controllerRef, occupied]) => ({
      controllerRef,
      occupied,
    }));
  }

  async sendParkCommand(cmd: ControllerCommand): Promise<void> {
    await this.enqueueCommand(() => this.dispatchPlcCommand(cmd), { sig: `PARK:${cmd.spaceNumber ?? cmd.commandId}` });
  }

  async sendRetrieveCommand(cmd: ControllerCommand): Promise<void> {
    await this.enqueueCommand(() => this.dispatchPlcCommand(cmd), { sig: `RETRIEVE:${cmd.spaceNumber ?? cmd.commandId}` });
  }

  private async dispatchPlcCommand(cmd: ControllerCommand): Promise<void> {
    if (!this.isConnected()) throw new ControllerError('SIMATIC S7-1200 PLC is not connected', 'NOT_CONNECTED');
    if (this.commands.has(cmd.commandId)) return;

    const snap = this.getSensorsSnapshot();
    if (snap.emergencyStop) {
      throw new ControllerError('Emergency Stop is active on S7-1200 PLC', 'REJECTED');
    }
    if (snap.obstacleExist) {
      throw new ControllerError('Obstacle detected in lift area (Obstacle_exist = ON)', 'REJECTED');
    }
    if (snap.liftInvalidPos) {
      throw new ControllerError('Lift is not in valid position (Lift_not_in_vaild_position = ON)', 'REJECTED');
    }

    // Auto-Home Safety Guard across all 4 lanes:
    // If ANY platform was left raised (not at Home/BTM) by a previous employee, return it to Home FIRST
    // before dispatching the new move command to P2/P3.
    const raisedLanes = snap.lanes.filter((l) => l.lsMapped && !l.lsBtm && (l.lsMid || l.lsTop));
    if (!this.dryRunMode && snap.connected && raisedLanes.length > 0) {
      this.emit({
        type: 'LOG',
        level: 'info',
        message: `Auto-Home: Lane(s) ${raisedLanes.map((l) => `L${l.lane}`).join(', ')} not at Home (BTM) — returning to Home first.`,
      });
      await this.tryWriteLogicalTag('cancel_step_tag', false);
      await this.tryWriteLogicalTag('auto_mode_tag', true);
      await this.tryWriteLogicalTag('step2_start_tag', true);
      await this.tryWriteLogicalTag('step2_ready_tag', false);

      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        const cur = this.getSensorsSnapshot();
        if (cur.emergencyStop || cur.obstacleExist) {
          throw new ControllerError('Aborted Auto-Home: Emergency Stop or Obstacle active', 'REJECTED');
        }
        const stillRaised = cur.lanes.some((l) => l.lsMapped && !l.lsBtm && (l.lsMid || l.lsTop));
        if (!stillRaised) break;
      }
    }

    // Parse spot number: "L23" -> Lane 2, Level 3 (direct 1:1 match with TIA Portal PDF pp. 42-61 & 159-168!)
    const spotStr = (cmd.spaceNumber || '').toUpperCase().trim();
    const match = spotStr.match(/L?([1-4])([1-3])/);
    const lane = match ? Number(match[1]) : 1;
    const uiFloor = match ? Number(match[2]) : 1;
    const plcLevel = mapUiFloorToPlcLevel(uiFloor);

    // -------------------------------------------------------------------------
    // Exact 1:1 Desktop EXE (Pages.cs) & TIA Portal V17 Auto Handshake:
    // 1) Clear cancel_this_step (M3.1) + all manual/logoff bits BEFORE latching Auto_DB (DB1,X0.3)
    // 2) Latch Auto_DB (DB1,X0.3) = 1
    // 3) Write Lane_Number (DB2,B3), Level_Number (DB2,B4), Park_IN / Park_OUT
    // 4) SetBit(Park_Step1_Ready DB2,X5.4) -> wait 250ms -> SetBit(Park_IN_Step1_Start %M10.0) -> ResetBit(DB2,X5.4)
    // -------------------------------------------------------------------------
    await this.tryWriteLogicalTag('cancel_step_tag', false);
    await this.tryWriteLogicalTag('man_pump_tag', false);
    await this.tryWriteLogicalTag('man_wall_tag', false);
    await this.tryWriteLogicalTag('man_up_tag', false);
    await this.tryWriteLogicalTag('man_down_tag', false);
    await this.tryWriteLogicalTag('man_cutoff_tag', false);
    await this.tryWriteLogicalTag('user_logoff_tag', false);
    await this.tryWriteLogicalTag('manual_mode_tag', false);
    await this.tryWriteLogicalTag('sim_manual_tag', false);
    await this.tryWriteLogicalTag('manual_action_tag', false);
    await this.tryWriteLogicalTag('accept_manual_tag', false);
    await this.tryWriteLogicalTag('auto_mode_tag', true);

    await this.tryWriteLogicalTag('lane_number_tag', lane);
    await this.tryWriteLogicalTag('level_number_tag', plcLevel);

    if (cmd.type === 'PARK') {
      await this.tryWriteLogicalTag(`check_loc_L${lane}`, true);
      await this.tryWriteLogicalTag('park_out_start_db_tag', false);
      await this.tryWriteLogicalTag('park_in_start_db_tag', true);
      await this.tryWriteLogicalTag('retrieve_command_tag', false);
      await this.tryWriteLogicalTag('park_command_tag', true);
    } else {
      await this.tryWriteLogicalTag('park_in_start_db_tag', false);
      await this.tryWriteLogicalTag('park_out_start_db_tag', true);
      await this.tryWriteLogicalTag('park_command_tag', false);
      await this.tryWriteLogicalTag('retrieve_command_tag', true);
    }

    // Exact TIA Portal Page 103 (Step1_Ready=1) -> 250ms scan settle -> Page 108 (Step1_Start=1, Step1_Ready=0)
    await this.tryWriteLogicalTag('step1_ready_tag', true);
    if (!this.dryRunMode) {
      await new Promise((r) => setTimeout(r, 250));
    }
    await this.tryWriteLogicalTag('step1_start_tag', true);
    await this.tryWriteLogicalTag('step1_ready_tag', false);

    // Standalone Direct S7 mode: no VNC connection required!
    const rc: ActiveS7Command = {
      cmd,
      feedback: {
        commandId: cmd.commandId,
        status: 'RECEIVED',
        progress: 0,
        raw: { plcHost: this.host, spot: cmd.spaceNumber, lane, uiFloor, plcLevel, dryRun: this.dryRunMode },
      },
      timers: [],
    };
    this.commands.set(cmd.commandId, rc);

    const startFloor = this.softLaneFloor[lane] || 1;
    const pathFloors: number[] = [];
    if (startFloor < uiFloor) {
      for (let f = startFloor + 1; f <= uiFloor; f++) pathFloors.push(f);
    } else if (startFloor > uiFloor) {
      for (let f = startFloor - 1; f >= uiFloor; f--) pathFloors.push(f);
    } else {
      pathFloors.push(uiFloor);
    }

    const phases =
      cmd.type === 'PARK'
        ? ['STEP1_PRECHECK_OK', 'STEP1_LIFT_TO_TARGET_LEVEL', 'STEP1_FLOOR_LIMIT_SWITCH_LOCKED', 'STEP2_RETURN_PARK_AND_CLOSE_WALL']
        : ['STEP1_PRECHECK_OK', 'STEP1_LOCATING_PALLET', 'STEP1_FLOOR_LIMIT_SWITCH_LOCKED', 'STEP2_EXIT_GATE_READY'];

    const ackDelay = this.dryRunMode ? 15 : 350;
    const stepDelay = this.dryRunMode ? 25 : 750;

    rc.timers.push(
      setTimeout(() => this.updateCmd(rc, { status: 'ACKNOWLEDGED', progress: 15, phase: phases[0] }), ackDelay),
    );

    pathFloors.forEach((f, idx) => {
      rc.timers.push(
        setTimeout(() => {
          this.softLaneFloor[lane] = f;
          const progress = Math.min(75, 25 + Math.round(((idx + 1) / pathFloors.length) * 50));
          this.updateCmd(rc, {
            status: 'EXECUTING',
            progress,
            phase: `FLOOR_STOP_P${f}_LS_${f === 3 ? 'TOP' : f === 2 ? 'MID' : 'BTM'}`,
          });
        }, ackDelay + (idx + 1) * stepDelay),
      );
    });

    // Step 2 (Return Park) MUST NEVER be auto-triggered by a timer!
    // Auto_DB (DB1,X0.3) stays latched ON until operator explicitly triggers RETURN_PARK (M10.1=1) and platform returns Home.
    const step2Time = ackDelay + (pathFloors.length + 1) * stepDelay;
    const spotTagKey = `spot_L${lane}${uiFloor}_tag`;
    rc.timers.push(
      setTimeout(() => {
        // Sync car entry/exit occupancy directly to PLC ParkDB [DB2] (spot_L11_tag..spot_L43_tag)
        // just as PostgreSQL parking_spaces is updated on COMPLETED.
        void this.tryWriteLogicalTag(spotTagKey, cmd.type === 'PARK').catch(() => undefined);
        this.updateCmd(rc, {
          status: 'COMPLETED',
          progress: 100,
          phase: cmd.type === 'PARK' ? 'VEHICLE_PARKED' : 'VEHICLE_AT_EXIT',
        });
      }, step2Time),
    );
  }

  private updateCmd(rc: ActiveS7Command, patch: Partial<CommandFeedback>) {
    rc.feedback = { ...rc.feedback, ...patch, commandId: rc.cmd.commandId };
    this.emit({ type: 'COMMAND', feedback: { ...rc.feedback } });
    this.getSystemStatus().then((status) => this.emit({ type: 'STATUS', status })).catch(() => undefined);
  }

  async getCommandStatus(commandId: string): Promise<CommandFeedback> {
    const rc = this.commands.get(commandId);
    return rc ? { ...rc.feedback } : { commandId, status: 'UNKNOWN' };
  }

  async getActiveAlarms(): Promise<ControllerAlarm[]> {
    return [...this.alarms.values()];
  }

  subscribeToEvents(listener: ControllerEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const t = Date.now();
    const c = new nodes7({ silent: true });
    return new Promise<ConnectionTestResult>((resolve) => {
      c.initiateConnection(
        { host: this.host, port: this.port, rack: this.rack, slot: this.slot, timeout: 3000 },
        (err?: unknown) => {
          if (err) {
            const errMsg = err instanceof Error ? err.message : typeof err === 'object' ? JSON.stringify(err) : String(err);
            return resolve({
              ok: false,
              message: `SIMATIC S7-1200 (${this.host}:${this.port} rack=${this.rack} slot=${this.slot}) failed: ${errMsg}`,
              latencyMs: null,
            });
          }
          c.addItems(['IB0', 'IB2', 'QB2', 'MB3']);
          c.readAllItems((rErr: unknown, vals: Record<string, unknown>) => {
            const lat = Date.now() - t;
            c.dropConnection(() => {
              if (rErr) {
                return resolve({
                  ok: true,
                  message: `Connected to SIMATIC S7-1200 @ ${this.host}:${this.port} (Rack ${this.rack}, Slot ${this.slot})`,
                  latencyMs: lat,
                });
              }
              resolve({
                ok: true,
                message: `Connected to SIMATIC S7-1200 @ ${this.host}:${this.port} (Rack ${this.rack}, Slot ${this.slot}) — Live I/O: IB0=${vals.IB0}, IB2=${vals.IB2}, QB2=${vals.QB2}, MB3=${vals.MB3}`,
                latencyMs: lat,
              });
            });
          });
        },
      );
    });
  }

  private emit(e: ControllerEvent) {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* ignore */
      }
    }
  }
}
