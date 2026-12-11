import { createHash } from 'node:crypto';
import type { FrameOutcome, Span } from '../wire/framing.js';
import {
  isSide,
  lotKey,
  recordKey,
  STATION_SIDES,
  type OpenRecord,
  type SampleRecord,
  type LotIdentity,
  type Plan,
  type StationSampleRecord,
  type StationOpenRecord,
  type StationSealRecord,
  type StationSide,
  type WireVersion,
} from '../wire/record.js';
import {
  combinedSealDigest,
  gradeCounts,
  mergeStationRows,
  stationSealDigest,
  type GradeCounts,
  type MergedFruit,
} from './policy.js';
import type { LotView } from './lots.js';

export type IntakeDecision = 'recorded' | 'duplicate' | 'conflict';

export type DualEvidence = Span & { receipt: string; version: WireVersion };

/** 旧版单站批次评审结果的结构子集，用于双工位与旧设备完整读数比对。 */
export type LegacyReviewLike = {
  view: LotView;
  verified: null | { open: OpenRecord; samples: SampleRecord[]; seal: unknown };
};

export type ProofCoordinate = { kind: number; seq: number; start: number; end: number };

/** 一份工位封签证明：来自某笔收件中从工位开批到工位封签的连续帧段。 */
export type StationProof = {
  proofId: string;
  receipt: string;
  ordinal: number;
  side: StationSide;
  workstation: string;
  plan: Plan;
  expected: number;
  count: number;
  sealDigest: string;
  segmentStart: number;
  segmentEnd: number;
  tapeDigest: string;
  sealValid: boolean;
  sealReason: string | null;
  ordered: boolean;
  /** 按该工位行号排序后的果号序列，即封签覆盖的果号范围。 */
  fruits: string[];
  coordinates: ProofCoordinate[];
  open: StationOpenRecord;
  rows: StationSampleRecord[];
  seal: StationSealRecord;
};

export type ProofSummary = Omit<StationProof, 'open' | 'rows' | 'seal' | 'coordinates'> & {
  rowCount: number;
};

export type FruitEvidenceEntry = {
  receipt: string;
  start: number;
  end: number;
  version: WireVersion;
  seq: number;
};

export type FruitConflict = {
  fruit: string;
  side: StationSide;
  variants: number;
  values: Record<string, unknown>[];
  evidence: FruitEvidenceEntry[];
};

export type FruitView = {
  fruit: string;
  state: 'complete' | 'scale-only' | 'sugar-only' | 'conflict';
  scale: { massMg: number; seq: number; evidence: FruitEvidenceEntry[] } | null;
  sugar: { sugarMilli: number; color: number; seq: number; evidence: FruitEvidenceEntry[] } | null;
};

export type SideSummary = {
  side: StationSide;
  workstation: string | null;
  expected: number | null;
  sampleFrames: number;
  distinctFruits: number;
  proofs: ProofSummary[];
  verifiedProofs: number;
  conflicts: FruitConflict[];
};

export type MeasurementTriple = { massMg: number; sugarMilli: number; color: number };

export type LegacyMismatch =
  | ({ kind: 'value' } & {
      seq: number;
      fruit: string;
      legacy: MeasurementTriple;
      dual: MeasurementTriple;
      precisionOnly: boolean;
    })
  | { kind: 'count'; legacyCount: number; dualCount: number };

export type DualStatus = 'ready' | 'incomplete' | 'review' | 'inconsistent';
export type DualReason =
  | null
  | 'value-conflict'
  | 'legacy-mismatch'
  | 'seal-invalid'
  | 'coverage-mismatch'
  | 'missing-side'
  | 'unpaired-fruit';

export type DualAssessment = LotIdentity & {
  status: DualStatus;
  reason: DualReason;
  expected: number | null;
  plan: Plan | null;
  canonicalFruits: string[];
  joined: number;
  completeFruits: number;
  missing: { scale: string[]; sugar: string[] };
  sides: Record<StationSide, SideSummary>;
  conflicts: FruitConflict[];
  legacyMismatches: LegacyMismatch[];
  legacy: { status: LotView['status']; digest: string | null; grades: GradeCounts | null; count: number | null } | null;
  adopted: { scale: string | null; sugar: string | null };
  digest: string | null;
  grades: GradeCounts | null;
  merged: MergedFruit[];
};

