import { createHash } from 'node:crypto';
import {
  lotKey,
  type CombinedOpenRecord,
  type LotIdentity,
  type OpenRecord,
  type Plan,
  type SampleRecord,
  type StationSampleRecord,
  type StationOpenRecord,
  type StationSealRecord,
} from '../wire/record.js';

export type Grade = 'fresh-premium' | 'fresh-standard' | 'processing' | 'reject';
export type GradeCounts = Record<Grade, number>;

export function gradeSample(plan: Plan, sample: SampleRecord): Grade {
  if (sample.color === 0 || sample.massMg < 45_000 || sample.sugarMilli < 8_000) {
    return 'reject';
  }
  if (plan === 'processing') {
    return 'processing';
  }
  if (sample.massMg >= 90_000 && sample.sugarMilli >= 12_000 && sample.color >= 3) {
    return 'fresh-premium';
  }
  if (sample.massMg >= 65_000 && sample.sugarMilli >= 10_000 && sample.color >= 2) {
    return 'fresh-standard';
  }
  return 'processing';
}

export function gradeCounts(plan: Plan, samples: readonly SampleRecord[]): GradeCounts {
  const counts: GradeCounts = {
    'fresh-premium': 0,
    'fresh-standard': 0,
    processing: 0,
    reject: 0,
  };
  for (const sample of samples) {
    counts[gradeSample(plan, sample)]++;
  }
  return counts;
}

export function sealDigest(open: OpenRecord, ordered: readonly SampleRecord[]): string {
  const hash = createHash('sha256');
  hash.update(`orchard-tape/1\n${lotKey(open)}\n${open.plan}:${open.expected}\n`, 'ascii');
  for (const sample of ordered) {
    hash.update(`${sample.seq}:${sample.massMg}:${sample.sugarMilli}:${sample.color}\n`, 'ascii');
  }
  return hash.digest('hex');
}

/**
 * 工位封签摘要：按该工位自己的行号顺序覆盖每一行，
 * 文本同时绑定包装批归属、工位归属方、工位名、计划与果号。
 */
export function stationSealDigest(
  open: StationOpenRecord,
  rows: readonly StationSampleRecord[],
): string {
  const ordered = [...rows].sort((a, b) => a.seq - b.seq);
  const hash = createHash('sha256');
  hash.update(`orchard-station/1\n${lotKey(open)}\n${open.side}:${open.workstation}\n` +
    `${open.plan}:${open.expected}\n`, 'ascii');
  for (const row of ordered) {
    if (row.side === 'scale') {
      hash.update(`${row.seq}:${row.fruit}:${row.massMg}\n`, 'ascii');
    } else {
      hash.update(`${row.seq}:${row.fruit}:${row.sugarMilli}:${row.color}\n`, 'ascii');
    }
  }
  return hash.digest('hex');
}

/** 同一果号在两方证据上合成的完整测量（不含行号，行序采用秤台登记次序）。 */
export type MergedFruit = {
  fruit: string;
  massMg: number;
  sugarMilli: number;
  color: number;
};

export type ProofRef = { workstation: string; digest: string };

/**
 * 组合带封签摘要：绑定两份工位证明的归属与各自封签，
 * 再覆盖按秤台行序排列的果号合成测量。
 */
export function combinedSealDigest(
  identity: LotIdentity,
  plan: Plan,
  expected: number,
  refs: { scale: ProofRef; sugar: ProofRef },
  merged: readonly MergedFruit[],
): string {
  const hash = createHash('sha256');
  hash.update(`orchard-combined/1\n${lotKey(identity)}\n${plan}:${expected}\n`, 'ascii');
  hash.update(`scale:${refs.scale.workstation}:${refs.scale.digest}\n`, 'ascii');
  hash.update(`sugar:${refs.sugar.workstation}:${refs.sugar.digest}\n`, 'ascii');
  for (const row of merged) {
    hash.update(`${row.fruit}:${row.massMg}:${row.sugarMilli}:${row.color}\n`, 'ascii');
  }
  return hash.digest('hex');
}

/** 把两方行记录按果号连接；顺序以秤台行序为准，糖度台次序可以不同。 */
export function mergeStationRows(
  scaleRows: readonly Extract<StationSampleRecord, { side: 'scale' }>[],
  sugarRows: readonly Extract<StationSampleRecord, { side: 'sugar' }>[],
): MergedFruit[] {
  const sugarByFruit = new Map(sugarRows.map(row => [row.fruit, row]));
  return [...scaleRows]
    .sort((a, b) => a.seq - b.seq)
    .map(scale => {
      const sugar = sugarByFruit.get(scale.fruit);
      if (!sugar) {
        throw new Error(`果号 ${scale.fruit} 缺少糖度台证据`);
      }
      return { fruit: scale.fruit, massMg: scale.massMg,
        sugarMilli: sugar.sugarMilli, color: sugar.color };
    });
}

/** 组合带头中的两方封签摘要与实际证明是否一致。 */
export function combinedOpenMatches(
  open: CombinedOpenRecord,
  scaleSeal: StationSealRecord,
  sugarSeal: StationSealRecord,
): boolean {
  return open.scaleDigest === scaleSeal.digest && open.sugarDigest === sugarSeal.digest;
}

export type MissingRange = { first: number; last: number };

export function missingRanges(missing: readonly number[]): MissingRange[] {
  const ranges: MissingRange[] = [];
  for (const seq of missing) {
    const last = ranges.at(-1);
    if (last && last.last + 1 === seq) {
      last.last = seq;
    } else {
      ranges.push({ first: seq, last: seq });
    }
  }
  return ranges;
}
