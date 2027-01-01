import * as constants from "./constants.js";

const REFRESH_INTERVAL = 16;

// Programs draw in a memory mapping of the framebuffer without telling anyone,
// but WebAssembly can not map shared memory into the memory of a program. A
// mapping is an ordinary buffer in the program, and the worker copies it once
// for each refresh of the screen, when the program calls the kernel or waits.
//
// The address is in the state that all threads of the process share.
export class FramebufferMapping {
  private readonly header: Int32Array;
  private readonly target: Uint32Array;
  // Contents of the mapping when it was copied the last time. It shows who changed
  // a pixel, so several processes can draw and see each other's pictures.
  private copied: Uint32Array | undefined = undefined;

  constructor(buffer: SharedArrayBuffer, private state: Int32Array) {
    this.header = new Int32Array(buffer, 0, 2);
    this.target = new Uint32Array(buffer, constants.FRAMEBUFFER_HEADER_SIZE);
  }

  get isMapped(): boolean {
    return Atomics.load(this.state, constants.FRAMEBUFFER_MAPPING_LENGTH) !== 0;
  }

  // Milliseconds until the next copy
  get remainingTime(): number {
    const next = Atomics.load(this.state, constants.FRAMEBUFFER_MAPPING_NEXT_COPY);
    return Math.min((next - Date.now()) | 0, REFRESH_INTERVAL);
  }

  map(memory: ArrayBuffer, address: number, length: number): number {
    if (address % 4 !== 0 || length <= 0 || length > this.target.byteLength)
      return constants.WASI_EINVAL;
    if (this.isMapped) return constants.WASI_EBUSY;

    const words = Math.ceil(length / 4);
    this.copied = this.target.slice(0, words);
    new Uint32Array(memory, address, words).set(this.copied);
    Atomics.store(this.state, constants.FRAMEBUFFER_MAPPING_ADDRESS, address);
    Atomics.store(this.state, constants.FRAMEBUFFER_MAPPING_LENGTH, words);
    return constants.WASI_ESUCCESS;
  }

  // A forked process has a copy of the mapping, its parent shows what is in it
  inherit(memory: ArrayBuffer) {
    const words = Atomics.load(this.state, constants.FRAMEBUFFER_MAPPING_LENGTH);
    if (words !== 0) this.copied = this.source(memory, words).slice();
  }

  private source(memory: ArrayBuffer, words: number): Uint32Array {
    const address = Atomics.load(this.state, constants.FRAMEBUFFER_MAPPING_ADDRESS);
    return new Uint32Array(memory, address >>> 0, words);
  }

  unmap(memory: ArrayBuffer) {
    this.copy(memory);
    Atomics.store(this.state, constants.FRAMEBUFFER_MAPPING_LENGTH, 0);
    this.copied = undefined;
  }

  copy(memory: ArrayBuffer) {
    const words = Atomics.load(this.state, constants.FRAMEBUFFER_MAPPING_LENGTH);
    if (words === 0) return;
    Atomics.store(
      this.state,
      constants.FRAMEBUFFER_MAPPING_NEXT_COPY,
      (Date.now() + REFRESH_INTERVAL) | 0
    );

    // The screen does not show a picture that is not complete
    Atomics.add(this.header, constants.FRAMEBUFFER_COPIES, 1);
    try {
      this.copyPixels(this.source(memory, words), words);
    } finally {
      Atomics.sub(this.header, constants.FRAMEBUFFER_COPIES, 1);
    }
  }

  private copyPixels(source: Uint32Array, words: number) {
    // Another thread made the mapping
    if (this.copied?.length !== words) {
      this.copied = source.slice();
      this.target.set(source);
      this.changed();
      return;
    }

    const { copied, target } = this;
    let isChanged = false;
    for (let i = 0; i < words; i++) {
      const pixel = source[i];
      const old = copied[i];
      if (pixel !== old) {
        copied[i] = pixel;
        target[i] = pixel;
        isChanged = true;
      } else if (target[i] !== old) {
        // Another program or the kernel changed it
        source[i] = copied[i] = target[i];
      }
    }
    if (isChanged) this.changed();
  }

  private changed() {
    Atomics.add(this.header, constants.FRAMEBUFFER_CHANGES, 1);
  }
}