type FruitIndex = {
  values: Map<string, StationSampleRecord>;
  evidence: FruitEvidenceEntry[];
  latest: StationSampleRecord;
};

class DualLot {
  readonly fruits = new Map<StationSide, Map<string, FruitIndex>>();
  readonly proofs: StationProof[] = [];
  readonly proofIds = new Set<string>();

  constructor(readonly identity: LotIdentity) {
    for (const side of STATION_SIDES) {
      this.fruits.set(side, new Map());
    }
  }

  addSample(record: StationSampleRecord, evidence: DualEvidence): IntakeDecision {
    const index = this.fruits.get(record.side)!;
    let entry = index.get(record.fruit);
    if (!entry) {
      entry = { values: new Map(), evidence: [], latest: record };
      index.set(record.fruit, entry);
    }
    const key = recordKey(record);
    const existing = entry.values.get(key);
    const decision: IntakeDecision = existing ? 'duplicate' : entry.values.size > 0 ? 'conflict' : 'recorded';
    if (!existing) {
      entry.values.set(key, record);
    }
    entry.latest = existing ?? record;
    entry.evidence.push({ receipt: evidence.receipt, start: evidence.start, end: evidence.end,
      version: evidence.version, seq: record.seq });
    return decision;
  }

  addProof(proof: StationProof): void {
    if (this.proofIds.has(proof.proofId)) {
      return;
    }
    this.proofIds.add(proof.proofId);
    this.proofs.push(proof);
  }

  fruitPage(offset: number, limit: number): { items: FruitView[]; total: number; nextOffset: number | null } {
    const canonical = this.canonicalFruitOrder();
    const all = new Set<string>();
    for (const map of this.fruits.values()) {
      for (const fruit of map.keys()) {
        all.add(fruit);
      }
    }
    const order = [...canonical];
    for (const fruit of [...all].sort()) {
      if (!order.includes(fruit)) {
        order.push(fruit);
      }
    }
    const total = order.length;
    const slice = order.slice(offset, offset + limit);
    const items = slice.map(fruit => this.fruitView(fruit));
    return { items, total, nextOffset: offset + limit < total ? offset + limit : null };
  }

  fruitView(fruit: string): FruitView {
    const scaleIndex = this.fruits.get('scale')!.get(fruit);
    const sugarIndex = this.fruits.get('sugar')!.get(fruit);
    const scaleVariants = scaleIndex ? scaleIndex.values.size : 0;
    const sugarVariants = sugarIndex ? sugarIndex.values.size : 0;
    const conflict = scaleVariants > 1 || sugarVariants > 1;
    const scaleRecord = scaleIndex?.latest;
    const sugarRecord = sugarIndex?.latest;
    const state: FruitView['state'] = conflict
      ? 'conflict'
      : scaleIndex && sugarIndex ? 'complete'
        : scaleIndex ? 'scale-only' : 'sugar-only';
    return {
      fruit,
      state,
      scale: scaleRecord && scaleRecord.kind === 'station-sample' && scaleRecord.side === 'scale'
        ? { massMg: scaleRecord.massMg, seq: scaleRecord.seq, evidence: scaleIndex!.evidence }
        : null,
      sugar: sugarRecord && sugarRecord.kind === 'station-sample' && sugarRecord.side === 'sugar'
        ? { sugarMilli: sugarRecord.sugarMilli, color: sugarRecord.color, seq: sugarRecord.seq,
          evidence: sugarIndex!.evidence }
        : null,
    };
  }

  /** 以最近一份秤台有效封签证明的行序作为果号登记次序。 */
  canonicalFruitOrder(): string[] {
    const scaleProofs = this.proofs
      .filter(proof => proof.side === 'scale' && proof.sealValid)
      .sort((a, b) => a.ordinal - b.ordinal || a.segmentStart - b.segmentStart);
    const latest = scaleProofs.at(-1);
    if (latest && new Set(latest.fruits).size === latest.fruits.length) {
      return [...latest.fruits];
    }
    return [...this.fruits.get('scale')!.keys()].sort();
  }

