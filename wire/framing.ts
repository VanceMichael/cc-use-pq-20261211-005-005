import { crc32 } from 'node:zlib';
import {
  assertRecord,
  assertVersionKind,
  isIdentifier,
  isFruitId,
  isRepresentable,
  isVersion,
  isWireVersion,
  MAX_ID_BYTES,
  MAX_FRUIT_BYTES,
  PLAN_CODE,
  PLAN_FROM_CODE,
  RecordError,
  SIDE_CODE,
  SIDE_FROM_CODE,
  type CombinedOpenRecord,
  type CombinedSealRecord,
  type LegacyTapeRecord,
  type StationOpenRecord,
  type StationSampleRecord,
  type StationSealRecord,
  type TapeRecord,
  type Version,
  type WireVersion,
} from './record.js';

const MARKER = 0xc7;
const ESCAPE = 0xff;
const HEADER_BYTES = 7;
const CRC_BYTES = 4;
const MAX_BODY = 34;
const LEGACY_MAX_PACKED = HEADER_BYTES + 2 * MAX_ID_BYTES + MAX_BODY + CRC_BYTES;
/**
 * 版本 3/4 的载荷要携带果号（最多 24）与工位名（最多 24），
 * 解包后单帧上限放宽到 160 字节；转义段最多为其两倍。
 * 版本 1/2 帧仍只有 93 字节解包上限，由各记录的精确体长继续约束。
 */
export const MAX_PACKED = 160;
export const MAX_SEGMENT = 2 * MAX_PACKED;

const OPEN = 1;
const SAMPLE = 2;
const SEAL = 3;
const STATION_OPEN = 4;
const STATION_SAMPLE = 5;
const STATION_SEAL = 6;
const COMBINED_OPEN = 7;
const COMBINED_SEAL = 8;

export type DecodedRecord = { record: TapeRecord; version: WireVersion };
export type Span = { start: number; end: number };
export type FrameOutcome =
  | (Span & { status: 'valid'; version: WireVersion; record: TapeRecord })
  | (Span & { status: 'invalid'; code: string });

function stationBodyOf(record: StationOpenRecord | StationSampleRecord | StationSealRecord): { kind: number; bytes: Buffer } {
  switch (record.kind) {
    case 'station-open': {
      const workstation = Buffer.from(record.workstation, 'ascii');
      const bytes = Buffer.alloc(1 + 1 + workstation.length + 1 + 2);
      let at = 0;
      bytes[at++] = SIDE_CODE[record.side];
      bytes[at++] = workstation.length;
      workstation.copy(bytes, at);
      at += workstation.length;
      bytes[at++] = PLAN_CODE[record.plan];
      bytes.writeUInt16BE(record.expected, at);
      return { kind: STATION_OPEN, bytes };
    }
    case 'station-sample': {
      const fruit = Buffer.from(record.fruit, 'ascii');
      if (record.side === 'scale') {
        const bytes = Buffer.alloc(2 + fruit.length + 4);
        bytes[0] = SIDE_CODE.scale;
        bytes[1] = fruit.length;
        fruit.copy(bytes, 2);
        bytes.writeUInt32BE(record.massMg, 2 + fruit.length);
        return { kind: STATION_SAMPLE, bytes };
      }
      const bytes = Buffer.alloc(2 + fruit.length + 3);
      bytes[0] = SIDE_CODE.sugar;
      bytes[1] = fruit.length;
      fruit.copy(bytes, 2);
      bytes.writeUInt16BE(record.sugarMilli, 2 + fruit.length);
      bytes[2 + fruit.length + 2] = record.color;
      return { kind: STATION_SAMPLE, bytes };
    }
    case 'station-seal': {
      const workstation = Buffer.from(record.workstation, 'ascii');
      const bytes = Buffer.alloc(1 + 1 + workstation.length + 2 + 32);
      let at = 0;
      bytes[at++] = SIDE_CODE[record.side];
      bytes[at++] = workstation.length;
      workstation.copy(bytes, at);
      at += workstation.length;
      bytes.writeUInt16BE(record.count, at);
      at += 2;
      Buffer.from(record.digest, 'hex').copy(bytes, at);
      return { kind: STATION_SEAL, bytes };
    }
  }
}

