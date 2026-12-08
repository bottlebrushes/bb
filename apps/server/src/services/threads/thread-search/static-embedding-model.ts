import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface StaticEmbeddingModel {
  readonly dimensions: number;
  /** L2-normalized mean of the token rows; null when the text has no known tokens. */
  encode(text: string): Float32Array | null;
}

type Vocabulary = Record<string, number>;
type TokenizerFile = {
  normalizer?: {
    type?: string;
    clean_text?: boolean;
    handle_chinese_chars?: boolean;
    strip_accents?: boolean | null;
    lowercase?: boolean;
  };
  pre_tokenizer?: { type?: string };
  model?: {
    type?: string;
    unk_token?: string;
    continuing_subword_prefix?: string;
    max_input_chars_per_word?: number;
    vocab?: Vocabulary;
  };
};

type SafetensorHeader = {
  [name: string]: {
    dtype?: string;
    shape?: number[];
    data_offsets?: number[];
  };
};

const DEFAULT_MAX_LENGTH = 512;
const CJK_RANGES: readonly [number, number][] = [
  [0x4e00, 0x9fff],
  [0x3400, 0x4dbf],
  [0x20000, 0x2a6df],
  [0x2a700, 0x2b73f],
  [0x2b740, 0x2b81f],
  [0x2b820, 0x2ceaf],
  [0xf900, 0xfaff],
  [0x2f800, 0x2fa1f],
];

function isChineseCharacter(cp: number): boolean {
  for (const [start, end] of CJK_RANGES) {
    if (cp >= start && cp <= end) return true;
  }
  return false;
}

function isWhitespace(cp: number): boolean {
  return (
    cp === 0x09 || cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x0d || cp === 0x20 ||
    cp === 0x85 || cp === 0xa0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 || cp === 0x2029 || cp === 0x202f || cp === 0x205f || cp === 0x3000
  );
}

function isControl(cp: number): boolean {
  if (cp === 0 || cp === 0xfffd) return true;
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false;
  return (cp >= 0 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f);
}

function isAsciiPunctuation(cp: number): boolean {
  return (cp >= 0x21 && cp <= 0x2f) || (cp >= 0x3a && cp <= 0x40) ||
    (cp >= 0x5b && cp <= 0x60) || (cp >= 0x7b && cp <= 0x7e);
}

// Unicode punctuation categories (P*) used by tokenizers' split-on-punctuation.
function isUnicodePunctuation(cp: number): boolean {
  return /\p{P}/u.test(String.fromCodePoint(cp));
}

function isPunctuation(cp: number): boolean {
  return isAsciiPunctuation(cp) || isUnicodePunctuation(cp);
}

function normalizeText(text: string, cleanText: boolean, handleChinese: boolean, lowercase: boolean, stripAccents: boolean): string {
  let out = "";
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    if (cleanText) {
      if (isControl(cp)) continue;
      if (isWhitespace(cp)) {
        out += " ";
        continue;
      }
    }
    if (handleChinese && isChineseCharacter(cp)) out += " ";
    out += char;
    if (handleChinese && isChineseCharacter(cp)) out += " ";
  }
  if (lowercase) out = out.toLowerCase();
  if (stripAccents) out = out.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return out;
}

function* preTokenize(text: string): Generator<string> {
  let start = -1;
  let index = 0;
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    if (isWhitespace(cp)) {
      if (start >= 0) {
        yield text.slice(start, index);
        start = -1;
      }
    } else if (isPunctuation(cp)) {
      if (start >= 0) {
        yield text.slice(start, index);
        start = -1;
      }
      yield char;
    } else if (start < 0) {
      start = index;
    }
    index += char.length;
  }
  if (start >= 0) yield text.slice(start);
}

function readFloat16(view: DataView, offset: number): number {
  const bits = view.getUint16(offset, true);
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >>> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 0x1f) return fraction === 0 ? sign * Infinity : NaN;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

class LoadedStaticEmbeddingModel implements StaticEmbeddingModel {
  readonly dimensions: number;
  private readonly rows: Float32Array;
  private readonly vocabulary: Vocabulary;
  private readonly prefix: string;
  private readonly maxInputChars: number;
  private readonly maxLength: number;
  private readonly normalize: boolean;

  constructor(
    rows: Float32Array,
    dimensions: number,
    vocabulary: Vocabulary,
    prefix: string,
    maxInputChars: number,
    maxLength: number,
    normalize: boolean,
  ) {
    this.rows = rows;
    this.dimensions = dimensions;
    this.vocabulary = vocabulary;
    this.prefix = prefix;
    this.maxInputChars = maxInputChars;
    this.maxLength = maxLength;
    this.normalize = normalize;
  }

