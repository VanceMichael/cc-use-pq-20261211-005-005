export const MAX_SAMPLES = 2048;
export const MAX_ID_BYTES = 24;
export const MAX_FRUIT_BYTES = 24;
export const MAX_MASS = 2_000_000;
export const MAX_SUGAR = 40_000;
export const MAX_COLOR = 4;

export type Version = 1 | 2;
export type WireVersion = Version | 3 | 4;
export type LotIdentity = { station: string; lot: string };
export type Plan = 'fresh' | 'processing';

/** 双工位的两方证据：秤台只出重量，糖度台只出糖度与色级。 */
export type StationSide = 'scale' | 'sugar';
export const STATION_SIDES: readonly StationSide[] = ['scale', 'sugar'];

export const SIDE_CODE: Record<StationSide, number> = { scale: 1, sugar: 2 };
export const SIDE_FROM_CODE: readonly (StationSide | undefined)[] = [
  undefined, 'scale', 'sugar',
];
export const PLAN_CODE: Record<Plan, number> = { fresh: 1, processing: 2 };
export const PLAN_FROM_CODE: readonly (Plan | undefined)[] = [
  undefined, 'fresh', 'processing',
];

export const KIND_OPEN = 1;
export const KIND_SAMPLE = 2;
export const KIND_SEAL = 3;
export const KIND_STATION_OPEN = 4;
export const KIND_STATION_SAMPLE = 5;
export const KIND_STATION_SEAL = 6;
export const KIND_COMBINED_OPEN = 7;
export const KIND_COMBINED_SEAL = 8;

export type OpenRecord = LotIdentity & {
  kind: 'open';
  seq: 0;
  plan: Plan;
  expected: number;
};

export type SampleRecord = LotIdentity & {
  kind: 'sample';
  seq: number;
  massMg: number;
  sugarMilli: number;
  color: number;
};

export type SealRecord = LotIdentity & {
  kind: 'seal';
  seq: number;
  count: number;
  digest: string;
};

/** 工位证明头：声明归属包装批、工位归属方、工位名、计划与本行数。 */
export type StationOpenRecord = LotIdentity & {
  kind: 'station-open';
  seq: 0;
  side: StationSide;
  workstation: string;
  plan: Plan;
  expected: number;
};

/** 秤台行记录：行号（本工位次序）+ 果号（跨工位连接键）+ 毫克重量。 */
export type ScaleSampleRecord = LotIdentity & {
  kind: 'station-sample';
  side: 'scale';
  seq: number;
  fruit: string;
  massMg: number;
};

/** 糖度台行记录：行号（本工位次序）+ 同一果号 + 千分之一 Brix 与色级。 */
export type SugarSampleRecord = LotIdentity & {
  kind: 'station-sample';
  side: 'sugar';
  seq: number;
  fruit: string;
  sugarMilli: number;
  color: number;
};

export type StationSampleRecord = ScaleSampleRecord | SugarSampleRecord;

export type StationSealRecord = LotIdentity & {
  kind: 'station-seal';
  seq: number;
  side: StationSide;
  workstation: string;
  count: number;
  digest: string;
};

/** 组合带头：绑定包装批、计划、果数以及两方工位封签摘要。 */
export type CombinedOpenRecord = LotIdentity & {
  kind: 'combined-open';
  seq: number;
  plan: Plan;
  expected: number;
  scaleDigest: string;
  sugarDigest: string;
};

/** 组合带封签：摘要覆盖两方证明归属与按果号合成的有序测量。 */
export type CombinedSealRecord = LotIdentity & {
  kind: 'combined-seal';
  seq: number;
  count: number;
  digest: string;
};

export type LegacyTapeRecord = OpenRecord | SampleRecord | SealRecord;
export type DualTapeRecord =
  | StationOpenRecord
  | StationSampleRecord
  | StationSealRecord
  | CombinedOpenRecord
  | CombinedSealRecord;
export type TapeRecord = LegacyTapeRecord | DualTapeRecord;

export class RecordError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function isIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= MAX_ID_BYTES &&
    /^[A-Z0-9]/.test(value) && !/[^A-Z0-9_-]/.test(value);
}

/**
 * 果号是跨两台机器的连接键，允许数字（可带前导零）、大小写字母及 - _ .，
 * 长度与工位编号相同上限 24；首字符必须是字母或数字。
 */
export function isFruitId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_FRUIT_BYTES &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value);
}

export function isVersion(value: number): value is Version {
  return value === 1 || value === 2;
}