function combinedBodyOf(record: CombinedOpenRecord | CombinedSealRecord): { kind: number; bytes: Buffer } {
  switch (record.kind) {
    case 'combined-open': {
      const bytes = Buffer.alloc(1 + 2 + 32 + 32);
      bytes[0] = PLAN_CODE[record.plan];
      bytes.writeUInt16BE(record.expected, 1);
      Buffer.from(record.scaleDigest, 'hex').copy(bytes, 3);
      Buffer.from(record.sugarDigest, 'hex').copy(bytes, 35);
      return { kind: COMBINED_OPEN, bytes };
    }
    case 'combined-seal': {
      const bytes = Buffer.alloc(MAX_BODY);
      bytes.writeUInt16BE(record.count, 0);
      Buffer.from(record.digest, 'hex').copy(bytes, 2);
      return { kind: COMBINED_SEAL, bytes };
    }
  }
}

function bodyOf(record: TapeRecord, version: WireVersion): { kind: number; bytes: Buffer } {
  switch (record.kind) {
    case 'open': {
      const bytes = Buffer.alloc(3);
      bytes[0] = record.plan === 'fresh' ? 1 : 2;
      bytes.writeUInt16BE(record.expected, 1);
      return { kind: OPEN, bytes };
    }
    case 'sample': {
      if (version === 1) {
        const bytes = Buffer.alloc(5);
        bytes.writeUInt16BE(record.massMg / 1000, 0);
        bytes.writeUInt16BE(record.sugarMilli / 100, 2);
        bytes[4] = record.color;
        return { kind: SAMPLE, bytes };
      }
      const bytes = Buffer.alloc(7);
      bytes.writeUInt32BE(record.massMg, 0);
      bytes.writeUInt16BE(record.sugarMilli, 4);
      bytes[6] = record.color;
      return { kind: SAMPLE, bytes };
    }
    case 'seal': {
      const bytes = Buffer.alloc(MAX_BODY);
      bytes.writeUInt16BE(record.count, 0);
      Buffer.from(record.digest, 'hex').copy(bytes, 2);
      return { kind: SEAL, bytes };
    }
    case 'station-open':
    case 'station-sample':
    case 'station-seal':
      return stationBodyOf(record);
    case 'combined-open':
    case 'combined-seal':
      return combinedBodyOf(record);
  }
}

/**
 * 通用帧编码，支持版本 1/2 旧带与版本 3 工位证明、版本 4 组合带帧。
 */
export function encodeWireFrame(record: TapeRecord, version: WireVersion): Buffer {
  assertRecord(record);
  if (!isWireVersion(version)) {
    throw new RecordError('version');
  }
  assertVersionKind(record, version);
  if (version === 1 && record.kind === 'sample' && !isRepresentable(record, 1)) {
    throw new RecordError('precision-loss');
  }
  const { kind, bytes } = bodyOf(record, version);
  const station = Buffer.from(record.station, 'ascii');
  const lot = Buffer.from(record.lot, 'ascii');
  if (station.length > MAX_ID_BYTES || lot.length > MAX_ID_BYTES) {
    throw new RecordError('identifier-length');
  }
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = MARKER;
  header[1] = version;
  header[2] = kind;
  header.writeUInt16BE(record.seq, 3);
  header[5] = station.length;
  header[6] = lot.length;
  const content = Buffer.concat([header, station, lot, bytes]);
  const check = Buffer.alloc(CRC_BYTES);
  check.writeUInt32BE(crc32(content));
  const frame = Buffer.alloc((content.length + check.length) * 2 + 1);
  let end = 0;
  for (const byte of Buffer.concat([content, check])) {
    if (byte === 0 || byte === ESCAPE) {
      frame[end++] = ESCAPE;
      frame[end++] = byte === 0 ? 1 : 2;
    } else {
      frame[end++] = byte;
    }
  }
  frame[end++] = 0;
  return frame.subarray(0, end);
}

/**
 * 既有旧带编码入口：只接受版本 1/2 的单站记录，错误码与字节输出保持原契约。
 * 双工位（版本 3）与组合带（版本 4）请使用 encodeWireFrame。
 */
