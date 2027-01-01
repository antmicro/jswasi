import * as constants from "../../../constants.js";
// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";
import { Descriptor, Fdflags, Rights, Whence } from "../../filesystem.js";
import { AbstractVirtualDeviceDescriptor } from "./abstract-device-descriptor.js";
import { DeviceFilesystem } from "./device-filesystem.js";
import { DeviceDriver, major } from "./driver-manager.js";

// Numbers of ioctl requests are the same as in Linux, but libraries have to add
// the direction and the size of data
const enum request {
  FBIOGET_VSCREENINFO = 0x00,
  FBIOPUT_VSCREENINFO = 0x01,
  FBIOGET_FSCREENINFO = 0x02,
  FBIOPAN_DISPLAY = 0x06,
  FBIOBLANK = 0x11,
  FBIO_WAITFORVSYNC = 0x20,
}

const VAR_SCREENINFO_SIZE = 160;
// In 32-bit programs
const FIX_SCREENINFO_SIZE = 68;
const FB_VISUAL_TRUECOLOR = 2;
const BYTES_PER_PIXEL = 4;
// The browser does not refresh hidden pages, but programs should continue
const MAX_REFRESH_INTERVAL = 100;

type Canvas = HTMLCanvasElement | OffscreenCanvas;

// Pixels are in the XRGB8888 format in memory that all processes share: they can
// copy their images to it without a syscall, see framebuffer-mapping.ts
export class Framebuffer {
  public readonly width: number;
  public readonly height: number;
  public readonly buffer: SharedArrayBuffer;
  public readonly bytes: Uint8Array;

  private readonly header: Int32Array;
  private readonly pixels: Uint32Array;
  private readonly image: ImageData;
  private readonly target: Uint32Array;
  private readonly context: CanvasRenderingContext2D;
  private refreshWaiters: (() => void)[] = [];
  private isBlank: boolean = false;
  private drawnChanges: number | undefined = undefined;

  constructor(canvas: Canvas) {
    this.width = canvas.width;
    this.height = canvas.height;
    const size = this.width * this.height * BYTES_PER_PIXEL;
    this.buffer = new SharedArrayBuffer(constants.FRAMEBUFFER_HEADER_SIZE + size);
    this.header = new Int32Array(this.buffer, 0, 1);
    this.bytes = new Uint8Array(this.buffer, constants.FRAMEBUFFER_HEADER_SIZE);
    this.pixels = new Uint32Array(this.buffer, constants.FRAMEBUFFER_HEADER_SIZE);

    this.context = canvas.getContext("2d") as CanvasRenderingContext2D;
    this.image = this.context.createImageData(this.width, this.height);
    this.target = new Uint32Array(this.image.data.buffer);
  }

  // Has to be called for each refresh of the screen
  refresh() {
    const changes = Atomics.load(this.header, constants.FRAMEBUFFER_CHANGES);
    if (changes !== this.drawnChanges) {
      this.drawnChanges = changes;
      this.draw();
    }
    this.refreshWaiters.splice(0).forEach((resolve) => resolve());
  }

  private draw() {
    const { pixels, target } = this;
    if (this.isBlank) target.fill(0xff000000);
    else
      for (let i = 0; i < pixels.length; i++) {
        const color = pixels[i];
        // The canvas needs RGBA
        target[i] =
          0xff000000 |
          ((color & 0xff) << 16) |
          (color & 0xff00) |
          ((color >>> 16) & 0xff);
      }
    this.context.putImageData(this.image, 0, 0);
  }

  write(data: Uint8Array, offset: number) {
    this.bytes.set(data, offset);
    this.changed();
  }

  setBlank(isBlank: boolean) {
    this.isBlank = isBlank;
    this.changed();
  }

  private changed() {
    Atomics.add(this.header, constants.FRAMEBUFFER_CHANGES, 1);
  }

