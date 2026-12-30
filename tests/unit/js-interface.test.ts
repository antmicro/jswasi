import { describe, test, expect, beforeEach, jest } from "@jest/globals";
import { JsInterface, createStdioFifos, success } from "../../src/js-interface";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import * as constants from "../../src/constants";

describe("JsInterface", () => {
  let jsInterface: JsInterface;
  let tfs: TopLevelFs;

  beforeEach(async () => {
    jsInterface = new JsInterface();
    tfs = new TopLevelFs();
    const vfs = new VirtualFilesystem();
    await vfs.initialize({});
    await tfs.addMountFs("/", vfs);
    await tfs.createDir("/dev");
    await tfs.open("/dev/initr.kfifo", 0, constants.WASI_O_CREAT);
    await tfs.open("/dev/initw.kfifo", 0, constants.WASI_O_CREAT);
    await jsInterface.initialize(tfs);
  });

  describe("initialize", () => {
    test("should return failure if FIFOs do not exist", async () => {
      const freshJsInterface = new JsInterface();
      const freshTfs = new TopLevelFs();
      const vfs = new VirtualFilesystem();
      await vfs.initialize({});
      await freshTfs.addMountFs("/", vfs);

      const result = await freshJsInterface.initialize(freshTfs);
      expect(result).toMatchObject({
        ok: false,
      });
    });

    test("should initialize successfully when FIFOs exist", async () => {
      const freshJsInterface = new JsInterface();
      const result = await freshJsInterface.initialize(tfs);
      expect(result).toEqual(success(undefined));
    });
  });

  describe("createTextFile", () => {
    test("should successfully create a text file with content", async () => {
      const path = "/hello.txt";
      const content = "Hello World!";

      const result = await jsInterface.createTextFile(path, content);
      expect(result).toEqual(success(undefined));

      const openRes = await tfs.open(path);
      expect(openRes.err).toBe(constants.WASI_ESUCCESS);

      const readRes = await openRes.desc.read_str();
      expect(readRes.err).toBe(constants.WASI_ESUCCESS);
      expect(readRes.content).toBe(content);

      await openRes.desc.close();
    });

    test("should successfully create an empty text file", async () => {
      const path = "/empty.txt";
      const content = "";

      const result = await jsInterface.createTextFile(path, content);
      expect(result).toEqual(success(undefined));

      const openRes = await tfs.open(path);
      expect(openRes.err).toBe(constants.WASI_ESUCCESS);

      const readRes = await openRes.desc.read_str();
      expect(readRes.err).toBe(constants.WASI_ESUCCESS);
      expect(readRes.content).toBe("");

      await openRes.desc.close();
    });

    test("should overwrite an existing file when called again", async () => {
      const path = "/file.txt";
      await jsInterface.createTextFile(path, "Initial content");

      const newContent = "Updated content";
      const result = await jsInterface.createTextFile(path, newContent);
      expect(result).toEqual(success(undefined));

      const openRes = await tfs.open(path);
      expect(openRes.err).toBe(constants.WASI_ESUCCESS);

      const readRes = await openRes.desc.read_str();
      expect(readRes.err).toBe(constants.WASI_ESUCCESS);
      expect(readRes.content).toBe(newContent);

      await openRes.desc.close();
    });

    test("should create text files in nested directories", async () => {
      await tfs.createDir("/nested");
      await tfs.createDir("/nested/dir");

      const path = "/nested/dir/test.json";
      const content = JSON.stringify({ key: "value", number: 42 });

      const result = await jsInterface.createTextFile(path, content);
      expect(result).toEqual(success(undefined));

      const openRes = await tfs.open(path);
      expect(openRes.err).toBe(constants.WASI_ESUCCESS);

      const readRes = await openRes.desc.read_str();
      expect(readRes.err).toBe(constants.WASI_ESUCCESS);
      expect(readRes.content).toBe(content);

      await openRes.desc.close();
    });

    test("should fail if path is a directory", async () => {
      const dirPath = "/testdir";
      await tfs.createDir(dirPath);

      const result = await jsInterface.createTextFile(dirPath, "content");
      expect(result).toMatchObject({
        ok: false,
        error: { code: constants.WASI_EISDIR },
      });
    });

    test("should create parent directories and add multiple files", async () => {
      const file1 = "/auto/nested/file1.txt";
      const file2 = "/auto/nested/file2.txt";

      expect(await jsInterface.createTextFile(file1, "content1")).toEqual(success(undefined));
      expect(await jsInterface.createTextFile(file2, "content2")).toEqual(success(undefined));

      const res1 = await tfs.open(file1);
      expect(res1.err).toBe(constants.WASI_ESUCCESS);
      expect(await res1.desc.read_str()).toEqual({ err: constants.WASI_ESUCCESS, content: "content1" });
      await res1.desc.close();

      const res2 = await tfs.open(file2);
      expect(res2.err).toBe(constants.WASI_ESUCCESS);
      expect(await res2.desc.read_str()).toEqual({ err: constants.WASI_ESUCCESS, content: "content2" });
      await res2.desc.close();
    });
  });

  describe("spawn and startTerminalProcess", () => {
    test("spawn should send operation payload and open stdio descriptors", async () => {
      const fifor = (jsInterface as any).fifor;
      jest.spyOn(fifor, "read").mockResolvedValueOnce({
        err: constants.WASI_ESUCCESS,
        buffer: new TextEncoder().encode("1 42").buffer as ArrayBuffer,
      });

      await tfs.open("/dev/spawn_stdin.1", 0, constants.WASI_O_CREAT);
      await tfs.open("/dev/spawn_stdout.1", 0, constants.WASI_O_CREAT);
      await tfs.open("/dev/spawn_stderr.1", 0, constants.WASI_O_CREAT);

      const res = await jsInterface.spawn("ls", ["-la"], { PATH: "/bin" });
      expect(res).toMatchObject({
        ok: true,
        value: {
          pid: 42,
          stdin: expect.anything(),
          stdout: expect.anything(),
          stderr: expect.anything(),
        },
      });
    });

    test("spawn should fail if fifo read fails", async () => {
      const fifor = (jsInterface as any).fifor;
      jest.spyOn(fifor, "read").mockResolvedValueOnce({
        err: constants.WASI_EIO,
        buffer: undefined as any,
      });

      const res = await jsInterface.spawn("cmd", []);
      expect(res).toMatchObject({
        ok: false,
        error: { code: constants.WASI_EIO },
      });
    });

    test("startTerminalProcess should return PID", async () => {
      jest.spyOn(tfs, "mknodat").mockResolvedValueOnce(constants.WASI_ESUCCESS);

      const fifor = (jsInterface as any).fifor;
      jest.spyOn(fifor, "read").mockResolvedValueOnce({
        err: constants.WASI_ESUCCESS,
        buffer: new TextEncoder().encode("1 43").buffer as ArrayBuffer,
      });

      const res = await jsInterface.startTerminalProcess("sh", [], 0);
      expect(res).toMatchObject({
        ok: true,
        value: 43,
      });
    });
  });

  describe("fileExists", () => {
    test("should return success(true) if file exists", async () => {
      await jsInterface.createTextFile("/exists.txt", "content");
      const result = await jsInterface.fileExists("/exists.txt");
      expect(result).toEqual(success(true));
    });

    test("should return success(true) if directory exists", async () => {
      await jsInterface.createDirectory("/test_directory");
      const result = await jsInterface.fileExists("/test_directory");
      expect(result).toEqual(success(true));
    });

    test("should return success(false) if file does not exist", async () => {
      const result = await jsInterface.fileExists("/nonexistent.txt");
      expect(result).toEqual(success(false));
    });

    test("should return success(false) if parent path is a file", async () => {
      await jsInterface.createTextFile("/somefile", "content");
      const result = await jsInterface.fileExists("/somefile/subfile");
      expect(result).toEqual(success(false));
    });
  });

  describe("createDirectory", () => {
    test("should successfully create a directory", async () => {
      const dirPath = "/new_directory";
      const result = await jsInterface.createDirectory(dirPath);
      expect(result).toEqual(success(true));

      const openRes = await tfs.open(dirPath);
      expect(openRes.err).toBe(constants.WASI_ESUCCESS);
      expect(openRes.desc.getFdstat().fs_filetype).toBe(constants.WASI_FILETYPE_DIRECTORY);
    });

    test("should return success(false) if directory already exists", async () => {
      const dirPath = "/existing_dir";
      await jsInterface.createDirectory(dirPath);

      const res = await jsInterface.createDirectory(dirPath);
      expect(res).toEqual(success(false));
    });

    test("should successfully create deeply nested subdirectories", async () => {
      const nestedPath = "/a/b/c/d";
      const result = await jsInterface.createDirectory(nestedPath);
      expect(result).toEqual(success(true));

      for (const checkPath of ["/a", "/a/b", "/a/b/c", "/a/b/c/d"]) {
        const res = await tfs.open(checkPath);
        expect(res.err).toBe(constants.WASI_ESUCCESS);
        expect(res.desc.getFdstat().fs_filetype).toBe(constants.WASI_FILETYPE_DIRECTORY);
        await res.desc.close();
      }
    });

    test("should create subdirectories when intermediate parent directories already exist", async () => {
      await jsInterface.createDirectory("/parent/sub1");
      const result = await jsInterface.createDirectory("/parent/sub1/sub2/target");
      expect(result).toEqual(success(true));

      const res = await tfs.open("/parent/sub1/sub2/target");
      expect(res.err).toBe(constants.WASI_ESUCCESS);
      expect(res.desc.getFdstat().fs_filetype).toBe(constants.WASI_FILETYPE_DIRECTORY);
      await res.desc.close();
    });

    test("should return success(false) if final target directory already exists in a nested path", async () => {
      await jsInterface.createDirectory("/parent/target");
      const result = await jsInterface.createDirectory("/parent/target");
      expect(result).toEqual(success(false));
    });

    test("should return success(false) when called on root or empty path", async () => {
      expect(await jsInterface.createDirectory("/")).toEqual(success(false));
      expect(await jsInterface.createDirectory("")).toEqual(success(false));
    });

    test("should create directory when one of the path components is a symlink to a directory", async () => {
      await jsInterface.createDirectory("/a");
      await tfs.addSymlink("/", "/a/b");

      const result = await jsInterface.createDirectory("/a/b/c/d");
      expect(result).toEqual(success(true));

      for (const checkPath of ["/c", "/c/d"]) {
        const res = await tfs.open(checkPath);
        expect(res.err).toBe(constants.WASI_ESUCCESS);
        expect(res.desc.getFdstat().fs_filetype).toBe(constants.WASI_FILETYPE_DIRECTORY);
        await res.desc.close();
      }

      const resSymlink = await tfs.open(
        "/a/b/c/d",
        constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW
      );
      expect(resSymlink.err).toBe(constants.WASI_ESUCCESS);
      expect(resSymlink.desc.getFdstat().fs_filetype).toBe(constants.WASI_FILETYPE_DIRECTORY);
      await resSymlink.desc.close();
    });

    test("should return success(false) when final component is an existing symlink", async () => {
      await jsInterface.createDirectory("/dir");
      await tfs.addSymlink("/dir", "/symlink_target");

      const result = await jsInterface.createDirectory("/symlink_target");
      expect(result).toEqual(success(false));
    });

    test("should fail when path prefix contains a broken symlink", async () => {
      await tfs.addSymlink("/non_existent", "/broken_link");

      const result = await jsInterface.createDirectory("/broken_link/subdir");
      expect(result).toMatchObject({
        ok: false,
        error: { code: constants.WASI_ENOENT },
      });
    });

    test("should fail with ENOTDIR when path prefix contains a symlink to a regular file", async () => {
      await jsInterface.createTextFile("/file.txt", "hello");
      await tfs.addSymlink("/file.txt", "/file_link");

      const result = await jsInterface.createDirectory("/file_link/subdir");
      expect(result).toMatchObject({
        ok: false,
        error: { code: constants.WASI_ENOTDIR },
      });
    });

    test("should fail with ELOOP when path prefix contains a symlink loop", async () => {
      await tfs.addSymlink("/loop1", "/loop2");
      await tfs.addSymlink("/loop2", "/loop1");

      const result = await jsInterface.createDirectory("/loop1/subdir");
      expect(result).toMatchObject({
        ok: false,
        error: { code: constants.WASI_ELOOP },
      });
    });
  });
});

