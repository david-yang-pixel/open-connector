import { Buffer } from "node:buffer";

type DecodedSource = "media" | "mediaText" | "base64" | "uri" | "path" | "queryName" | "queryValue";
type FragmentSource = "field" | DecodedSource;
type Ranges = Map<number, Set<number>>;

/**
 * Field order can differ from the order of the media and resource links.
 * Keep only the byte ranges of a credential contributed by each source.
 */
export class McpCredentialFragments {
  readonly #token: Buffer;
  readonly #tails = new Map<DecodedSource, Buffer>();
  readonly #ranges = new Map<FragmentSource, Ranges>();

  constructor(token: string) {
    this.#token = Buffer.from(token);
  }

  get hasDecodedFragments(): boolean {
    return this.#ranges.size > 0;
  }

  scanDecoded(bytes: Buffer, source: DecodedSource): boolean {
    if (bytes.includes(this.#token)) return true;
    const overlap = this.#token.length - 1;
    if (!overlap || !bytes.length) return false;
    // Keep separate streams so parameter names do not interrupt consecutive
    // values, and the URI's complete spelling does not duplicate its parts.
    if (source !== "uri") {
      const tail = this.#tails.get(source);
      const boundary = tail ? Buffer.concat([tail, bytes.subarray(0, overlap)]) : bytes;
      if (tail && boundary.includes(this.#token)) return true;
      this.#tails.set(source, Buffer.from((bytes.length >= overlap ? bytes : boundary).subarray(-overlap)));
    }
    this.#record(bytes, source);
    return false;
  }

  addField(bytes: Buffer): void {
    this.#record(bytes, "field");
  }

  #record(fragment: Buffer, source: FragmentSource): void {
    const token = this.#token;
    if (!fragment.length || token.length < 2) return;

    // A leading piece can follow unrelated bytes in its field. Only inspect
    // the last token.length - 1 bytes since complete echoes are checked directly.
    const from = Math.max(0, fragment.length - token.length + 1);
    for (let i = fragment.indexOf(token[0], from); i >= 0; i = fragment.indexOf(token[0], i + 1)) {
      const length = fragment.length - i;
      if (fragment.subarray(i).equals(token.subarray(0, length))) this.#addRange(source, 0, length);
    }

    // Interior pieces must match the entire field. A final piece may have
    // unrelated bytes after it, such as a binary file trailer.
    for (let i = token.indexOf(fragment[0], 1); i >= 0; i = token.indexOf(fragment[0], i + 1)) {
      const end = Math.min(token.length, i + fragment.length);
      if (token.subarray(i, end).equals(fragment.subarray(0, end - i))) this.#addRange(source, i, end);
    }
  }

  #addRange(source: FragmentSource, start: number, end: number): void {
    let ranges = this.#ranges.get(source);
    if (!ranges) {
      ranges = new Map();
      this.#ranges.set(source, ranges);
    }
    let ends = ranges.get(start);
    if (!ends) {
      ends = new Set();
      ranges.set(start, ends);
    }
    ends.add(end);
  }

  /** Follow contiguous ranges from zero. Single-source streams are checked in their original order. */
  matches(): boolean {
    if (this.#ranges.size < 2) return false;
    const reached = new Map<number, FragmentSource | "mixed">();
    for (let start = 0; start < this.#token.length; start++) {
      const previous = reached.get(start);
      if (start && !previous) continue;
      for (const [source, ranges] of this.#ranges) {
        const ends = ranges.get(start);
        if (!ends) continue;
        for (const end of ends) {
          if (end === this.#token.length) {
            if (previous && previous !== source) return true;
            continue;
          }
          // If two sources can reach this offset, either can precede the next piece.
          const other = reached.get(end);
          const mixed = (previous && previous !== source) || (other && other !== source);
          reached.set(end, mixed ? "mixed" : source);
        }
      }
    }
    return false;
  }
}