export function isWireVersion(value: number): value is WireVersion {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

export function isSide(value: unknown): value is StationSide {
  return value === 'scale' || value === 'sugar';
}

export function isUInt(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function isDigest(value: string): boolean {
  return value.length === 64 && !/[^a-f0-9]/.test(value);
}

export function assertIdentity(identity: LotIdentity): void {
  if (!isIdentifier(identity.station) || !isIdentifier(identity.lot)) {
    throw new RecordError('identifier');
  }
}

export function assertRecord(record: TapeRecord): void {
  assertIdentity(record);
  switch (record.kind) {
    case 'open':
      if (record.seq !== 0 || !isUInt(record.expected, 1, MAX_SAMPLES)) {
        throw new RecordError('open-count');
      }
      if (record.plan !== 'fresh' && record.plan !== 'processing') {
        throw new RecordError('plan');
      }
      break;
    case 'sample':
      if (!isUInt(record.seq, 1, MAX_SAMPLES)) {
        throw new RecordError('sample-sequence');
      }
      if (!isUInt(record.massMg, 1, MAX_MASS) ||
          !isUInt(record.sugarMilli, 0, MAX_SUGAR) ||
          !isUInt(record.color, 0, MAX_COLOR)) {
        throw new RecordError('sample-range');
      }
      break;
    case 'seal':
      if (!isUInt(record.count, 1, MAX_SAMPLES) || record.seq !== record.count + 1) {
        throw new RecordError('seal-count');
      }
      if (!isDigest(record.digest)) {
        throw new RecordError('seal-digest');
      }
      break;
    case 'station-open':
      if (record.seq !== 0 || !isSide(record.side) || !isIdentifier(record.workstation)) {
        throw new RecordError('station-header');
      }
      if (record.plan !== 'fresh' && record.plan !== 'processing') {
        throw new RecordError('plan');
      }
      if (!isUInt(record.expected, 1, MAX_SAMPLES)) {
        throw new RecordError('open-count');
      }
      break;
    case 'station-sample':
      if (!isUInt(record.seq, 1, MAX_SAMPLES) || !isSide(record.side) || !isFruitId(record.fruit)) {
        throw new RecordError('station-row');
      }
      if (record.side === 'scale') {
        if (!isUInt(record.massMg, 1, MAX_MASS)) {
          throw new RecordError('sample-range');
        }
      } else if (!isUInt(record.sugarMilli, 0, MAX_SUGAR) ||
          !isUInt(record.color, 0, MAX_COLOR)) {
        throw new RecordError('sample-range');
      }
      break;
    case 'station-seal':
      if (!isSide(record.side) || !isIdentifier(record.workstation) ||
          !isUInt(record.count, 1, MAX_SAMPLES) || record.seq !== record.count + 1) {
        throw new RecordError('seal-count');
      }
      if (!isDigest(record.digest)) {
        throw new RecordError('seal-digest');
      }
      break;
    case 'combined-open':
      if (record.seq !== 0 ||
          (record.plan !== 'fresh' && record.plan !== 'processing') ||
          !isUInt(record.expected, 1, MAX_SAMPLES) ||
          !isDigest(record.scaleDigest) || !isDigest(record.sugarDigest)) {
        throw new RecordError('combined-header');
      }
      break;
    case 'combined-seal':
      if (record.seq !== 1 || !isUInt(record.count, 1, MAX_SAMPLES) || !isDigest(record.digest)) {
        throw new RecordError('combined-seal');
      }
      break;
    default:
      throw new RecordError('record-kind');
  }
}

/** 协议版本与记录种类必须匹配，避免把双工位记录写进旧版带。 */
export function assertVersionKind(record: TapeRecord, version: WireVersion): void {
  const dualKinds = new Set<DualTapeRecord['kind']>([
    'station-open', 'station-sample', 'station-seal', 'combined-open', 'combined-seal',
  ]);
  const isDual = dualKinds.has(record.kind as DualTapeRecord['kind']);
  if (version <= 2) {
    if (isDual) {
      throw new RecordError('version-kind');
    }
  } else if (version === 3) {
    if (!['station-open', 'station-sample', 'station-seal'].includes(record.kind)) {
      throw new RecordError('version-kind');
    }
  } else if (version === 4) {
    if (!['combined-open', 'combined-seal'].includes(record.kind)) {
      throw new RecordError('version-kind');
    }
  }
}

export function isRepresentable(record: TapeRecord, version: Version): boolean {
  if (version === 2 || record.kind !== 'sample') {
    return true;
  }
  return record.massMg % 1000 === 0 && record.sugarMilli % 100 === 0;
}

export function lotKey(identity: LotIdentity): string {
  return `${identity.station}/${identity.lot}`;
}

export function recordKey(record: TapeRecord): string {
  switch (record.kind) {
    case 'open':
      return `open:${record.plan}:${record.expected}`;
    case 'sample':
      return `sample:${record.massMg}:${record.sugarMilli}:${record.color}`;
    case 'seal':
      return `seal:${record.count}:${record.digest}`;
    case 'station-open':
      return `station-open:${record.side}:${record.workstation}:${record.plan}:${record.expected}`;
    case 'station-sample':
      return record.side === 'scale'
        ? `station-sample:scale:${record.fruit}:${record.massMg}`
        : `station-sample:sugar:${record.fruit}:${record.sugarMilli}:${record.color}`;
    case 'station-seal':
      return `station-seal:${record.side}:${record.workstation}:${record.count}:${record.digest}`;
    case 'combined-open':
      return `combined-open:${record.plan}:${record.expected}:${record.scaleDigest}:${record.sugarDigest}`;
    case 'combined-seal':
      return `combined-seal:${record.count}:${record.digest}`;
  }
}
