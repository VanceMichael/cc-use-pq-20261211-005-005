import {
  DepotError,
  MAX_DEPOT_BYTES,
  MAX_RECEIPTS,
  MAX_UPLOAD_BYTES,
  ReceiptDepot,
  receiptId,
  type StoredReceipt,
} from '../depot/receipts.js';
import { Lots, type IntakeDecision, type LotView, type SlotView } from '../grading/lots.js';
import { DualLedger, type DualAssessment, type FruitView, type StationProof, type ProofSummary } from '../grading/dual.js';
import { TapeDecoder, type FrameOutcome, type Span } from '../wire/framing.js';
import {
  assertIdentity,
  isDigest,
  lotKey,
  type LotIdentity,
  type StationSide,
  type Version,
  type WireVersion,
} from '../wire/record.js';
import { buildExport, type VerifiedExport } from './outbound.js';
import { buildCombinedTape, CombinedBandError } from '../station/combined.js';
import { parseStationProofTape } from '../station/proof.js';
import { TapeVerificationError } from '../station/verify.js';

export const MAX_OUTCOMES = 4096;
export const MAX_EVIDENCE_SPAN = 4096;
const PARSE_CHUNK = 8192;

export class IntakeError extends Error {
  constructor(readonly code: string, readonly status: number, readonly details?: unknown) {
    super(code);
  }
}

export type FrameReceipt = Span & (
  | { status: 'invalid'; code: string }
  | {
      status: IntakeDecision;
      version: WireVersion;
      station: string;
      lot: string;
      seq: number;
      side?: StationSide;
      fruit?: string;
    }
);

export type Receipt = {
  id: string;
  ordinal: number;
  bytes: number;
  counts: Record<FrameReceipt['status'], number>;
  frames: FrameReceipt[];
  lots: string[];
};

export type UploadResult = { receipt: Receipt; replay: boolean };
export type LotOverview = LotView & { dual?: DualAssessment };
export type LotPage = { items: LotOverview[]; next: string | null };

export type CombinedExport = {
  tape: Buffer;
  digest: string;
  tapeDigest: string;
  assessment: DualAssessment;
  scale: { proofId: string; sealDigest: string; receipt: string };
  sugar: { proofId: string; sealDigest: string; receipt: string };
};

function decode(tape: Buffer): FrameOutcome[] {
  const scanner = new TapeDecoder({ dual: true });
  const outcomes: FrameOutcome[] = [];
  function add(outcome: FrameOutcome): void {
    if (outcomes.length === MAX_OUTCOMES) {
      throw new IntakeError('frame-budget', 413, { maximum: MAX_OUTCOMES });
    }
    outcomes.push(outcome);
  }
  for (let offset = 0; offset < tape.length; offset += PARSE_CHUNK) {
    for (const frame of scanner.write(tape.subarray(offset, offset + PARSE_CHUNK))) {
      add(frame);
    }
  }
  const final = scanner.finish();
  if (final) {
    add(final);
  }
  return outcomes;
}

function uploadLength(tape: Buffer): void {
  if (tape.length === 0) {
    throw new IntakeError('empty-upload', 400);
  }
  if (tape.length > MAX_UPLOAD_BYTES) {
    throw new IntakeError('byte-budget', 413, { maximum: MAX_UPLOAD_BYTES });
  }
}

function duplicateResult(receipt: Receipt): UploadResult {
  return { replay: true, receipt: structuredClone(receipt) };
}

function dualToLotView(identity: LotIdentity, dual: DualAssessment): LotView {
  const status = {
    ready: 'verified',
    incomplete: 'incomplete',
    review: 'conflict',
    inconsistent: 'inconsistent',
  } as const;
  return {
    ...identity,
    status: status[dual.status],
    expected: dual.expected,
    observedSamples: dual.completeFruits,
    missing: [],
    conflicts: [],
    unexpected: [],
    reason: null,
    digest: dual.digest,
    grades: dual.grades,
  };
}

export class Intake {
  readonly #lots = new Lots();
  readonly #dual = new DualLedger();
  readonly #receipts = new Map<string, Receipt>();
  #ordinal = 0;
  #storedBytes = 0;
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(readonly depot: ReceiptDepot) {}

  static async open(directory: string): Promise<Intake> {
    const intake = new Intake(await ReceiptDepot.open(directory));
    await intake.#refresh();
    return intake;
  }

