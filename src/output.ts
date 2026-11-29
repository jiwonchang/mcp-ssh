export interface CapturedOutput {
  text: string;
  totalBytes: number;
  truncated: boolean;
}

/**
 * Collects a byte stream while holding at most `maxBytes` in memory.
 * When the stream is larger, the first and last halves are kept and the
 * middle is dropped, since the start and end of command output matter most.
 */
export class BoundedOutput {
  private readonly headCap: number;
  private readonly tailCap: number;
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;

  constructor(maxBytes: number) {
    this.headCap = Math.ceil(maxBytes / 2);
    this.tailCap = Math.floor(maxBytes / 2);
  }

  push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    let rest = chunk;
    if (this.headBytes < this.headCap) {
      const take = rest.subarray(0, this.headCap - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      rest = rest.subarray(take.length);
    }
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tailBytes > this.tailCap) {
      const first = this.tail[0]!;
      const excess = this.tailBytes - this.tailCap;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }

  result(): CapturedOutput {
    const head = Buffer.concat(this.head).toString('utf8');
    const tail = Buffer.concat(this.tail).toString('utf8');
    const omitted = this.totalBytes - this.headBytes - this.tailBytes;
    if (omitted === 0) return { text: head + tail, totalBytes: this.totalBytes, truncated: false };
    return {
      text: `${head}\n[... ${omitted} bytes omitted ...]\n${tail}`,
      totalBytes: this.totalBytes,
      truncated: true,
    };
  }
}
