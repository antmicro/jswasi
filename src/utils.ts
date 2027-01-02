import * as constants from "./constants.js";

export function arraysEqual(a: any[], b: any[]) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }

  return true;
}

export function parsePath(path: string): { parts: string[]; name: string } {
  const parts = path.split("/").filter((part) => part !== "");
  const name = parts.pop() || "";
  return { parts, name };
}

export function realpath(path: string, baseDir: string = "/"): string {
  const isAbsolute = path.startsWith("/");
  const target = isAbsolute ? path : `${baseDir}/${path}`;
  const segments = target.split("/");
  const stack: string[] = [];

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];

    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      // Clamps at root: /.. evaluates to /
      stack.pop();
    } else {
      stack.push(segment);
    }
  }

  return `/${stack.join("/")}`;
}

export function msToNs(ms: number): bigint {
  const msInt = Math.trunc(ms);
  const fracNs = BigInt(Math.round((ms - msInt) * 1_000_000));
  const ns = BigInt(msInt) * 1_000_000n;
  return ns + fracNs;
}

// setTimeout treats longer delays as 0
export const MAX_TIMER_DELAY = 2 ** 31 - 1;

// Convert time to a setTimeout delay, round it up so that it never ends early
export function nsToTimerDelay(ns: bigint): number {
  return Math.min(Number((ns + 999_999n) / 1_000_000n), MAX_TIMER_DELAY);
}

// Time left to the end of a timeout, `timeout` is a point in time if it is
// absolute or a duration otherwise
export function remainingTime(
  timeout: bigint,
  absolute: boolean,
  now: bigint
): bigint {
  if (!absolute) return timeout;
  return timeout > now ? timeout - now : 0n;
}

// Time since a point that is in a shared memory as lower bits of Date.now()
export const lowerTime = () => (Date.now() & 0x7fffffff) || 1;
export const elapsedLowerTime = (since: number) =>
  (Date.now() - since) & 0x7fffffff;

// The clock of each worker starts with the worker, but the monotonic clock has to
// be the same in all processes: it is that of the kernel
let clockOffset = 0;
export function setClockOrigin(kernelTimeOrigin: number) {
  clockOffset = performance.timeOrigin - kernelTimeOrigin;
}

export function now(clockId: number, cpuTimeStart: bigint): bigint {
  switch (clockId) {
    case constants.WASI_CLOCK_MONOTONIC:
      return msToNs(performance.now() + clockOffset);
    case constants.WASI_CLOCK_REALTIME:
      return msToNs(Date.now());
    case constants.WASI_CLOCK_PROCESS_CPUTIME_ID:
    case constants.WASI_CLOCK_THREAD_CPUTIME_ID:
      return msToNs(performance.now()) - cpuTimeStart;
    default:
      // TODO: that a temporary fix as we get clockId = 10^9
      return msToNs(performance.now()) - cpuTimeStart;
  }
}

// Encode a string from an argument or a variable. Lone surrogates from U+DC80 to
// U+DCFF stand for bytes that are not valid UTF-8, like in Python.
export function encodeBytes(text: string): Uint8Array {
  const encoder = new TextEncoder();
  const parts = text
    .split(/(?<![\uD800-\uDBFF])([\uDC80-\uDCFF])/)
    .map((part, i) =>
      i % 2 === 1
        ? Uint8Array.of(part.charCodeAt(0) & 0xff)
        : encoder.encode(part)
    );
  if (parts.length === 1) return parts[0];

  const result = new Uint8Array(
    parts.reduce((size, { byteLength }) => size + byteLength, 0)
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export function basename(path: string): string {
  if (path.length === 0) return "";
  if (path == "/") {
    return "/";
  }
  return path.slice(path.lastIndexOf("/") + 1);
}

export function dirname(path: string): string {
  if (path.length === 0) return "";
  let last_index = path.lastIndexOf("/");
  if (last_index < 1) {
    last_index++;
  }
  return path.slice(0, last_index);
}

// These constants are compliant with the following
// description of ioctl magic number:
// https://docs.kernel.org/userspace-api/ioctl/ioctl-decoding.html
const IOCTL_RW_MASK = 0xc0000000n;
const IOCTL_RW_OFFSET = 30n;

const IOCTL_SIZE_MASK = 0x3fff0000n;
const IOCTL_SIZE_OFFSET = 16n;

const IOCTL_DRIVER_MASK = 0x0000ff00n;
const IOCTL_DRIVER_OFFSET = 8n;

const IOCTL_FUNC_MASK = 0x000000ffn;
const IOCTL_FUNC_OFFSET = 0n;

export const enum ioc {
  IO = 0,
  IOW = 1,
  IOR = 2,
  IOWR = 3,
}

export function decodeIoctlRequest(magicNum: bigint): {
  rw: number;
  size: number;
  func: number;
  driver: number;
} {
  return {
    rw: Number((magicNum & IOCTL_RW_MASK) >> IOCTL_RW_OFFSET),
    size: Number((magicNum & IOCTL_SIZE_MASK) >> IOCTL_SIZE_OFFSET),
    func: Number((magicNum & IOCTL_FUNC_MASK) >> IOCTL_FUNC_OFFSET),
    driver: Number((magicNum & IOCTL_DRIVER_MASK) >> IOCTL_DRIVER_OFFSET),
  };
}

export function encodeIoctlRequest(
  rw: number,
  size: number,
  func: number,
  driver: number
): bigint {
  const rw_shifted = BigInt(rw) << IOCTL_RW_OFFSET;
  const size_shifted = BigInt(size) << IOCTL_SIZE_OFFSET;
  const func_shifted = BigInt(func) << IOCTL_FUNC_OFFSET;
  const driver_shifted = BigInt(driver) << IOCTL_DRIVER_OFFSET;

  if (
    (rw_shifted & IOCTL_RW_MASK) != rw_shifted ||
    (size_shifted & IOCTL_SIZE_MASK) != size_shifted ||
    (func_shifted & IOCTL_FUNC_MASK) != func_shifted ||
    (driver_shifted & IOCTL_DRIVER_MASK) != driver_shifted
  )
    return -1n;

  return rw_shifted | size_shifted | func_shifted | driver_shifted;
}

export function stringToBool(str: string): boolean {
  switch (str.toLowerCase().trim()) {
    case "yes":
    case "on":
    case "true":
      return true;
    case "no":
    case "off":
    case "false":
      return false;
    default:
      return undefined;
  }
}

export function formatKernelLog(msg: string): string {
  const time = String((performance.now() / 1000).toFixed(6)).padStart(12, " ");
  return `[${time}] ${msg}`;
}

export function readLEB128(bytes: Uint8Array, offset: number = 0) {
  let result = 0;
  let shift = 0;
  let bytesRead = 0;
  let byte;

  do {
    byte = bytes[offset + bytesRead];
    result |= (byte & 0x7f) << shift;
    shift += 7;
    bytesRead++;
  } while (byte >= 0x80);

  return { value: result, bytesRead };
}
