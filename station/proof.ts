import { createHash } from 'node:crypto';
import { scanFrames, type FrameOutcome } from '../wire/framing.js';
import { lotKey, type StationSampleRecord, type StationOpenRecord, type StationSealRecord } from '../wire/record.js';
import { stationSealDigest } from '../grading/policy.js';
import { TapeVerificationError } from './verify.js';

export type ParsedStationProof = {
  open: StationOpenRecord;
  rows: StationSampleRecord[];
  seal: StationSealRecord;
  outcomes: FrameOutcome[];
  tapeDigest: string;
  ordered: boolean;
  sealValid: boolean;
  recomputedDigest: string;
  segment: Buffer;
};

/**
 * 解析并核验一份工位证明带（版本 3）。
 * 帧本身的 CRC/协议错误给出第一处字节坐标；封签按行号顺序复核，
 * 因此来件字节次序被打乱时仍可依据 seq 复原覆盖范围。
 */
export function parseStationProofTape(tape: Buffer): ParsedStationProof {
  const outcomes = scanFrames(tape, 8192, { dual: true });
  for (const frame of outcomes) {
    if (frame.status === 'invalid') {
      throw new TapeVerificationError(frame.code, frame.start);
    }
  }
  const valid = outcomes.filter((frame): frame is Extract<FrameOutcome, { status: 'valid' }> =>
    frame.status === 'valid');
  const openFrame = valid.find(frame => frame.record.kind === 'station-open');
  const sealFrame = valid.findLast(frame => frame.record.kind === 'station-seal');
  if (!openFrame || openFrame.record.kind !== 'station-open') {
    throw new TapeVerificationError('missing-station-open', 0);
  }
  if (!sealFrame || sealFrame.record.kind !== 'station-seal') {
    throw new TapeVerificationError('missing-station-seal', tape.length);
  }
  const open = openFrame.record;
  const seal = sealFrame.record;
  if (seal.side !== open.side || seal.workstation !== open.workstation ||
      seal.station !== open.station || seal.lot !== open.lot) {
    throw new TapeVerificationError('proof-attribution', sealFrame.start);
  }
  const rows = valid
    .map(frame => frame.record)
    .filter((record): record is StationSampleRecord =>
      record.kind === 'station-sample' && record.side === open.side)
    .sort((a, b) => a.seq - b.seq);
  const foreign = valid.map(frame => frame.record).filter(record =>
    record.kind !== 'station-open' && record.kind !== 'station-sample' &&
    record.kind !== 'station-seal');
  if (foreign.length > 0) {
    const frame = valid.find(f => {
      const r = f.record;
      return r.kind === 'combined-open' || r.kind === 'combined-seal';
    });
    throw new TapeVerificationError('not-a-station-proof', frame?.start ?? openFrame.start);
  }
  const seqAppearance = valid.map(frame => frame.record.seq);
  const expectedSequence = [0, ...rows.map(row => row.seq), seal.seq];
  const ordered = seqAppearance.length === expectedSequence.length &&
    seqAppearance.every((seq, index) => seq === expectedSequence[index]);
  const seqComplete = rows.length === open.expected && rows.length === seal.count &&
    rows.every((row, index) => row.seq === index + 1);
  const uniqueFruits = new Set(rows.map(row => row.fruit)).size === rows.length;
  const recomputedDigest = stationSealDigest(open, rows);
  const sealValid = recomputedDigest === seal.digest && seqComplete && uniqueFruits;
  if (recomputedDigest !== seal.digest) {
    throw new TapeVerificationError('seal-check', sealFrame.start);
  }
  if (!seqComplete) {
    throw new TapeVerificationError('coverage-incomplete', sealFrame.start);
  }
  if (!uniqueFruits) {
    throw new TapeVerificationError('duplicate-fruit', sealFrame.start);
  }
  return {
    open, rows, seal, outcomes,
    tapeDigest: createHash('sha256').update(tape).digest('hex'),
    ordered, sealValid, recomputedDigest, segment: tape,
  };
}

/** 站点工具 `verify-station` 的 JSON 报告。 */
export function verifyStationProof(tape: Buffer) {
  const proof = parseStationProofTape(tape);
  return {
    kind: 'station-proof' as const,
    version: 3 as const,
    side: proof.open.side,
    workstation: proof.open.workstation,
    lot: { station: proof.open.station, lot: proof.open.lot, key: lotKey(proof.open) },
    plan: proof.open.plan,
    count: proof.rows.length,
    ordered: proof.ordered,
    tapeDigest: proof.tapeDigest,
    sealDigest: proof.seal.digest,
    coverage: {
      firstRow: 1,
      lastRow: proof.rows.length,
      fruitCount: new Set(proof.rows.map(row => row.fruit)).size,
      fruits: proof.rows.map(row => row.fruit),
    },
  };
}
