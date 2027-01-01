import { BUILD_TIME, VERSION } from "./version.js";

const MAX_SIZE = 64 * 1024;

export const enum logLevel {
  ERROR = 3,
  INFO = 6,
}

// Requests of klogctl, the others have no effect
export const enum klogType {
  READ_ALL = 3,
  READ_CLEAR = 4,
  CLEAR = 5,
  SIZE_BUFFER = 10,
}

export const VERSION_BANNER = `jswasi version ${VERSION} ${BUILD_TIME}`;

// The first messages, in the format of Linux. `memory` is in bytes.
export function getBootMessages(
  memory: { total: number; used: number },
  cpus: number
): string[] {
  const toKB = (bytes: number) => `${Math.round(bytes / 1024)}K`;
  const { total, used } = memory;
  return [
    VERSION_BANNER,
    `Memory: ${toKB(total - used)}/${toKB(total)} available (${toKB(used)} reserved)`,
    `smp: Brought up 1 node, ${cpus} CPU${cpus === 1 ? "" : "s"}`,
  ];
}

// Messages of the kernel for programs, in the format of Linux. The oldest ones
// are removed when the buffer is full.
export class KernelLog {
  static readonly size = MAX_SIZE;
  private lines: Uint8Array[] = [];
  private length = 0;
  private cleared = 0;

  // `line` has the time, see `formatKernelLog`
  add(line: string, level: logLevel = logLevel.INFO) {
    const bytes = new TextEncoder().encode(
      `<${level}>${line.replace(/[\r\n]+/g, " ")}\n`.slice(0, 1024)
    );
    this.lines.push(bytes);
    this.length += bytes.length;
    while (this.length > MAX_SIZE) {
      this.length -= this.lines.shift().length;
      this.cleared = Math.max(0, this.cleared - 1);
    }
  }

  // The newest messages since `clear` that fit completely in the size
  read(size: number): Uint8Array {
    let start = this.lines.length;
    let length = 0;
    while (start > this.cleared && length + this.lines[start - 1].length <= size)
      length += this.lines[--start].length;

    const result = new Uint8Array(length);
    let offset = 0;
    for (const line of this.lines.slice(start)) {
      result.set(line, offset);
      offset += line.length;
    }
    return result;
  }

  clear() {
    this.cleared = this.lines.length;
  }
}