export function encodeFrame(record: LegacyTapeRecord, version: Version): Buffer {
  assertRecord(record);
  if (!isVersion(version)) {
    throw new RecordError('version');
  }
  if (!isRepresentable(record, version)) {
    throw new RecordError('precision-loss');
  }
  return encodeWireFrame(record, version);
}

function unpack(segment: Buffer): Buffer {
  const packed = Buffer.alloc(Math.min(segment.length, MAX_PACKED));
  let write = 0;
  for (let i = 0; i < segment.length; i++) {
    let byte = segment.readUInt8(i);
    if (byte === 0) {
      throw new RecordError('delimiter');
    }
    if (byte === ESCAPE) {
      const escaped = segment[i + 1];
      if (escaped !== 1 && escaped !== 2) {
        throw new RecordError('escape');
      }
      byte = escaped === 1 ? 0 : ESCAPE;
      i++;
    }
    if (write === packed.length) {
      throw new RecordError('oversized');
    }
    packed[write++] = byte;
  }
  return packed.subarray(0, write);
}

function identifierAt(packed: Buffer, start: number, end: number): string {
  const value = packed.toString('latin1', start, end);
  if (!isIdentifier(value)) {
    throw new RecordError('identifier');
  }
  return value;
}

function fruitAt(packed: Buffer, start: number, end: number): string {
  const value = packed.toString('latin1', start, end);
  if (!isFruitId(value)) {
    throw new RecordError('fruit');
  }
  return value;
}

function readLegacyRecord(content: Buffer, version: Version): TapeRecord {
  const kind = content.readUInt8(2);
  const seq = content.readUInt16BE(3);
  const stationLength = content.readUInt8(5);
  const lotLength = content.readUInt8(6);
  const lotStart = HEADER_BYTES + stationLength;
  const dataStart = lotStart + lotLength;
  if (dataStart > content.length || stationLength > MAX_ID_BYTES || lotLength > MAX_ID_BYTES) {
    throw new RecordError('identifier-length');
  }
  const station = identifierAt(content, HEADER_BYTES, lotStart);
  const lot = identifierAt(content, lotStart, dataStart);
  const body = content.subarray(dataStart);
  if (kind === OPEN && body.length === 3) {
    const plan = body.readUInt8(0);
    if (plan !== 1 && plan !== 2) {
      throw new RecordError('plan');
    }
    if (seq !== 0) {
      throw new RecordError('open-count');
    }
    return { station, lot, kind: 'open', seq, plan: plan === 1 ? 'fresh' : 'processing',
      expected: body.readUInt16BE(1) };
  }
  if (kind === SAMPLE) {
    if (version === 1 && body.length === 5) {
      return { station, lot, kind: 'sample', seq,
        massMg: body.readUInt16BE(0) * 1000, sugarMilli: body.readUInt16BE(2) * 100,
        color: body.readUInt8(4) };
    }
    if (version === 2 && body.length === 7) {
      return { station, lot, kind: 'sample', seq,
        massMg: body.readUInt32BE(0), sugarMilli: body.readUInt16BE(4), color: body.readUInt8(6) };
    }
  }
  if (kind === SEAL && body.length === MAX_BODY) {
    return { station, lot, kind: 'seal', seq,
      count: body.readUInt16BE(0), digest: body.toString('hex', 2) };
  }
  throw new RecordError(kind === OPEN || kind === SAMPLE || kind === SEAL ? 'body-length' : 'record-kind');
}

