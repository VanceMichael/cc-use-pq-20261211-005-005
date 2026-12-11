import {
  assertRecord,
  isFruitId,
  isIdentifier,
  isUInt,
  MAX_COLOR,
  MAX_MASS,
  MAX_SAMPLES,
  MAX_SUGAR,
  type Plan,
  type ScaleSampleRecord,
  type StationOpenRecord,
  type StationSampleRecord,
  type StationSealRecord,
  type StationSide,
  type SugarSampleRecord,
} from '../wire/record.js';
import { stationSealDigest } from '../grading/policy.js';
import { ManifestError } from './manifest.js';

export const MAX_STATION_MANIFEST_BYTES = 384 * 1024;

type RawRow = Record<string, unknown>;

export type StationManifest = {
  open: StationOpenRecord;
  rows: StationSampleRecord[];
  seal: StationSealRecord;
};

function object(value: unknown, field: string, fields: readonly string[]): RawRow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ManifestError(field, '须为对象');
  }
  const data = value as RawRow;
  const unexpected = Object.keys(data).find(key => !fields.includes(key));
  if (unexpected !== undefined) {
    throw new ManifestError(field, '存在未定义字段');
  }
  return data;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isIdentifier(value)) {
    throw new ManifestError(field, '站点、批次或工位编号格式无效');
  }
  return value;
}

function fruit(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isFruitId(value)) {
    throw new ManifestError(field, '果号格式无效（1 至 24 位字母、数字、-、_ 或 .）');
  }
  return value;
}

function number(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ManifestError(field, '须为整数');
  }
  return value;
}

/**
 * 工位清单：
 * { station: 包装线, lot: 包装批, workstation: 工位名, side: 'scale'|'sugar',
 *   plan: 'fresh'|'processing',
 *   rows: [ { fruit, massMg } | { fruit, sugarMilli, color } ] }
 * rows 数组次序即该工位机器行号（从 1 开始），两个工位的次序可以不同。
 */
export function readStationManifest(bytes: Buffer): StationManifest {
  if (bytes.length === 0 || bytes.length > MAX_STATION_MANIFEST_BYTES) {
    throw new ManifestError('manifest', '清单大小超出允许范围');
  }
  let value: unknown;
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(source) as unknown;
  } catch {
    throw new ManifestError('manifest', '须为有效的 UTF-8 JSON');
  }
  const data = object(value, 'manifest',
    ['station', 'lot', 'workstation', 'side', 'plan', 'rows']);
  const station = identifier(data.station, 'station');
  const lot = identifier(data.lot, 'lot');
  const workstation = identifier(data.workstation, 'workstation');
  if (data.side !== 'scale' && data.side !== 'sugar') {
    throw new ManifestError('side', '须为 scale（秤台）或 sugar（糖度台）');
  }
  const side: StationSide = data.side;
  if (data.plan !== 'fresh' && data.plan !== 'processing') {
    throw new ManifestError('plan', '须为 fresh 或 processing');
  }
  const plan: Plan = data.plan;
  if (!Array.isArray(data.rows) || data.rows.length === 0 || data.rows.length > MAX_SAMPLES) {
    throw new ManifestError('rows', '记录数量无效（1 至 2048）');
  }
  const seenFruits = new Set<string>();
  const rows: StationSampleRecord[] = data.rows.map((entry: unknown, index): StationSampleRecord => {
    const field = `rows[${index}]`;
    const fruitId = fruit((entry as RawRow)?.fruit, `${field}.fruit`);
    if (seenFruits.has(fruitId)) {
      throw new ManifestError(`${field}.fruit`, '同一工位证明内果号重复');
    }
    seenFruits.add(fruitId);
    if (side === 'scale') {
      const row = object(entry, field, ['fruit', 'massMg']);
      const massMg = number(row.massMg, `${field}.massMg`);
      if (!isUInt(massMg, 1, MAX_MASS)) {
        throw new ManifestError(`${field}.massMg`, '重量超出协议范围（1 至 2,000,000 毫克）');
      }
      const record: ScaleSampleRecord = {
        station, lot, kind: 'station-sample', side: 'scale', seq: index + 1,
        fruit: fruitId, massMg,
      };
      assertRecord(record);
      return record;
    }
    const row = object(entry, field, ['fruit', 'sugarMilli', 'color']);
    const sugarMilli = number(row.sugarMilli, `${field}.sugarMilli`);
    const color = number(row.color, `${field}.color`);
    if (!isUInt(sugarMilli, 0, MAX_SUGAR)) {
      throw new ManifestError(`${field}.sugarMilli`, '糖度超出协议范围（0 至 40,000 千分之一度 Brix）');
    }
    if (!isUInt(color, 0, MAX_COLOR)) {
      throw new ManifestError(`${field}.color`, '色级超出协议范围（0 至 4）');
    }
    const record: SugarSampleRecord = {
      station, lot, kind: 'station-sample', side: 'sugar', seq: index + 1,
      fruit: fruitId, sugarMilli, color,
    };
    assertRecord(record);
    return record;
  });
  const open: StationOpenRecord = {
    station, lot, kind: 'station-open', seq: 0, side, workstation, plan,
    expected: rows.length,
  };
  const digest = stationSealDigest(open, rows);
  const seal: StationSealRecord = {
    station, lot, kind: 'station-seal', seq: rows.length + 1, side, workstation,
    count: rows.length, digest,
  };
  return { open, rows, seal };
}