  encode(text: string): Float32Array | null {
    const normalized = normalizeText(text, true, true, true, true);
    const sum = new Float64Array(this.dimensions);
    let tokenCount = 0;
    let tokenLimit = this.maxLength;
    for (const word of preTokenize(normalized)) {
      const chars = Array.from(word);
      if (chars.length > this.maxInputChars) continue;
      const ids: number[] = [];
      let start = 0;
      let wordUnknown = false;
      while (start < chars.length) {
        let end = chars.length;
        let id = -1;
        while (start < end) {
          const candidate = (start === 0 ? "" : this.prefix) + chars.slice(start, end).join("");
          const found = this.vocabulary[candidate];
          if (found !== undefined) {
            id = found;
            break;
          }
          end--;
        }
        if (id < 0) {
          wordUnknown = true;
          break;
        }
        ids.push(id);
        start = end;
      }
      if (wordUnknown) continue;
      for (const id of ids) {
        if (tokenLimit-- <= 0) return this.finish(sum, tokenCount);
        const row = id * this.dimensions;
        for (let d = 0; d < this.dimensions; d++) sum[d] += this.rows[row + d];
        tokenCount++;
      }
    }
    return this.finish(sum, tokenCount);
  }

  private finish(sum: Float64Array, tokenCount: number): Float32Array | null {
    if (tokenCount === 0) return null;
    const result = new Float32Array(this.dimensions);
    let norm = 0;
    const inverseCount = 1 / tokenCount;
    for (let d = 0; d < this.dimensions; d++) {
      const value = sum[d] * inverseCount;
      result[d] = value;
      norm += value * value;
    }
    if (this.normalize) {
      const inverseNorm = 1 / Math.sqrt(norm);
      for (let d = 0; d < this.dimensions; d++) result[d] *= inverseNorm;
    }
    return result;
  }
}

export async function loadStaticEmbeddingModel(dir: string): Promise<StaticEmbeddingModel> {
  const [tokenizerText, modelBytes] = await Promise.all([
    readFile(join(dir, "tokenizer.json"), "utf8"),
    readFile(join(dir, "model.safetensors")),
  ]);
  let tokenizer: TokenizerFile;
  try {
    tokenizer = JSON.parse(tokenizerText) as TokenizerFile;
  } catch (error) {
    throw new Error(`Malformed tokenizer.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  const model = tokenizer.model;
  if (model?.type !== "WordPiece" || !model.vocab || typeof model.unk_token !== "string") {
    throw new Error("Malformed tokenizer.json: unsupported WordPiece model");
  }
  const unknownId = model.vocab[model.unk_token];
  if (unknownId === undefined) throw new Error("Malformed tokenizer.json: missing unknown token");
  const parsed = parseSafetensor(modelBytes);
  const header = parsed.header;
  const tensorName = Object.keys(header).find((name) => name !== "__metadata__");
  if (!tensorName) throw new Error("Malformed model.safetensors: no tensor");
  const tensor = header[tensorName];
  if (!tensor || !tensor.shape || tensor.shape.length !== 2 || !tensor.data_offsets || tensor.data_offsets.length !== 2) {
    throw new Error("Malformed model.safetensors: expected a 2D tensor");
  }
  const [rowsCount, tensorDimensions] = tensor.shape;
  const [start, end] = tensor.data_offsets;
  if (!Number.isSafeInteger(rowsCount) || !Number.isSafeInteger(tensorDimensions) || rowsCount !== Object.keys(model.vocab).length || start < 0 || end <= start) {
    throw new Error("Malformed model.safetensors: invalid tensor shape or offsets");
  }
  const dataStart = parsed.headerLength + start;
  const byteLength = end - start;
  const expectedBytes = rowsCount * tensorDimensions * (tensor.dtype === "F32" ? 4 : tensor.dtype === "F16" ? 2 : 0);
  if (!expectedBytes || byteLength !== expectedBytes || dataStart + byteLength > modelBytes.byteLength) {
    throw new Error("Malformed model.safetensors: tensor data length mismatch");
  }
  let rows: Float32Array;
  if (tensor.dtype === "F32") {
    if ((modelBytes.byteOffset + dataStart) % 4 !== 0) throw new Error("Malformed model.safetensors: unaligned F32 tensor");
    rows = new Float32Array(modelBytes.buffer, modelBytes.byteOffset + dataStart, rowsCount * tensorDimensions);
  } else if (tensor.dtype === "F16") {
    rows = new Float32Array(rowsCount * tensorDimensions);
    const view = new DataView(modelBytes.buffer, modelBytes.byteOffset + dataStart, byteLength);
    for (let i = 0; i < rows.length; i++) rows[i] = readFloat16(view, i * 2);
  } else {
    throw new Error(`Malformed model.safetensors: unsupported dtype ${String(tensor.dtype)}`);
  }
  return new LoadedStaticEmbeddingModel(
    rows,
    tensorDimensions,
    model.vocab,
    model.continuing_subword_prefix ?? "##",
    model.max_input_chars_per_word ?? 100,
    DEFAULT_MAX_LENGTH,
    true,
  );
}

function parseSafetensor(bytes: Uint8Array): { header: SafetensorHeader; headerLength: number } {
  if (bytes.byteLength < 8) throw new Error("Malformed model.safetensors: truncated header");
  const length = new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
  if (length > BigInt(bytes.byteLength - 8) || length > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Malformed model.safetensors: invalid header length");
  }
  const headerLength = Number(length);
  let header: SafetensorHeader;
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength))) as SafetensorHeader;
  } catch (error) {
    throw new Error(`Malformed model.safetensors: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { header, headerLength: 8 + headerLength };
}