function readStationRecord(content: Buffer): TapeRecord {
  const kind = content.readUInt8(2);
  const seq = content.readUInt16BE(3);
  const stationLength = content.readUInt8(5);
  const lotLength = content.readUInt8(6);
  const lotStart = HEADER_BYTES + stationLength;
  const dataStart = lotStart + lotLength;
  if (dataStart > content.length || stationLength > MAX_ID_BYTES || lotLength > MAX_ID_BYTES) {
    throw new RecordError('identifier-length');
  }
  const station = identifierAt(content, HEADER_BYTES, lotStart);
  const lot = identifierAt(content, lotStart, dataStart);
  const body = content.subarray(dataStart);
  const sideCode = body[0];
  const side = SIDE_FROM_CODE[sideCode ?? 0];
  if (side === undefined) {
    throw new RecordError('station-side');
  }
  if (kind === STATION_OPEN) {
    const workstationLength = body[1];
    if (workstationLength === undefined || workstationLength < 1 ||
        workstationLength > MAX_ID_BYTES) {
      throw new RecordError('station-header');
    }
    const workstationEnd = 2 + workstationLength;
    if (body.length !== workstationEnd + 3) {
      throw new RecordError('body-length');
    }
    const workstation = identifierAt(body, 2, workstationEnd);
    const planCode = body.readUInt8(workstationEnd);
    const plan = PLAN_FROM_CODE[planCode];
    if (plan === undefined) {
      throw new RecordError('plan');
    }
    return { station, lot, kind: 'station-open', seq: 0, side, workstation, plan,
      expected: body.readUInt16BE(workstationEnd + 1) };
  }
  if (kind === STATION_SAMPLE) {
    const fruitLength = body[1];
    if (fruitLength === undefined || fruitLength < 1 || fruitLength > MAX_FRUIT_BYTES) {
      throw new RecordError('station-row');
    }
    const fruitEnd = 2 + fruitLength;
    if (fruitEnd > body.length) {
      throw new RecordError('body-length');
    }
    const fruit = fruitAt(body, 2, fruitEnd);
    if (side === 'scale') {
      if (body.length !== fruitEnd + 4) {
        throw new RecordError('body-length');
      }
      return { station, lot, kind: 'station-sample', side: 'scale', seq, fruit,
        massMg: body.readUInt32BE(fruitEnd) };
    }
    if (body.length !== fruitEnd + 3) {
      throw new RecordError('body-length');
    }
    return { station, lot, kind: 'station-sample', side: 'sugar', seq, fruit,
      sugarMilli: body.readUInt16BE(fruitEnd), color: body.readUInt8(fruitEnd + 2) };
  }
  if (kind === STATION_SEAL) {
    const workstationLength = body[1];
    if (workstationLength === undefined || workstationLength < 1 ||
        workstationLength > MAX_ID_BYTES) {
      throw new RecordError('station-header');
    }
    const workstationEnd = 2 + workstationLength;
    if (body.length !== workstationEnd + 34) {
      throw new RecordError('body-length');
    }
    const workstation = identifierAt(body, 2, workstationEnd);
    return { station, lot, kind: 'station-seal', seq, side, workstation,
      count: body.readUInt16BE(workstationEnd),
      digest: body.toString('hex', workstationEnd + 2, workstationEnd + 34) };
  }
  throw new RecordError('record-kind');
}

function readCombinedRecord(content: Buffer): TapeRecord {
  const kind = content.readUInt8(2);
  const seq = content.readUInt16BE(3);
  const stationLength = content.readUInt8(5);
  const lotLength = content.readUInt8(6);
  const lotStart = HEADER_BYTES + stationLength;
  const dataStart = lotStart + lotLength;
  if (dataStart > content.length || stationLength > MAX_ID_BYTES || lotLength > MAX_ID_BYTES) {
    throw new RecordError('identifier-length');
  }
  const station = identifierAt(content, HEADER_BYTES, lotStart);
  const lot = identifierAt(content, lotStart, dataStart);
  const body = content.subarray(dataStart);
  if (kind === COMBINED_OPEN) {
    if (body.length !== 67) {
      throw new RecordError('body-length');
    }
    const plan = PLAN_FROM_CODE[body.readUInt8(0)];
    if (plan === undefined) {
      throw new RecordError('plan');
    }
    return { station, lot, kind: 'combined-open', seq, plan,
      expected: body.readUInt16BE(1),
      scaleDigest: body.toString('hex', 3, 35),
      sugarDigest: body.toString('hex', 35, 67) };
  }
  if (kind === COMBINED_SEAL) {
    if (body.length !== MAX_BODY) {
      throw new RecordError('body-length');
    }
    return { station, lot, kind: 'combined-seal', seq,
      count: body.readUInt16BE(0), digest: body.toString('hex', 2) };
  }
  throw new RecordError('record-kind');
}

function readRecord(content: Buffer, version: WireVersion): TapeRecord {
  if (version === 1 || version === 2) {
    return readLegacyRecord(content, version);
  }
  if (version === 3) {
    return readStationRecord(content);
  }
  return readCombinedRecord(content);
}

