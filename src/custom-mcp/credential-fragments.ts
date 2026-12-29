import { Buffer } from "node:buffer";

/**
 * A JSON object's field order need not match the order of the media blocks.
 * Record only ranges of a credential that a field or decoded block contributes.
 * A complete match must connect byte zero to the end using both sources.
 */
export class McpCredentialFragments {
  readonly #token: Buffer;
  #tail = Buffer.alloc(0);
  readonly #fields = new Map<number, Set<number>>();
  readonly #media = new Map<number, Set<number>>();

  constructor(token: string) {
    this.#token = Buffer.from(token);
  }

  get hasMedia(): boolean {
    return this.#media.size > 0;
  }

  scanMedia(bytes: Buffer): boolean {
    if (bytes.includes(this.#token)) return true;
    const overlap = this.#token.length - 1;
    if (!overlap || !bytes.length) return false;
    // Keep only the suffix that can complete a credential across blocks.
    const boundary = Buffer.concat([this.#tail, bytes.subarray(0, overlap)]);
    if (this.#tail.length && boundary.includes(this.#token)) return true;
    this.#tail = Buffer.from((bytes.length >= overlap ? bytes : boundary).subarray(-overlap));
    this.#record(bytes, this.#media);
    return false;
  }

  addField(bytes: Buffer): void {
    this.#record(bytes, this.#fields);
  }

  #record(fragment: Buffer, ranges: Map<number, Set<number>>): void {
    const token = this.#token;
    if (!fragment.length || token.length < 2) return;

    // A leading piece can follow unrelated bytes in its field. Only inspect
    // the last token.length - 1 bytes since complete echoes are checked directly.
    const from = Math.max(0, fragment.length - token.length + 1);
    for (let i = fragment.indexOf(token[0], from); i >= 0; i = fragment.indexOf(token[0], i + 1)) {
      const length = fragment.length - i;
      if (fragment.subarray(i).equals(token.subarray(0, length))) addRange(ranges, 0, length);
    }

    // Interior pieces must match the entire field. A final piece may have
    // unrelated bytes after it, such as a binary file trailer.
    for (let i = token.indexOf(fragment[0], 1); i >= 0; i = token.indexOf(fragment[0], i + 1)) {
      const end = Math.min(token.length, i + fragment.length);
      if (token.subarray(i, end).equals(fragment.subarray(0, end - i))) addRange(ranges, i, end);
    }
  }

  matches(): boolean {
    if (!this.#media.size || !this.#fields.size) return false;
    const viaField = new Set<number>();
    const viaMedia = new Set<number>();
    const mixed = new Set<number>();
    for (let i = 0; i < this.#token.length; i++) {
      if (i && !viaField.has(i) && !viaMedia.has(i)) continue;
      for (const end of this.#fields.get(i) ?? []) {
        viaField.add(end);
        if (viaMedia.has(i) || mixed.has(i)) mixed.add(end);
      }
      for (const end of this.#media.get(i) ?? []) {
        viaMedia.add(end);
        if (viaField.has(i) || mixed.has(i)) mixed.add(end);
      }
    }
    return mixed.has(this.#token.length);
  }
}

function addRange(ranges: Map<number, Set<number>>, start: number, end: number): void {
  let ends = ranges.get(start);
  if (!ends) {
    ends = new Set();
    ranges.set(start, ends);
  }
  ends.add(end);
}