  review(legacy?: LegacyReviewLike): DualAssessment {
    const sideSummaries = {} as Record<StationSide, SideSummary>;
    const allConflicts: FruitConflict[] = [];
    const openRecords = new Map<StationSide, StationOpenRecord>();
    for (const side of STATION_SIDES) {
      const index = this.fruits.get(side)!;
      const proofs = this.proofs.filter(proof => proof.side === side)
        .sort((a, b) => a.ordinal - b.ordinal || a.segmentStart - b.segmentStart);
      const conflicts: FruitConflict[] = [];
      for (const [fruit, entry] of index) {
        if (entry.values.size > 1) {
          conflicts.push({
            fruit, side, variants: entry.values.size,
            values: [...entry.values.values()].map(record => ({ ...record })),
            evidence: [...entry.evidence],
          });
        }
      }
      allConflicts.push(...conflicts);
      const latestProof = proofs.at(-1);
      const workstation = latestProof?.workstation ??
        [...new Set(proofs.map(proof => proof.workstation))].at(-1) ?? null;
      const expected = latestProof?.expected ??
        [...proofs].map(proof => proof.expected).at(-1) ?? null;
      sideSummaries[side] = {
        side,
        workstation,
        expected,
        sampleFrames: [...index.values()].reduce((sum, entry) => sum + entry.evidence.length, 0),
        distinctFruits: index.size,
        proofs: proofs.map(toSummary),
        verifiedProofs: proofs.filter(proof => proof.sealValid).length,
        conflicts,
      };
      for (const proof of proofs) {
        openRecords.set(side, proof.open);
      }
    }

    const canonical = this.canonicalFruitOrder();
    const plan = openRecords.get('scale')?.plan ?? openRecords.get('sugar')?.plan ?? null;
    const expectedValues = new Set([...openRecords.values()].map(open => open.expected));
    const expected = expectedValues.size === 1 ? [...expectedValues][0]! : sideSummaries.scale.expected;

    const scaleAdopted = [...this.proofs]
      .filter(proof => proof.side === 'scale' && proof.sealValid)
      .sort((a, b) => a.ordinal - b.ordinal || a.segmentStart - b.segmentStart).at(-1) ?? null;
    const sugarAdopted = [...this.proofs]
      .filter(proof => proof.side === 'sugar' && proof.sealValid)
      .sort((a, b) => a.ordinal - b.ordinal || a.segmentStart - b.segmentStart).at(-1) ?? null;

    const scaleFruitSet = new Set(scaleAdopted?.fruits ?? []);
    const sugarFruitSet = new Set(sugarAdopted?.fruits ?? []);
    // 以秤台登记序为基准，分别列出欠对方证据的果号。
    const missing = {
      scale: [...sugarFruitSet].filter(fruit => !scaleFruitSet.has(fruit)).sort(),
      sugar: canonical.filter(fruit => !sugarFruitSet.has(fruit)),
    };
    const joined = canonical.filter(fruit => scaleFruitSet.has(fruit) && sugarFruitSet.has(fruit)).length;
    const completeFruits = joined;

    const sealProblems = this.proofs.filter(proof => !proof.sealValid ||
      new Set(proof.fruits).size !== proof.fruits.length);
    const coverageMismatch = expectedValues.size > 1 ||
      (scaleAdopted !== null && sugarAdopted !== null &&
        (scaleAdopted.count !== sugarAdopted.count || scaleAdopted.expected !== sugarAdopted.expected));

    let merged: MergedFruit[] = [];
    let digest: string | null = null;
    let grades: GradeCounts | null = null;
    let status: DualStatus = 'incomplete';
    let reason: DualReason = 'missing-side';

    const legacyInfo: DualAssessment['legacy'] = legacy ? {
      status: legacy.view.status,
      digest: legacy.view.digest,
      grades: legacy.view.grades,
      count: legacy.verified?.open.expected ?? legacy.view.expected,
    } : null;
    // 只有两方果号集合齐备且一致时，旧设备完整读数与双工位合成值的比对才有意义；
    // 否则先报告哪一方欠证据（missing-side / unpaired-fruit）。
    const dualSetsAligned = scaleAdopted !== null && sugarAdopted !== null &&
      missing.sugar.length === 0 && missing.scale.length === 0 &&
      scaleFruitSet.size === sugarFruitSet.size;
    const legacyMismatches = dualSetsAligned
      ? this.#legacyMismatches(legacy, scaleAdopted, canonical)
      : [];

    if (allConflicts.length > 0) {
      status = 'review';
      reason = 'value-conflict';
    } else if (legacyMismatches.length > 0) {
      status = 'review';
      reason = 'legacy-mismatch';
    } else if (sealProblems.length > 0 || coverageMismatch) {
      status = 'inconsistent';
      reason = sealProblems.length > 0 ? 'seal-invalid' : 'coverage-mismatch';
    } else if (!scaleAdopted || !sugarAdopted) {
      status = 'incomplete';
      reason = 'missing-side';
    } else if (missing.sugar.length > 0 || missing.scale.length > 0 ||
        scaleFruitSet.size !== sugarFruitSet.size) {
      status = 'incomplete';
      reason = 'unpaired-fruit';
    } else {
      const scaleRows = scaleAdopted.rows.filter(
        (row): row is Extract<StationSampleRecord, { side: 'scale' }> => row.side === 'scale',
      );
      const sugarRows = sugarAdopted.rows.filter(
        (row): row is Extract<StationSampleRecord, { side: 'sugar' }> => row.side === 'sugar',
      );
      merged = mergeStationRows(scaleRows, sugarRows);
      digest = combinedSealDigest(this.identity, scaleAdopted.plan, scaleAdopted.count, {
        scale: { workstation: scaleAdopted.workstation, digest: scaleAdopted.sealDigest },
        sugar: { workstation: sugarAdopted.workstation, digest: sugarAdopted.sealDigest },
      }, merged);
      grades = gradeCounts(scaleAdopted.plan, merged.map((row, index) => ({
        ...this.identity, kind: 'sample' as const, seq: index + 1,
        massMg: row.massMg, sugarMilli: row.sugarMilli, color: row.color,
      })));
      status = 'ready';
      reason = null;
    }

    return {
      ...this.identity,
      status,
      reason,
      expected,
      plan,
      canonicalFruits: canonical,
      joined,
      completeFruits,
      missing,
      sides: sideSummaries,
      conflicts: allConflicts,
      legacyMismatches,
      legacy: legacyInfo,
      adopted: { scale: scaleAdopted?.proofId ?? null, sugar: sugarAdopted?.proofId ?? null },
      digest,
      grades,
      merged,
    };
  }