export type DecodeOptions = {
  /** 允许版本 3 工位证明与版本 4 组合带；默认保持既有旧带仅识别 1/2 的契约。 */
  dual?: boolean;
};

export function decodeSegment(segment: Buffer, options: DecodeOptions = {}): DecodedRecord {
  if (segment.length > MAX_SEGMENT) {
    throw new RecordError('oversized');
  }
  const packed = unpack(segment);
  if (packed.length < HEADER_BYTES + CRC_BYTES) {
    throw new RecordError('short-frame');
  }
  const content = packed.subarray(0, -CRC_BYTES);
  if (packed.readUInt32BE(content.length) !== crc32(content)) {
    throw new RecordError('checksum');
  }
  if (content.readUInt8(0) !== MARKER) {
    throw new RecordError('marker');
  }
  const version = content.readUInt8(1);
  if (version === 1 || version === 2) {
    const record = readLegacyRecord(content, version);
    assertRecord(record);
    return { record, version };
  }
  if (options.dual && (version === 3 || version === 4)) {
    const record = readRecord(content, version);
    assertRecord(record);
    return { record, version };
  }
  // 未知（或未开启双工位时遇到的 3/4）版本统一报 version，与旧接收端一致。
  throw new RecordError('version');
}

export class TapeDecoder {
  readonly #segment = Buffer.alloc(MAX_SEGMENT);
  readonly #dual: boolean;
  #length = 0;
  #oversized = false;
  #position = 0;
  #start = 0;
  #closed = false;

  constructor(options: DecodeOptions = {}) {
    this.#dual = options.dual === true;
  }

  *write(chunk: Buffer): Generator<FrameOutcome> {
    if (this.#closed) {
      throw new Error('字节流已结束');
    }
    for (const byte of chunk) {
      this.#position++;
      if (byte === 0) {
        const frame = this.#closeSegment();
        if (frame) {
          yield frame;
        }
      } else if (this.#length < MAX_SEGMENT) {
        this.#segment[this.#length++] = byte;
      } else {
        this.#oversized = true;
      }
    }
  }

  finish(): FrameOutcome | undefined {
    if (this.#closed) {
      throw new Error('字节流已结束');
    }
    this.#closed = true;
    if (this.#position === this.#start) {
      return undefined;
    }
    return { start: this.#start, end: this.#position, status: 'invalid',
      code: this.#oversized ? 'oversized' : 'unterminated' };
  }

  #closeSegment(): FrameOutcome | undefined {
    const span = { start: this.#start, end: this.#position };
    const length = this.#length;
    const oversized = this.#oversized;
    this.#start = this.#position;
    this.#length = 0;
    this.#oversized = false;
    if (length === 0) {
      return undefined;
    }
    if (oversized) {
      return { ...span, status: 'invalid', code: 'oversized' };
    }
    try {
      const decoded = decodeSegment(this.#segment.subarray(0, length), { dual: this.#dual });
      return { ...span, status: 'valid', ...decoded };
    } catch (error) {
      if (!(error instanceof RecordError)) {
        throw error;
      }
      return { ...span, status: 'invalid', code: error.code };
    }
  }
}

/** 扫描整段字节，返回全部帧结果（与上传收件使用同一解码器）。 */
export function scanFrames(tape: Buffer, chunkSize = 8192, options: DecodeOptions = {}): FrameOutcome[] {
  const scanner = new TapeDecoder(options);
  const outcomes: FrameOutcome[] = [];
  for (let offset = 0; offset < tape.length; offset += chunkSize) {
    for (const frame of scanner.write(tape.subarray(offset, offset + chunkSize))) {
      outcomes.push(frame);
    }
  }
  const tail = scanner.finish();
  if (tail) {
    outcomes.push(tail);
  }
  return outcomes;
}

/** 读取纯带文件首帧的协议版本；非分选带返回 null。 */
export function sniffWireVersion(tape: Buffer): WireVersion | null {
  if (tape.length < 2 || tape[0] !== MARKER) {
    return null;
  }
  const version = tape[1];
  if (version === undefined) {
    return null;
  }
  return isWireVersion(version) ? version : null;
}

/** 版本 1/2 帧解包上限（供文档与边界测试引用）。 */
export const LEGACY_MAX_PACKED_BYTES = LEGACY_MAX_PACKED;
