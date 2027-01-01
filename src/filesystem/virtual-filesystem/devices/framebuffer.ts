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
  FBIOGETCMAP = 0x04,
  FBIOPUTCMAP = 0x05,
  FBIOPAN_DISPLAY = 0x06,
  FBIOBLANK = 0x11,
  FBIO_WAITFORVSYNC = 0x20,
}

const VAR_SCREENINFO_SIZE = 160;
// In 32-bit programs
const FIX_SCREENINFO_SIZE = 68;
const FB_VISUAL_TRUECOLOR = 2;
const FB_VISUAL_PSEUDOCOLOR = 3;
const FB_ACTIVATE_MASK = 15;
const FB_ACTIVATE_NOW = 0;
// Indexes in fb_var_screeninfo
const enum field {
  XRES = 0,
  YRES = 1,
  XRES_VIRTUAL = 2,
  YRES_VIRTUAL = 3,
  XOFFSET = 4,
  YOFFSET = 5,
  BITS_PER_PIXEL = 6,
  RED = 8,
  ACTIVATE = 21,
  HEIGHT = 22,
}
// Offset, length and order of bits for red, green and blue
const FORMATS: Record<number, number[]> = {
  8: [0, 8, 0, 0, 8, 0, 0, 8, 0],
  16: [11, 5, 0, 5, 6, 0, 0, 5, 0],
  32: [16, 8, 0, 8, 8, 0, 0, 8, 0],
};
const COLORS = 256;
// Header of the color map: first color and number of colors. Libraries put the
// colors after it, red, green and blue of 16 bits, because the structure in
// Linux has pointers.
const COLOR_MAP_HEADER_SIZE = 8;
const COLOR_SIZE = 6;
// The largest mode has the size of the canvas and two pages
const PAGES = 2;
// How often a refresh can wait for processes that copy their pictures. After this
// they are ignored, because a process can stop while it copies.
const MAX_SKIPPED = 4;
// The browser does not refresh hidden pages, but programs should continue
const MAX_REFRESH_INTERVAL = 100;

type Canvas = HTMLCanvasElement | OffscreenCanvas;
type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

type Mode = {
  width: number;
  height: number;
  // Programs can draw in the invisible part and show it with FBIOPAN_DISPLAY
  virtualHeight: number;
  bitsPerPixel: number;
};

// Pixels are in memory that all processes share: they can copy their images to it
// without a syscall, see framebuffer-mapping.ts
export class Framebuffer {
  public readonly buffer: SharedArrayBuffer;
  private readonly header: Int32Array;
  private readonly memory: Uint8Array;
  private readonly context: Context;
  // The largest mode
  private readonly width: number;
  private readonly height: number;

  public mode: Mode;
  private firstLine: number = 0;
  // In the RGBA format
  private readonly colors = new Uint32Array(COLORS);

  private image: ImageData;
  // Used to change the size of the picture, undefined if it is not necessary
  private scaler: Context | undefined = undefined;
  private refreshWaiters: (() => void)[] = [];
  private isBlank: boolean = false;
  private drawnChanges: number | undefined = undefined;
  private skipped: number = 0;

  // With a largest size, the canvas gets the size of each mode. Without it, the
  // canvas keeps its size and smaller modes are scaled.
  constructor(
    public readonly canvas: Canvas,
    private readonly maximum?: { width: number; height: number }
  ) {
    const { width, height } = canvas;
    this.width = Math.max(width, maximum?.width ?? 0);
    this.height = Math.max(height, maximum?.height ?? 0);
    this.buffer = new SharedArrayBuffer(
      constants.FRAMEBUFFER_HEADER_SIZE + this.width * this.height * 4 * PAGES
    );
    this.header = new Int32Array(this.buffer, 0, 2);
    this.memory = new Uint8Array(this.buffer, constants.FRAMEBUFFER_HEADER_SIZE);
    this.context = canvas.getContext("2d") as Context;
    this.colors.forEach((_, i) => (this.colors[i] = 0xff000000 | (i * 0x010101)));
    this.setMode({ width, height, virtualHeight: height, bitsPerPixel: 32 });
  }

