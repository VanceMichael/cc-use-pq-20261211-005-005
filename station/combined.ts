import { createHash } from 'node:crypto';
import { encodeWireFrame, scanFrames, type FrameOutcome } from '../wire/framing.js';
import {
  lotKey,
  type CombinedOpenRecord,
  type CombinedSealRecord,
  type Plan,
  type StationSide,
} from '../wire/record.js';
import {
  combinedSealDigest,
  gradeCounts,
  mergeStationRows,
  type GradeCounts,
  type MergedFruit,
} from '../grading/policy.js';
import { parseStationProofTape, type ParsedStationProof } from './proof.js';
import { TapeVerificationError } from './verify.js';

export class CombinedBandError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}：${message}`);
  }
}

export type CombinedProofReport = {
  side: StationSide;
  workstation: string;
  station: string;
  lot: string;
  count: number;
  ordered: boolean;
  sealDigest: string;
  sourceTapeDigest: string;
  fruits: string[];
};

export type CombinedReport = {
  kind: 'combined';
  version: 4;
  tapeDigest: string;
  combinedDigest: string;
  frameCount: number;
  lot: { station: string; lot: string; plan: Plan; expected: number; key: string };
  proofs: [CombinedProofReport, CombinedProofReport];
  mergedFruitCount: number;
  merged: MergedFruit[];
  grades: GradeCounts;
  status: 'verified';
};

export type CombinedBuild = {
  tape: Buffer;
  digest: string;
  tapeDigest: string;
  open: CombinedOpenRecord;
  seal: CombinedSealRecord;
  merged: MergedFruit[];
  scale: ParsedStationProof;
  sugar: ParsedStationProof;
};

function asValid(outcomes: FrameOutcome[]): Extract<FrameOutcome, { status: 'valid' }>[] {
  for (const frame of outcomes) {
    if (frame.status === 'invalid') {
      throw new TapeVerificationError(frame.code, frame.start);
    }
  }
  return outcomes.filter((frame): frame is Extract<FrameOutcome, { status: 'valid' }> =>
    frame.status === 'valid');
}

/** 核验两份证明可连接到同一包装批、同一果号集合，并返回合成结果。 */
export function joinProofs(scale: ParsedStationProof, sugar: ParsedStationProof): {
  plan: Plan;
  expected: number;
  merged: MergedFruit[];
  digest: string;
} {
  const identity = scale.open;
  if (sugar.open.station !== identity.station || sugar.open.lot !== identity.lot) {
    throw new CombinedBandError('batch-mismatch',
      `秤台证明归属 ${lotKey(identity)}，糖度台证明归属 ${lotKey(sugar.open)}`);
  }
  if (scale.open.side !== 'scale' || sugar.open.side !== 'sugar') {
    throw new CombinedBandError('side-order', '组合带必须先放秤台（scale）证明再放糖度台（sugar）证明');
  }
  if (scale.open.plan !== sugar.open.plan || scale.open.expected !== sugar.open.expected) {
    throw new CombinedBandError('plan-mismatch', '两方证明的计划或果数不一致');
  }
  const scaleFruits = scale.rows.map(row => row.fruit);
  const sugarFruits = sugar.rows.map(row => row.fruit);
  const scaleSet = new Set(scaleFruits);
  const sugarSet = new Set(sugarFruits);
  if (scaleSet.size !== scaleFruits.length || sugarSet.size !== sugarFruits.length) {
    throw new CombinedBandError('duplicate-fruit', '工位证明内存在重复果号');
  }
  const onlyScale = scaleFruits.filter(fruit => !sugarSet.has(fruit));
  const onlySugar = sugarFruits.filter(fruit => !scaleSet.has(fruit));
  if (onlyScale.length || onlySugar.length) {
    throw new CombinedBandError('fruit-set-mismatch',
      `果号集合不一致：秤台独有 ${onlyScale.slice(0, 5).join(',')}，糖度台独有 ${onlySugar.slice(0, 5).join(',')}`);
  }
  const scaleRows = scale.rows.filter(
    (row): row is Extract<typeof scale.rows[number], { side: 'scale' }> => row.side === 'scale',
  );
  const sugarRows = sugar.rows.filter(
    (row): row is Extract<typeof sugar.rows[number], { side: 'sugar' }> => row.side === 'sugar',
  );
  const merged = mergeStationRows(scaleRows, sugarRows);
  const digest = combinedSealDigest(identity, scale.open.plan, scale.open.expected, {
    scale: { workstation: scale.open.workstation, digest: scale.seal.digest },
    sugar: { workstation: sugar.open.workstation, digest: sugar.seal.digest },
  }, merged);
  return { plan: scale.open.plan, expected: scale.open.expected, merged, digest };
}

/** 由两份工位证明原始字节制作组合带（版本 4 帧 + 内嵌两份源证明）。 */
export function buildCombinedTape(scaleBytes: Buffer, sugarBytes: Buffer): CombinedBuild {
  const scale = parseStationProofTape(scaleBytes);
  const sugar = parseStationProofTape(sugarBytes);
  const joined = joinProofs(scale, sugar);
  const open: CombinedOpenRecord = {
    station: scale.open.station,
    lot: scale.open.lot,
    kind: 'combined-open',
    seq: 0,
    plan: joined.plan,
    expected: joined.expected,
    scaleDigest: scale.seal.digest,
    sugarDigest: sugar.seal.digest,
  };
  const seal: CombinedSealRecord = {
    station: open.station,
    lot: open.lot,
    kind: 'combined-seal',
    seq: 1,
    count: joined.merged.length,
    digest: joined.digest,
  };
  const tape = Buffer.concat([
    encodeWireFrame(open, 4),
    scaleBytes,
    sugarBytes,
    encodeWireFrame(seal, 4),
  ]);
  return {
    tape,
    digest: joined.digest,
    tapeDigest: createHash('sha256').update(tape).digest('hex'),
    open, seal, merged: joined.merged, scale, sugar,
  };
}

function proofReport(section: Buffer, proof: ParsedStationProof): CombinedProofReport {
  return {
    side: proof.open.side,
    workstation: proof.open.workstation,
    station: proof.open.station,
    lot: proof.open.lot,
    count: proof.rows.length,
    ordered: proof.ordered,
    sealDigest: proof.seal.digest,
    sourceTapeDigest: createHash('sha256').update(section).digest('hex'),
    fruits: proof.rows.map(row => row.fruit),
  };
}

/**
 * 断网独立核验组合带：
 * 外层帧 CRC → 切出并复核两份源工位证明（各自封签覆盖范围）→
 * 同一包装批与果号连接 → 重算组合封签 → 最终分级。
 */
export function verifyCombinedTape(tape: Buffer): CombinedReport {
  const outcomes = scanFrames(tape, 8192, { dual: true });
  const valid = asValid(outcomes);
  if (valid.length < 4) {
    throw new TapeVerificationError('short-combined', 0);
  }
  const first = valid[0]!;
  if (first.record.kind !== 'combined-open') {
    throw new TapeVerificationError('missing-combined-open', first.start);
  }
  const combinedOpen = first.record;
  if (combinedOpen.kind !== 'combined-open') {
    throw new TapeVerificationError('missing-combined-open', first.start);
  }
  const sealIndexes: number[] = [];
  valid.forEach((frame, index) => {
    if (frame.record.kind === 'station-seal') {
      sealIndexes.push(index);
    }
  });
  if (sealIndexes.length !== 2) {
    throw new TapeVerificationError('source-proof-count', valid.at(-1)?.start ?? 0);
  }
  const scaleEndIndex = sealIndexes[0]!;
  const sugarEndIndex = sealIndexes[1]!;
  if (scaleEndIndex <= 1 || sugarEndIndex <= scaleEndIndex + 1) {
    throw new TapeVerificationError('combined-structure', first.start);
  }
  const scaleFrames = valid.slice(1, scaleEndIndex + 1);
  const sugarFrames = valid.slice(scaleEndIndex + 1, sugarEndIndex + 1);
  const tailFrames = valid.slice(sugarEndIndex + 1);
  if (tailFrames.length !== 1 || tailFrames[0]!.record.kind !== 'combined-seal') {
    throw new TapeVerificationError('missing-combined-seal', valid.at(-1)?.end ?? tape.length);
  }
  const combinedSealFrame = tailFrames[0]!;
  const combinedSeal = combinedSealFrame.record;
  if (combinedSeal.kind !== 'combined-seal') {
    throw new TapeVerificationError('missing-combined-seal', combinedSealFrame.start);
  }

  const scaleSection = tape.subarray(scaleFrames[0]!.start, scaleFrames.at(-1)!.end);
  const sugarSection = tape.subarray(sugarFrames[0]!.start, sugarFrames.at(-1)!.end);
  // 成带后的两份源证明复核：重新解码并按各自封签核验覆盖范围。
  const scaleProof = parseStationProofTape(scaleSection);
  const sugarProof = parseStationProofTape(sugarSection);

  if (scaleProof.open.side !== 'scale' || sugarProof.open.side !== 'sugar') {
    throw new TapeVerificationError('side-order', scaleFrames[0]!.start);
  }
  if (scaleProof.open.station !== combinedOpen.station ||
      scaleProof.open.lot !== combinedOpen.lot ||
      sugarProof.open.station !== combinedOpen.station ||
      sugarProof.open.lot !== combinedOpen.lot) {
    throw new TapeVerificationError('batch-attribution', first.start);
  }
  if (combinedOpen.plan !== scaleProof.open.plan ||
      combinedOpen.expected !== scaleProof.open.expected ||
      combinedOpen.expected !== sugarProof.open.expected) {
    throw new TapeVerificationError('combined-header-coverage', first.start);
  }
  if (combinedOpen.scaleDigest !== scaleProof.seal.digest ||
      combinedOpen.sugarDigest !== sugarProof.seal.digest) {
    throw new TapeVerificationError('source-seal-reference', first.start);
  }

  const joined = joinProofs(scaleProof, sugarProof);
  if (combinedSeal.count !== joined.merged.length || combinedSeal.digest !== joined.digest) {
    throw new TapeVerificationError('combined-seal-check', combinedSealFrame.start);
  }

  const samples = joined.merged.map((row, index) => ({
    station: combinedOpen.station,
    lot: combinedOpen.lot,
    kind: 'sample' as const,
    seq: index + 1,
    massMg: row.massMg,
    sugarMilli: row.sugarMilli,
    color: row.color,
  }));
  const grades = gradeCounts(combinedOpen.plan, samples);

  return {
    kind: 'combined',
    version: 4,
    tapeDigest: createHash('sha256').update(tape).digest('hex'),
    combinedDigest: combinedSeal.digest,
    frameCount: outcomes.length,
    lot: {
      station: combinedOpen.station,
      lot: combinedOpen.lot,
      plan: combinedOpen.plan,
      expected: combinedOpen.expected,
      key: lotKey(combinedOpen),
    },
    proofs: [
      proofReport(scaleSection, scaleProof),
      proofReport(sugarSection, sugarProof),
    ],
    mergedFruitCount: joined.merged.length,
    merged: joined.merged,
    grades,
    status: 'verified',
  };
}