  #serial<T>(operation: () => Promise<T> | T): Promise<T> {
    const work = this.#queue.then(operation);
    this.#queue = work.catch(() => undefined);
    return work;
  }

  async #refresh(): Promise<void> {
    const count = await this.depot.count();
    if (count < this.#ordinal) {
      throw new DepotError('corrupt-depot', '已确认的收件从仓中消失');
    }
    if (count === this.#ordinal) {
      return;
    }
    await this.depot.confirmVisible();
    for (let ordinal = this.#ordinal + 1; ordinal <= count; ordinal++) {
      const stored = await this.depot.read(ordinal);
      if (this.#receipts.has(stored.id) || this.#storedBytes + stored.tape.length > MAX_DEPOT_BYTES) {
        throw new DepotError('corrupt-depot', '收件重复或超出仓容量');
      }
      let outcomes: FrameOutcome[];
      try {
        outcomes = decode(stored.tape);
      } catch (error) {
        if (error instanceof IntakeError) {
          throw new DepotError('corrupt-depot', '仓中收件超出帧数预算');
        }
        throw error;
      }
      this.#apply(stored, outcomes);
    }
  }

  #apply(stored: StoredReceipt, outcomes: FrameOutcome[]): Receipt {
    const counts = { recorded: 0, duplicate: 0, conflict: 0, invalid: 0 };
    const affected = new Set<string>();
    const frames = outcomes.map((frame): FrameReceipt => {
      const { start, end } = frame;
      if (frame.status === 'invalid') {
        counts.invalid++;
        return { status: 'invalid', code: frame.code, start, end };
      }
      const { station, lot, seq } = frame.record;
      affected.add(lotKey(frame.record));
      const evidence = { start, end, receipt: stored.id, version: frame.version };
      let status: IntakeDecision;
      if (frame.version === 3 &&
          (frame.record.kind === 'station-open' || frame.record.kind === 'station-sample' ||
            frame.record.kind === 'station-seal')) {
        status = this.#dual.addFrame(frame.record, evidence) as IntakeDecision;
      } else if (frame.version <= 2) {
        status = this.#lots.add(frame.record, evidence);
      } else {
        // 版本 4 组合带帧若被直接投递到收件口，只登记为有效帧，
        // 组合带的权威核验走站点工具或 /combined 出带。
        status = 'recorded';
      }
      counts[status]++;
      const receiptFrame: FrameReceipt = {
        status, start, end, version: frame.version, station, lot, seq,
      };
      if (frame.record.kind === 'station-sample') {
        receiptFrame.side = frame.record.side;
        receiptFrame.fruit = frame.record.fruit;
      } else if (frame.record.kind === 'station-open' || frame.record.kind === 'station-seal') {
        receiptFrame.side = frame.record.side;
      }
      return receiptFrame;
    });
    this.#dual.ingestReceipt(stored, outcomes);
    const receipt = { id: stored.id, ordinal: stored.ordinal, bytes: stored.tape.length,
      counts, frames, lots: [...affected].sort() };
    this.#receipts.set(receipt.id, receipt);
    this.#storedBytes += receipt.bytes;
    this.#ordinal = receipt.ordinal;
    return receipt;
  }

  async submit(bytes: Buffer): Promise<UploadResult> {
    uploadLength(bytes);
    const tape = Buffer.from(bytes);
    const id = receiptId(tape);
    return this.#serial(async () => {
      await this.#refresh();
      const prior = this.#receipts.get(id);
      if (prior) {
        return duplicateResult(prior);
      }
      const outcomes = decode(tape);
      for (let attempt = 0; attempt <= MAX_RECEIPTS; attempt++) {
        if (this.#ordinal >= MAX_RECEIPTS || this.#storedBytes + tape.length > MAX_DEPOT_BYTES) {
          throw new IntakeError('depot-capacity', 507);
        }
        const stored = await this.depot.append(this.#ordinal + 1, tape);
        if (stored) {
          const receipt = this.#apply(stored, outcomes);
          return { replay: false, receipt: structuredClone(receipt) };
        }
        await this.#refresh();
        const competing = this.#receipts.get(id);
        if (competing) {
          return duplicateResult(competing);
        }
      }
      throw new IntakeError('depot-busy', 503);
    });
  }

  async #withCurrent<T>(operation: () => Promise<T> | T): Promise<T> {
    return this.#serial(async () => {
      await this.#refresh();
      return operation();
    });
  }

  #lookupReceipt(id: string): Receipt {
    const receipt = isDigest(id) ? this.#receipts.get(id) : undefined;
    if (!receipt) {
      throw new IntakeError('receipt-not-found', 404);
    }
    return receipt;
  }

  async receipt(id: string): Promise<Receipt> {
    return this.#withCurrent(() => structuredClone(this.#lookupReceipt(id)));
  }

  async evidence(id: string, start: number, end: number): Promise<Buffer> {
    return this.#withCurrent(async () => {
      const receipt = this.#lookupReceipt(id);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
          end <= start || end > receipt.bytes || end - start > MAX_EVIDENCE_SPAN) {
        throw new IntakeError('evidence-range', 416, { bytes: receipt.bytes, maximum: MAX_EVIDENCE_SPAN });
      }
      const stored = await this.depot.read(receipt.ordinal);
      if (stored.id !== receipt.id) {
        throw new DepotError('corrupt-depot', '原始收件与已登记摘要不一致');
      }
      return stored.tape.subarray(start, end);
    });
  }

  #overview(identity: LotIdentity): LotOverview {
    const legacy = this.#lots.review(identity);
    const dual = this.#dual.review(identity, legacy);
    if (!legacy && !dual) {
      throw new IntakeError('lot-not-found', 404);
    }
    if (legacy) {
      return { ...legacy.view, ...(dual ? { dual } : {}) };
    }
    return { ...dualToLotView(identity, dual!), dual: dual! };
  }

  async lot(identity: LotIdentity): Promise<LotOverview> {
    assertIdentity(identity);
    return this.#withCurrent(() => this.#overview(identity));
  }

  async dual(identity: LotIdentity): Promise<DualAssessment> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const dual = this.#dual.review(identity, this.#lots.review(identity));
      if (!dual) {
        throw new IntakeError('lot-not-found', 404);
      }
      return dual;
    });
  }

  async proofs(identity: LotIdentity): Promise<ProofSummary[]> {
    assertIdentity(identity);
    return this.#withCurrent(() => this.#dual.proofSummaries(identity));
  }

  async proof(identity: LotIdentity, proofId: string): Promise<StationProof> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const proof = this.#dual.proof(identity, proofId);
      if (!proof) {
        throw new IntakeError('proof-not-found', 404);
      }
      return structuredClone(proof);
    });
  }

  /** 从工作库保留的原始收件字节按封签覆盖坐标重新核验一份证明。 */
  async verifyProof(identity: LotIdentity, proofId: string): Promise<unknown> {
    assertIdentity(identity);
    return this.#withCurrent(async () => {
      const proof = this.#dual.proof(identity, proofId);
      if (!proof) {
        throw new IntakeError('proof-not-found', 404);
      }
      const receipt = this.#receipts.get(proof.receipt);
      if (!receipt) {
        throw new DepotError('corrupt-depot', '证明对应的收件登记缺失');
      }
      const stored = await this.depot.read(receipt.ordinal);
      if (stored.id !== proof.receipt) {
        throw new DepotError('corrupt-depot', '原始收件与已登记摘要不一致');
      }
      const segment = stored.tape.subarray(proof.segmentStart, proof.segmentEnd);
      try {
        const parsed = parseStationProofTape(segment);
        return {
          proofId,
          side: proof.side,
          sealValid: true,
          code: null,
          sealDigest: parsed.seal.digest,
          recomputedDigest: parsed.recomputedDigest,
          sourceTapeDigest: parsed.tapeDigest,
          coverage: { count: parsed.rows.length, fruits: parsed.rows.map(row => row.fruit) },
        };
      } catch (error) {
        if (error instanceof TapeVerificationError) {
          return { proofId, side: proof.side, sealValid: false, code: error.code,
            position: error.position, sealDigest: proof.sealDigest };
        }
        throw error;
      }
    });
  }

  async fruits(identity: LotIdentity, offset = 0, limit = 20): Promise<{
    items: FruitView[]; total: number; nextOffset: number | null;
  }> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      if (!this.#dual.review(identity)) {
        throw new IntakeError('lot-not-found', 404);
      }
      return this.#dual.fruits(identity, offset, limit);
    });
  }

  async slot(identity: LotIdentity, seq: number, offset = 0, limit = 20): Promise<SlotView> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const slot = this.#lots.slot(identity, seq, offset, limit);
      if (!slot) {
        throw new IntakeError('slot-not-found', 404);
      }
      return slot;
    });
  }

  async list(station: string | undefined, after: string | undefined, limit: number): Promise<LotPage> {
    return this.#withCurrent(() => {
      const legacyKeys = this.#lots.keys(station, after, 100_000).map(lotKey);
      const dualKeys = this.#dual.keys(station, after).map(lotKey);
      const keys = [...new Set([...legacyKeys, ...dualKeys])].sort();
      const pageKeys = keys.slice(0, limit);
      const items = pageKeys.map(key => {
        const slash = key.indexOf('/');
        return this.#overview({ station: key.slice(0, slash), lot: key.slice(slash + 1) });
      });
      const tail = items.at(-1);
      return { items, next: keys.length > limit && tail ? lotKey(tail) : null };
    });
  }

  async outbound(identity: LotIdentity, version: Version): Promise<VerifiedExport> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const review = this.#lots.review(identity);
      const dual = this.#dual.review(identity, review);
      if (review?.verified) {
        const result = buildExport(review.verified, version);
        if (!result.ok) {
          throw new IntakeError('precision-loss', 422, { sequences: result.sequences });
        }
        return result.export;
      }
      if (dual && dual.status !== 'ready') {
        throw new IntakeError('dual-not-ready', 409, dual);
      }
      if (dual?.status === 'ready') {
        throw new IntakeError('legacy-band-unavailable', 409, {
          reason: 'dual-station-combined-required',
          message: '该包装批只能由秤台与糖度台两份经果号连接的证明证成，旧版单站完整带无法合成；请取组合带。',
          combined: `/lots/${lotKey(identity)}/combined`,
          adopted: dual.adopted,
        });
      }
      if (review) {
        throw new IntakeError('lot-not-verified', 409, review.view);
      }
      throw new IntakeError('lot-not-found', 404);
    });
  }

  /** 线上出带：由当前一致的双工位证据组装组合带（内嵌两份原始源证明）。 */
  async combined(identity: LotIdentity): Promise<CombinedExport> {
    assertIdentity(identity);
    return this.#withCurrent(async () => {
      const legacy = this.#lots.review(identity);
      const assessment = this.#dual.review(identity, legacy);
      if (!assessment) {
        throw new IntakeError('lot-not-found', 404);
      }
      if (assessment.status !== 'ready' || !assessment.adopted.scale || !assessment.adopted.sugar) {
        throw new IntakeError('dual-not-ready', 409, assessment);
      }
      const scaleProof = this.#dual.proof(identity, assessment.adopted.scale)!;
      const sugarProof = this.#dual.proof(identity, assessment.adopted.sugar)!;
      const scaleReceipt = this.#receipts.get(scaleProof.receipt);
      const sugarReceipt = this.#receipts.get(sugarProof.receipt);
      if (!scaleReceipt || !sugarReceipt) {
        throw new DepotError('corrupt-depot', '组合带引用的源证明收件登记缺失');
      }
      const [scaleStored, sugarStored] = await Promise.all([
        this.depot.read(scaleReceipt.ordinal),
        this.depot.read(sugarReceipt.ordinal),
      ]);
      const scaleSegment = scaleStored.tape.subarray(scaleProof.segmentStart, scaleProof.segmentEnd);
      const sugarSegment = sugarStored.tape.subarray(sugarProof.segmentStart, sugarProof.segmentEnd);
      let built;
      try {
        built = buildCombinedTape(scaleSegment, sugarSegment);
      } catch (error) {
        if (error instanceof CombinedBandError) {
          throw new IntakeError(error.code, 409, assessment);
        }
        throw error;
      }
      return {
        tape: built.tape,
        digest: built.digest,
        tapeDigest: built.tapeDigest,
        assessment,
        scale: { proofId: scaleProof.proofId, sealDigest: scaleProof.sealDigest, receipt: scaleProof.receipt },
        sugar: { proofId: sugarProof.proofId, sealDigest: sugarProof.sealDigest, receipt: sugarProof.receipt },
      };
    });
  }
}