  static lineLength({ width, bitsPerPixel }: Mode): number {
    return Math.ceil((width * bitsPerPixel) / 32) * 4;
  }

  get lineLength(): number {
    return Framebuffer.lineLength(this.mode);
  }

  // The part of the memory that the mode uses
  get bytes(): Uint8Array {
    return this.memory.subarray(0, this.lineLength * this.mode.virtualHeight);
  }

  private setMode(mode: Mode) {
    const { width, height } = mode;
    this.mode = mode;
    this.firstLine = 0;
    this.memory.fill(0);
    if (this.maximum !== undefined) Object.assign(this.canvas, { width, height });
    this.image = this.context.createImageData(width, height);

    this.scaler = undefined;
    if (width !== this.canvas.width || height !== this.canvas.height) {
      this.scaler = new OffscreenCanvas(width, height).getContext("2d") as Context;
      this.context.imageSmoothingEnabled = false;
      this.context.fillRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.changed();
  }

  restoreMode(mode: Mode) {
    if (JSON.stringify(mode) !== JSON.stringify(this.mode)) this.setMode(mode);
    this.setBlank(false);
  }

  // The pixel at a position in the canvas, both coordinates are between 0 and 1
  pixelAt(x: number, y: number): { x: number; y: number } {
    const { canvas } = this;
    const { width, height } = this.mode;
    const scale = Math.min(canvas.width / width, canvas.height / height);
    const pixel = (position: number, canvasSize: number, size: number) => {
      const start = (canvasSize - size * scale) / 2;
      // Positions are not exact
      const index = Math.floor((position * canvasSize - start) / scale + 1e-6);
      return Math.min(Math.max(index, 0), size - 1);
    };
    return { x: pixel(x, canvas.width, width), y: pixel(y, canvas.height, height) };
  }

  // Has to be called for each refresh of the screen
  refresh() {
    const changes = this.changes;
    if (changes !== this.drawnChanges && this.draw()) this.drawnChanges = changes;
    this.refreshWaiters.splice(0).forEach((resolve) => resolve());
  }

  private get changes(): number {
    return Atomics.load(this.header, constants.FRAMEBUFFER_CHANGES);
  }

  private get isCopied(): boolean {
    return Atomics.load(this.header, constants.FRAMEBUFFER_COPIES) > 0;
  }

  // Returns false if the picture is not complete
  private draw(): boolean {
    const mustDraw = this.skipped === MAX_SKIPPED;
    const { changes, isCopied } = this;
    if (!isCopied || mustDraw) this.convert(new Uint32Array(this.image.data.buffer));
    if ((isCopied || this.isCopied || changes !== this.changes) && !mustDraw) {
      this.skipped++;
      return false;
    }
    // The process does not exist any more
    if (isCopied) Atomics.store(this.header, constants.FRAMEBUFFER_COPIES, 0);
    this.skipped = 0;

    if (this.scaler === undefined) {
      this.context.putImageData(this.image, 0, 0);
      return true;
    }

    this.scaler.putImageData(this.image, 0, 0);
    const { width, height } = this.mode;
    const scale = Math.min(this.canvas.width / width, this.canvas.height / height);
    this.context.drawImage(
      this.scaler.canvas,
      Math.floor((this.canvas.width - width * scale) / 2),
      Math.floor((this.canvas.height - height * scale) / 2),
      Math.floor(width * scale),
      Math.floor(height * scale)
    );
    return true;
  }

  // The canvas needs pixels in the RGBA format
  private convert(target: Uint32Array) {
    if (this.isBlank) {
      target.fill(0xff000000);
      return;
    }

    const { width, height, bitsPerPixel } = this.mode;
    const { lineLength } = this;
    const start = constants.FRAMEBUFFER_HEADER_SIZE + this.firstLine * lineLength;
    if (bitsPerPixel === 32) {
      const pixels = new Uint32Array(this.buffer, start, width * height);
      for (let i = 0; i < pixels.length; i++) {
        const color = pixels[i];
        target[i] =
          0xff000000 |
          ((color & 0xff) << 16) |
          (color & 0xff00) |
          ((color >>> 16) & 0xff);
      }
      return;
    }

    const { colors } = this;
    for (let y = 0, i = 0; y < height; y++) {
      const line = start + y * lineLength;
      if (bitsPerPixel === 8) {
        const pixels = new Uint8Array(this.buffer, line, width);
        for (let x = 0; x < width; x++) target[i++] = colors[pixels[x]];
      } else {
        const pixels = new Uint16Array(this.buffer, line, width);
        for (let x = 0; x < width; x++) {
          const color = pixels[x];
          const [red, green, blue] = [color >> 11, (color >> 5) & 63, color & 31];
          target[i++] =
            0xff000000 |
            (((blue << 3) | (blue >> 2)) << 16) |
            (((green << 2) | (green >> 4)) << 8) |
            ((red << 3) | (red >> 2));
        }
      }
    }
  }

  write(data: Uint8Array, offset: number) {
    this.memory.set(data, offset);
    this.changed();
  }

  setBlank(isBlank: boolean) {
    this.isBlank = isBlank;
    this.changed();
  }

  changed() {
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
  variableInfo(mode: Mode = this.mode, firstLine: number = this.firstLine): Uint32Array {
    const info = new Uint32Array(VAR_SCREENINFO_SIZE / 4);
    info[field.XRES] = info[field.XRES_VIRTUAL] = mode.width;
    info[field.YRES] = mode.height;
    info[field.YRES_VIRTUAL] = mode.virtualHeight;
    info[field.YOFFSET] = firstLine;
    info[field.BITS_PER_PIXEL] = mode.bitsPerPixel;
    info.set(FORMATS[mode.bitsPerPixel], field.RED);
    // The size in millimeters is not known
    info.set([0xffffffff, 0xffffffff], field.HEIGHT);
    return info;
  }

  // Change the mode to the closest one, or only find it if the program asks for
  // that. `info` gets the result.
  setVariableInfo(info: Uint32Array): number {
    const width = info[field.XRES];
    const height = info[field.YRES];
    const bitsPerPixel = [8, 16].find((bits) => info[field.BITS_PER_PIXEL] <= bits) ?? 32;
    if (
      width === 0 ||
      height === 0 ||
      width > this.width ||
      height > this.height
    )
      return constants.WASI_EINVAL;

    const lines = Math.floor(
      this.memory.byteLength /
        Framebuffer.lineLength({ width, height, virtualHeight: height, bitsPerPixel })
    );
    const virtualHeight = Math.min(Math.max(info[field.YRES_VIRTUAL], height), lines);
    const mode = { width, height, virtualHeight, bitsPerPixel };
    const line = Math.min(info[field.YOFFSET], virtualHeight - height);

    if ((info[field.ACTIVATE] & FB_ACTIVATE_MASK) === FB_ACTIVATE_NOW) {
      // Do not remove the picture if nothing changes
      if (JSON.stringify(mode) !== JSON.stringify(this.mode))
        this.setMode(mode);
      this.pan(line);
    }
    info.set(this.variableInfo(mode, line));
    return constants.WASI_ESUCCESS;
  }

  pan(firstLine: number): number {
    if (firstLine + this.mode.height > this.mode.virtualHeight)
      return constants.WASI_EINVAL;
    if (firstLine !== this.firstLine) {
      this.firstLine = firstLine;
      this.changed();
    }
    return constants.WASI_ESUCCESS;
  }

  // struct fb_fix_screeninfo
  fixedInfo(): Uint8Array {
    const info = new Uint8Array(FIX_SCREENINFO_SIZE);
    const view = new DataView(info.buffer);
    info.set(new TextEncoder().encode("jswasi"));
    view.setUint32(20, this.bytes.byteLength, true);
    view.setUint32(
      32,
      this.mode.bitsPerPixel === 8 ? FB_VISUAL_PSEUDOCOLOR : FB_VISUAL_TRUECOLOR,
      true
    );
    view.setUint16(38, 1, true); // ypanstep
    view.setUint32(44, this.lineLength, true);
    return info;
  }

  // Set the first colors of the color map, in the format 0xRRGGBB
  setColors(colors: Uint32Array) {
    colors.forEach((color, i) => {
      this.colors[i] =
        0xff000000 |
        ((color & 0xff) << 16) |
        (color & 0xff00) |
        ((color >> 16) & 0xff);
    });
  }

  // The mode with 8 bits per pixel has a color map
  transferColors(data: Uint8Array, isWrite: boolean): number {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (data.byteLength < COLOR_MAP_HEADER_SIZE) return constants.WASI_ENOBUFS;
    const first = view.getUint32(0, true);
    const count = view.getUint32(4, true);
    if (data.byteLength < COLOR_MAP_HEADER_SIZE + count * COLOR_SIZE)
      return constants.WASI_ENOBUFS;
    if (this.mode.bitsPerPixel !== 8 || first + count > COLORS)
      return constants.WASI_EINVAL;

    const colors = new Uint8Array(this.colors.buffer);
    for (let i = 0; i < count; i++)
      for (let channel = 0; channel < 3; channel++) {
        const position = COLOR_MAP_HEADER_SIZE + i * COLOR_SIZE + channel * 2;
        const index = (first + i) * 4 + channel;
        if (isWrite) colors[index] = view.getUint16(position, true) >> 8;
        else view.setUint16(position, colors[index] * 0x101, true);
      }
    if (isWrite) this.changed();
    return constants.WASI_ESUCCESS;
  }
}

// The device exists only if the page provides a canvas
export class FramebufferDeviceDriver implements DeviceDriver {
  private devfs: DeviceFilesystem;
  public framebuffer: Framebuffer | undefined = undefined;
  // Called before each refresh of the screen, the console draws its text there
  public onRefresh: () => void = () => {};

  async initDriver({ devfs }: { devfs: DeviceFilesystem }): Promise<number> {
    this.devfs = devfs;
    return constants.WASI_ESUCCESS;
  }

  // Processes get the memory when they start, so this has to be called before
  async initDevice({
    canvas,
    maxWidth,
    maxHeight,
  }: {
    canvas: Canvas;
    maxWidth?: number;
    maxHeight?: number;
  }): Promise<number> {
    if (this.framebuffer !== undefined) return constants.WASI_EBUSY;
    if (canvas.width === 0 || canvas.height === 0) return constants.WASI_EINVAL;

    const maximum =
      maxWidth !== undefined && maxHeight !== undefined
        ? { width: maxWidth, height: maxHeight }
        : undefined;
    const framebuffer = new Framebuffer(canvas, maximum);
    this.framebuffer = framebuffer;
    const refresh = () => {
      if (this.framebuffer !== framebuffer) return;
      this.onRefresh();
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
      case request.FBIOGET_VSCREENINFO:
        return set(new Uint8Array(this.framebuffer.variableInfo().buffer));
      case request.FBIOPUT_VSCREENINFO:
      case request.FBIOPAN_DISPLAY: {
        if (argBuffer.byteLength < VAR_SCREENINFO_SIZE) return constants.WASI_ENOBUFS;
        const info = new Uint32Array(VAR_SCREENINFO_SIZE / 4);
        new Uint8Array(info.buffer).set(argBuffer.subarray(0, VAR_SCREENINFO_SIZE));
        if (command === request.FBIOPAN_DISPLAY)
          return this.framebuffer.pan(info[field.YOFFSET]);

        const err = this.framebuffer.setVariableInfo(info);
        return err || set(new Uint8Array(info.buffer));
      }
      case request.FBIOGET_FSCREENINFO:
        return set(this.framebuffer.fixedInfo());
      case request.FBIOGETCMAP:
      case request.FBIOPUTCMAP:
        return this.framebuffer.transferColors(
          argBuffer,
          command === request.FBIOPUTCMAP
        );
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