  waitForRefresh(): Promise<void> {
    return new Promise((resolve) => {
      const timeout = setTimeout(resolve, MAX_REFRESH_INTERVAL);
      this.refreshWaiters.push(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  // struct fb_var_screeninfo
  variableInfo(): Uint32Array {
    const info = new Uint32Array(VAR_SCREENINFO_SIZE / 4);
    info.set([
      this.width, this.height, // visible
      this.width, this.height, // virtual
      0, 0, // offset
      BYTES_PER_PIXEL * 8, 0, // bits per pixel, grayscale
      16, 8, 0, // red: offset, length, order of bits
      8, 8, 0, // green
      0, 8, 0, // blue
    ]);
    // The size in millimeters is not known
    info.set([0xffffffff, 0xffffffff], 22);
    return info;
  }

  // struct fb_fix_screeninfo
  fixedInfo(): Uint8Array {
    const info = new Uint8Array(FIX_SCREENINFO_SIZE);
    const view = new DataView(info.buffer);
    info.set(new TextEncoder().encode("jswasi"));
    view.setUint32(20, this.bytes.byteLength, true);
    view.setUint32(32, FB_VISUAL_TRUECOLOR, true);
    view.setUint32(44, this.width * BYTES_PER_PIXEL, true);
    return info;
  }
}

// The device exists only if the page provides a canvas
export class FramebufferDeviceDriver implements DeviceDriver {
  private devfs: DeviceFilesystem;
  public framebuffer: Framebuffer | undefined = undefined;

  async initDriver({ devfs }: { devfs: DeviceFilesystem }): Promise<number> {
    this.devfs = devfs;
    return constants.WASI_ESUCCESS;
  }

  // Processes get the memory when they start, so this has to be called before
  async initDevice({ canvas }: { canvas: Canvas }): Promise<number> {
    if (this.framebuffer !== undefined) return constants.WASI_EBUSY;
    if (canvas.width === 0 || canvas.height === 0) return constants.WASI_EINVAL;

    const framebuffer = new Framebuffer(canvas);
    this.framebuffer = framebuffer;
    const refresh = () => {
      if (this.framebuffer !== framebuffer) return;
      framebuffer.refresh();
      requestAnimationFrame(refresh);
    };
    requestAnimationFrame(refresh);

    return this.devfs.mknodat(undefined, "fb0", vfs.mkDev(major.MAJ_FRAMEBUFFER, 0));
  }

  async teardownDevice(_min: number): Promise<number> {
    if (this.framebuffer === undefined) return constants.WASI_ENODEV;
    this.framebuffer = undefined;
    return this.devfs.unlinkat(undefined, "fb0", false);
  }

  async teardownDriver(): Promise<number> {
    return constants.WASI_ESUCCESS;
  }

  async getDesc(
    _min: number,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev
  ): Promise<{ desc?: Descriptor; err: number }> {
    if (this.framebuffer === undefined) return { err: constants.WASI_ENODEV };
    return {
      err: constants.WASI_ESUCCESS,
      desc: new FramebufferDescriptor(
        fs_flags,
        fs_rights_base,
        fs_rights_inheriting,
        ino,
        this.framebuffer
      ),
    };
  }
}

class FramebufferDescriptor extends AbstractVirtualDeviceDescriptor {
  private cursor: number = 0;

  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    private framebuffer: Framebuffer
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino);
  }

  isatty(): boolean {
    return false;
  }

  override async read(len: number): Promise<{ err: number; buffer: ArrayBuffer }> {
    const result = await this.pread(len, BigInt(this.cursor));
    this.cursor += result.buffer.byteLength;
    return result;
  }

  override async pread(
    len: number,
    pos: bigint
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    const start = Number(pos);
    return {
      err: constants.WASI_ESUCCESS,
      buffer: this.framebuffer.bytes.slice(start, start + len).buffer as any,
    };
  }

  override async arrayBuffer(): Promise<{ err: number; buffer: ArrayBuffer }> {
    return this.pread(this.framebuffer.bytes.byteLength, 0n);
  }

  override async write(
    buffer: ArrayBuffer
  ): Promise<{ err: number; written: bigint }> {
    const result = await this.pwrite(buffer, BigInt(this.cursor));
    this.cursor += Number(result.written);
    return result;
  }

  override async pwrite(
    buffer: ArrayBuffer,
    offset: bigint
  ): Promise<{ err: number; written: bigint }> {
    const space = this.framebuffer.bytes.byteLength - Number(offset);
    if (space <= 0 && buffer.byteLength > 0)
      return { err: constants.WASI_ENOSPC, written: 0n };

    const data = new Uint8Array(buffer, 0, Math.min(space, buffer.byteLength));
    this.framebuffer.write(data, Number(offset));
    return { err: constants.WASI_ESUCCESS, written: BigInt(data.byteLength) };
  }

  override async seek(
    offset: bigint,
    whence: Whence
  ): Promise<{ err: number; offset: bigint }> {
    let position = Number(offset);
    if (whence === constants.WASI_WHENCE_CUR) position += this.cursor;
    else if (whence === constants.WASI_WHENCE_END)
      position += this.framebuffer.bytes.byteLength;
    if (position < 0) return { err: constants.WASI_EINVAL, offset: 0n };

    this.cursor = position;
    return { err: constants.WASI_ESUCCESS, offset: BigInt(position) };
  }

  override async ioctl(command: number, argBuffer: Uint8Array): Promise<number> {
    const set = (data: Uint8Array) => {
      if (argBuffer.byteLength < data.byteLength) return constants.WASI_ENOBUFS;
      argBuffer.set(data);
      return constants.WASI_ESUCCESS;
    };

    switch (command) {
      // The mode is fixed. As in Linux, programs get the mode that is used
      // instead of the one that they asked for.
      case request.FBIOGET_VSCREENINFO:
      case request.FBIOPUT_VSCREENINFO:
        return set(new Uint8Array(this.framebuffer.variableInfo().buffer));
      case request.FBIOGET_FSCREENINFO:
        return set(this.framebuffer.fixedInfo());
      case request.FBIOPAN_DISPLAY: {
        if (argBuffer.byteLength < VAR_SCREENINFO_SIZE) return constants.WASI_ENOBUFS;
        const info = new Uint32Array(argBuffer.slice(0, VAR_SCREENINFO_SIZE).buffer);
        // There is no memory outside of the screen
        return info[4] === 0 && info[5] === 0
          ? constants.WASI_ESUCCESS
          : constants.WASI_EINVAL;
      }
      case request.FBIOBLANK:
        this.framebuffer.setBlank(argBuffer[0] !== 0);
        return constants.WASI_ESUCCESS;
      case request.FBIO_WAITFORVSYNC:
        await this.framebuffer.waitForRefresh();
        return constants.WASI_ESUCCESS;
      default:
        return constants.WASI_ENOTTY;
    }
  }
}