  #legacyMismatches(
    legacy: LegacyReviewLike | undefined,
    scaleAdopted: StationProof | null,
    canonical: string[],
  ): LegacyMismatch[] {
    if (!legacy?.verified || !scaleAdopted) {
      return [];
    }
    const legacySamples = legacy.verified.samples;
    if (legacySamples.length !== canonical.length) {
      return [{ kind: 'count', legacyCount: legacySamples.length, dualCount: canonical.length }];
    }
    const scaleByFruit = new Map(scaleAdopted.rows
      .filter((row): row is Extract<StationSampleRecord, { side: 'scale' }> => row.side === 'scale')
      .map(row => [row.fruit, row]));
    const sugarProof = this.proofs
      .filter(proof => proof.side === 'sugar' && proof.sealValid)
      .sort((a, b) => a.ordinal - b.ordinal || a.segmentStart - b.segmentStart).at(-1);
    const sugarByFruit = new Map((sugarProof?.rows ?? [])
      .filter((row): row is Extract<StationSampleRecord, { side: 'sugar' }> => row.side === 'sugar')
      .map(row => [row.fruit, row]));
    const result: LegacyMismatch[] = [];
    legacySamples.forEach((sample, index) => {
      const fruit = canonical[index]!;
      const scale = scaleByFruit.get(fruit);
      const sugar = sugarByFruit.get(fruit);
      if (!scale || !sugar) {
        result.push({ kind: 'value', seq: sample.seq, fruit,
          legacy: { massMg: sample.massMg, sugarMilli: sample.sugarMilli, color: sample.color },
          dual: { massMg: scale?.massMg ?? 0, sugarMilli: sugar?.sugarMilli ?? 0,
            color: sugar?.color ?? 0 }, precisionOnly: false });
        return;
      }
      const dual: MeasurementTriple = {
        massMg: scale.massMg,
        sugarMilli: sugar.sugarMilli,
        color: sugar.color,
      };
      const differs = dual.massMg !== sample.massMg ||
        dual.sugarMilli !== sample.sugarMilli || dual.color !== sample.color;
      if (!differs) {
        return;
      }
      const precisionOnly = sample.massMg % 1000 === 0 && sample.sugarMilli % 100 === 0 &&
        Math.floor(dual.massMg / 1000) * 1000 === sample.massMg &&
        Math.floor(dual.sugarMilli / 100) * 100 === sample.sugarMilli &&
        dual.color === sample.color;
      result.push({ kind: 'value', seq: sample.seq, fruit,
        legacy: { massMg: sample.massMg, sugarMilli: sample.sugarMilli, color: sample.color },
        dual, precisionOnly });
    });
    return result;
  }
}

