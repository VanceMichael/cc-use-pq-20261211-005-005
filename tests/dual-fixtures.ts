import { encodeWireFrame } from '../wire/framing.js';
import { stationSealDigest } from '../grading/policy.js';
import type {
  Plan,
  ScaleSampleRecord,
  StationOpenRecord,
  StationSampleRecord,
  StationSealRecord,
  StationSide,
  SugarSampleRecord,
} from '../wire/record.js';

export type ScaleRowSpec = { fruit: string; massMg: number };
export type SugarRowSpec = { fruit: string; sugarMilli: number; color: number };

export type ProofFixture<S extends StationSide> = {
  open: StationOpenRecord;
  rows: S extends 'scale' ? ScaleSampleRecord[] : SugarSampleRecord[];
  seal: StationSealRecord;
  tape: Buffer;
};

function buildProof<S extends StationSide>(spec: {
  station: string;
  lot: string;
  workstation: string;
  side: S;
  plan: Plan;
  rows: StationSampleRecord[];
}): ProofFixture<S> {
  const open: StationOpenRecord = {
    station: spec.station,
    lot: spec.lot,
    kind: 'station-open',
    seq: 0,
    side: spec.side,
    workstation: spec.workstation,
    plan: spec.plan,
    expected: spec.rows.length,
  };
  const digest = stationSealDigest(open, spec.rows);
  const seal: StationSealRecord = {
    station: spec.station,
    lot: spec.lot,
    kind: 'station-seal',
    seq: spec.rows.length + 1,
    side: spec.side,
    workstation: spec.workstation,
    count: spec.rows.length,
    digest,
  };
  const tape = Buffer.concat(
    [open, ...spec.rows, seal].map(record => encodeWireFrame(record, 3)),
  );
  return { open, rows: spec.rows as ProofFixture<S>['rows'], seal, tape };
}

export function makeScaleProof(spec: {
  station?: string;
  lot?: string;
  workstation?: string;
  plan?: Plan;
  rows: ScaleRowSpec[];
}): ProofFixture<'scale'> {
  const station = spec.station ?? 'LINE-02';
  const lot = spec.lot ?? 'DUAL-01';
  const rows: ScaleSampleRecord[] = spec.rows.map((row, index) => ({
    station, lot, kind: 'station-sample', side: 'scale', seq: index + 1,
    fruit: row.fruit, massMg: row.massMg,
  }));
  return buildProof({ station, lot, workstation: spec.workstation ?? 'SCALE-1',
    side: 'scale', plan: spec.plan ?? 'fresh', rows });
}

export function makeSugarProof(spec: {
  station?: string;
  lot?: string;
  workstation?: string;
  plan?: Plan;
  rows: SugarRowSpec[];
}): ProofFixture<'sugar'> {
  const station = spec.station ?? 'LINE-02';
  const lot = spec.lot ?? 'DUAL-01';
  const rows: SugarSampleRecord[] = spec.rows.map((row, index) => ({
    station, lot, kind: 'station-sample', side: 'sugar', seq: index + 1,
    fruit: row.fruit, sugarMilli: row.sugarMilli, color: row.color,
  }));
  return buildProof({ station, lot, workstation: spec.workstation ?? 'SUGAR-1',
    side: 'sugar', plan: spec.plan ?? 'fresh', rows });
}

/** 固定的 2048 果号合成数据：秤台按果号顺序登记，糖度台使用置换后的行序。 */
export function makeLargePair(count = 2048): {
  scale: ProofFixture<'scale'>;
  sugar: ProofFixture<'sugar'>;
  fruits: string[];
  permutation: number[];
} {
  const fruits = Array.from({ length: count }, (_, i) => `F${String(i + 1).padStart(4, '0')}`);
  const scaleRows: ScaleRowSpec[] = fruits.map((fruit, i) => ({
    fruit,
    massMg: 45_000 + ((i * 7919) % 1_500_000),
  }));
  // 确定性的错位排列，保证糖度台行号与秤台不同且果号集合相同。
  const permutation = Array.from({ length: count }, (_, i) => (i * 997 + 37) % count);
  const sugarRows: SugarRowSpec[] = permutation.map(index => {
    const i = index;
    return {
      fruit: fruits[i]!,
      sugarMilli: 7_000 + ((i * 104729) % 33_000),
      color: (i % 5) as 0 | 1 | 2 | 3 | 4,
    };
  });
  return {
    scale: makeScaleProof({ lot: 'DUAL-2048', rows: scaleRows }),
    sugar: makeSugarProof({ lot: 'DUAL-2048', rows: sugarRows }),
    fruits,
    permutation,
  };
}