describe("createStdioFifos", () => {
  const PREFIX = "/dev/init";
  const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
  const decode = (buffer: ArrayBuffer) => new TextDecoder().decode(buffer);

  let tfs: TopLevelFs;

  beforeEach(async () => {
    tfs = new TopLevelFs();
    const vfs = new VirtualFilesystem();
    await vfs.initialize({});
    await tfs.addMountFs("/", vfs);
    await tfs.createDir("/dev");
    await tfs.addMountFs("/dev", await createDeviceFilesystem(new DriverManager(), undefined));
  });

  async function create() {
    const result = await createStdioFifos(tfs, PREFIX);
    if (!result.ok) throw new Error("Could not create fifos");
    return result.value;
  }

  test("should connect both ends of each fifo", async () => {
    const { process, kernel } = await create();

    await kernel.stdin.write(encode("in"));
    await process[1].write(encode("out"));
    await process[2].write(encode("err"));

    expect(decode((await process[0].read(16)).buffer)).toBe("in");
    expect(decode((await kernel.stdout.read(16)).buffer)).toBe("out");
    expect(decode((await kernel.stderr.read(16)).buffer)).toBe("err");
  });

  test("should report end of file when the other end is closed", async () => {
    const { process, kernel } = await create();

    await kernel.stdin.close();
    expect((await process[0].read(16)).buffer.byteLength).toBe(0);

    await process[1].write(encode("last"));
    await process[1].close();
    expect(decode((await kernel.stdout.read(16)).buffer)).toBe("last");
    expect((await kernel.stdout.read(16)).buffer.byteLength).toBe(0);
  });

  test("should not let the userspace open the kernel ends", async () => {
    await create();
    const open = (name: string, rights: bigint) =>
      tfs.open(`${PREFIX}_${name}`, 0, 0, 0, rights, rights, 1);

    expect((await open("stdin", constants.WASI_EXT_RIGHTS_STDOUT)).err).toBe(constants.WASI_EACCES);
    expect((await open("stdout", constants.WASI_EXT_RIGHTS_STDIN)).err).toBe(constants.WASI_EACCES);
    expect((await open("stderr", constants.WASI_EXT_RIGHTS_STDIN)).err).toBe(constants.WASI_EACCES);
  });

  test("should fail if the fifos already exist", async () => {
    await create();
    expect(await createStdioFifos(tfs, PREFIX)).toMatchObject({
      ok: false,
      error: { code: constants.WASI_EEXIST },
    });
  });
});