function toSummary(proof: StationProof): ProofSummary {
  return {
    proofId: proof.proofId,
    receipt: proof.receipt,
    ordinal: proof.ordinal,
    side: proof.side,
    workstation: proof.workstation,
    plan: proof.plan,
    expected: proof.expected,
    count: proof.count,
    sealDigest: proof.sealDigest,
    segmentStart: proof.segmentStart,
    segmentEnd: proof.segmentEnd,
    tapeDigest: proof.tapeDigest,
    sealValid: proof.sealValid,
    sealReason: proof.sealReason,
    ordered: proof.ordered,
    fruits: proof.fruits,
    rowCount: proof.rows.length,
  };
}

export class DualLedger {
  readonly #lots = new Map<string, DualLot>();

  #lot(identity: LotIdentity): DualLot {
    const key = lotKey(identity);
    let lot = this.#lots.get(key);
    if (!lot) {
      lot = new DualLot({ ...identity });
      this.#lots.set(key, lot);
    }
    return lot;
  }

  addFrame(record: StationSampleRecord | StationOpenRecord | StationSealRecord,
    evidence: DualEvidence): IntakeDecision | 'ignored' {
    const lot = this.#lot(record);
    if (record.kind === 'station-sample') {
      return lot.addSample(record, evidence);
    }
    // 开批/封签帧的逐帧去重由证明登记与收件帧计数共同体现；这里只确保批次存在。
    return 'recorded';
  }

  /** 从一笔已解码收件中切出工位证明段并核验封签，登记为不可变证明。 */
  ingestReceipt(stored: { id: string; ordinal: number; tape: Buffer }, outcomes: FrameOutcome[]): void {
    let group: FrameOutcome[] = [];
    const flush = (): void => {
      if (group.length > 0) {
        this.#registerProof(stored, group);
        group = [];
      }
    };
    for (const outcome of outcomes) {
      if (outcome.status === 'valid' && outcome.version === 3 &&
          outcome.record.kind === 'station-open') {
        flush();
        group = [outcome];
        continue;
      }
      if (group.length > 0) {
        if (outcome.status === 'valid' && outcome.version === 3) {
          group.push(outcome);
        } else {
          flush();
        }
      }
      if (outcome.status === 'valid' && outcome.version === 3 &&
          outcome.record.kind === 'station-seal') {
        flush();
      }
    }
    flush();
  }

  #registerProof(stored: { id: string; ordinal: number; tape: Buffer }, group: FrameOutcome[]): void {
    const valid = group.filter((frame): frame is Extract<FrameOutcome, { status: 'valid' }> =>
      frame.status === 'valid');
    const openFrame = valid.find(frame => frame.record.kind === 'station-open');
    const sealFrame = valid.findLast(frame => frame.record.kind === 'station-seal');
    if (!openFrame || !sealFrame || openFrame.record.kind !== 'station-open' ||
        sealFrame.record.kind !== 'station-seal') {
      return;
    }
    const open = openFrame.record;
    const seal = sealFrame.record;
    if (seal.side !== open.side || seal.workstation !== open.workstation) {
      return;
    }
    const sampleRecords = valid
      .map(frame => frame.record)
      .filter((record): record is StationSampleRecord => record.kind === 'station-sample' &&
        record.side === open.side);
    const otherKinds = valid.map(frame => frame.record).filter(record =>
      record.kind !== 'station-open' && record.kind !== 'station-sample' &&
      record.kind !== 'station-seal');
    if (otherKinds.length > 0) {
      return;
    }
    const rows = [...sampleRecords].sort((a, b) => a.seq - b.seq);
    const seqAppearance = valid.map(frame => frame.record.seq);
    const expectedSequence = [0, ...rows.map(row => row.seq), seal.seq];
    const ordered = seqAppearance.length === expectedSequence.length &&
      seqAppearance.every((seq, index) => seq === expectedSequence[index]);
    const seqComplete = rows.length === open.expected && rows.length === seal.count &&
      rows.every((row, index) => row.seq === index + 1);
    const uniqueFruits = new Set(rows.map(row => row.fruit)).size === rows.length;
    const recomputed = stationSealDigest(open, rows);
    const sealValid = recomputed === seal.digest && seqComplete && uniqueFruits;
    let sealReason: string | null = null;
    if (recomputed !== seal.digest) {
      sealReason = 'seal-check';
    } else if (!seqComplete) {
      sealReason = 'coverage-incomplete';
    } else if (!uniqueFruits) {
      sealReason = 'duplicate-fruit';
    }
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const segmentStart = first.start;
    const segmentEnd = last.end;
    const segment = stored.tape.subarray(segmentStart, segmentEnd);
    const tapeDigest = createHash('sha256').update(segment).digest('hex');
    const proofId = createHash('sha256')
      .update(`${stored.id}|${open.side}|${seal.digest}|${segmentStart}:${segmentEnd}`)
      .digest('hex').slice(0, 20);
    const proof: StationProof = {
      proofId,
      receipt: stored.id,
      ordinal: stored.ordinal,
      side: open.side,
      workstation: open.workstation,
      plan: open.plan,
      expected: open.expected,
      count: seal.count,
      sealDigest: seal.digest,
      segmentStart,
      segmentEnd,
      tapeDigest,
      sealValid,
      sealReason,
      ordered,
      fruits: rows.map(row => row.fruit),
      coordinates: valid.map(frame => ({
        kind: frame.record.kind === 'station-open' ? 4
          : frame.record.kind === 'station-sample' ? 5 : 6,
        seq: frame.record.seq, start: frame.start, end: frame.end,
      })),
      open,
      rows,
      seal,
    };
    this.#lot(open).addProof(proof);
  }

  review(identity: LotIdentity, legacy?: LegacyReviewLike): DualAssessment | undefined {
    return this.#lots.get(lotKey(identity))?.review(legacy);
  }

  proof(identity: LotIdentity, proofId: string): StationProof | undefined {
    return this.#lots.get(lotKey(identity))?.proofs.find(proof => proof.proofId === proofId);
  }

  proofs(identity: LotIdentity): StationProof[] {
    return this.#lots.get(lotKey(identity))?.proofs ?? [];
  }

  proofSummaries(identity: LotIdentity): ProofSummary[] {
    return this.proofs(identity).map(toSummary);
  }

  fruits(identity: LotIdentity, offset: number, limit: number) {
    return this.#lots.get(lotKey(identity))?.fruitPage(offset, limit) ??
      { items: [], total: 0, nextOffset: null };
  }

  keys(station: string | undefined, after: string | undefined): LotIdentity[] {
    const keys = [...this.#lots.keys()].filter(key =>
      (station === undefined || key.startsWith(`${station}/`)) &&
      (after === undefined || key > after));
    return keys.sort().map(key => {
      const slash = key.indexOf('/');
      return { station: key.slice(0, slash), lot: key.slice(slash + 1) };
    });
  }
}

export function isStationSide(value: unknown): value is StationSide {
  return isSide(value);
}
