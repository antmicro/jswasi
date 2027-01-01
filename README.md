# jswasi

Copyright (c) 2022-2026 [Antmicro](https://www.antmicro.com)

This project is a `wasi` browser runtime that supports [wasi_ext_lib](https://github.com/antmicro/wasi_ext_lib) api.
`JSWASI` is just a _kernel_ -- complete applications that can be served or embedded can be created by providing a root filesystem with `wasm32-wasi` executables and configurations.

# Building

To build the project, you're going to need to have `typescript` installed.
On Debian-like distributions it is as simple as running `apt install node-typescript`.
The project can be built in two modes:

- Standalone mode (default): `make standalone` - build the kernel and provide it with a kernel config and a default index with an in-browser terminal emulator that can be used to interface with the app
- Embed mode: `make embed` - build just the kernel

Both of these commands produce the output in `dist/` directory.

There is also a `MINIFY` variable which can be set to `1` in the `make` invocation to indicate that the runtime should be built into a single `jswasi.js` script.
To build the project this way, you also need to have `esbuild` installed.
On Debian-like distributions you can install it by running `apt install esbuild`.
Note that the minified version of the project is a _script_ rather than a _module_.

The kernel shows its version from `src/VERSION` and the time of the build in the first line of `dmesg` and in `/proc/version`.
For reproducible builds, set `SOURCE_DATE_EPOCH`.

# Running

The project can be run in the standalone mode by serving the `dist/` directory with an HTTP server of your choice.
The default kernel config uses rootfs archives built using [jswasi-rootfs](https://github.com/antmicro/jswasi-rootfs).
This archive contains some essential executables like:

- [wash](https://github.com/antmicro/wash) - shell
- [coreutils](https://github.com/antmicro/coreutils) - basic tools like `ls` or `cat`
- [wasibox](https://github.com/antmicro/wasibox) - basic tools utilizing [wasi_ext_lib](https://github.com/antmicro/wasi_ext_lib), extended WASI standard

as well as some additional programs like:

- [ox](https://github.com/antmicro/ox) - a minimal text editor
- [space-invaders](https://github.com/mia1024/space-invaders/) - a demo terminal space invaders game
- [python](https://github.com/python/cpython) - a Python interpreter (built using [python-wasi](https://github.com/antmicro/python-wasi))

As for the embed mode, the `dist/jswasi.js` module exposes a `Jswasi` object that holds functions that allow to control the kernel:

- `init`: This function starts the runtime and spawns the init system. It optionally accepts a `config` parameter which can be used to provide kernel configuration.
  It also accepts two optional flags, `useServiceWorker` (`true` by default) and `pipeStdio` (`false` by default).
  If `pipeStdio` is set, the function returns an object with `stdin`, `stdout` and `stderr` descriptors connected to the init system.
  This allows to run a single program as the init system and to interact with it from JavaScript, without a terminal device:

  ```js
  const init = await jswasi.init(config, true, true);
  // undefined if init was not started, e.g. when the page is about to be reloaded
  if (init) {
    await init.stdin.write(new TextEncoder().encode("print(6 * 7)\n").buffer);
    const { buffer } = await init.stdout.read(4096); // an empty buffer means end of file
  }
  ```
- `tearDown`: This function accepts one parameter - a print feedback callback. This function can be used to clean all persistent elements of the application without interracting with the kernel in case the kernel enters an unrecoverable state.
- `attachDevice`: Allows to pass an object representing a device to the kernel. This function should be called before calling `init`. Using it to provide devices to a working runtime isn't properly tested and will most likely cause problems.

  The second parameter is the type of the device:
  - `1`: a terminal, `{ terminal }` with an hterm object
  - `6`: a framebuffer, `{ canvas }` with a canvas whose size is the highest resolution. Programs can use it as `/dev/fb0`, like in Linux: `write`, `mmap` and `ioctl`, modes with 8, 16 and 32 bits per pixel, and two pages. The device does not exist if there is no canvas. Smaller modes are scaled to the size of the canvas. With `{ canvas, maxWidth, maxHeight }`, modes can be larger, and the canvas gets the size of each mode.
  - `7`: a keyboard and a mouse, `{ element }` with an element of the page that gets their events. The keyboard works when the element has the focus. Programs can use them like in Linux: `/dev/input/event0` (keyboard), `/dev/input/event1` (mouse), `/dev/input/mice`, and the console `/dev/tty0` and `/dev/tty1`, also with raw keyboard modes. To give movements without limits to a program, for instance to a game, call `requestPointerLock` of the element.

  ```js
  const canvas = document.querySelector("canvas");
  await jswasi.attachDevice({ canvas }, 6);
  await jswasi.attachDevice({ element: canvas }, 7);
  ```

  With both devices, the console shows text on the canvas, so the page does not need hterm: set `console` in the configuration to `/dev/tty1`. It understands the escape sequences of xterm. Text can be pasted with Ctrl-Shift-V, but not copied. Programs can turn it off with `KDSETMODE`, like in Linux.

In the minified mode, the `Jswasi` object is defined as a `window` object property instead.

# Configuration

The kernel supports a basic configuration that allows to configure the root filesystem and the init system:

- `init`: the path of the init system
- `initArgs`: a list of arguments to execute the init system
- `initPid`: PID of the init system, 0 by default. Init systems made for Linux need 1.
- `console`: a device to use as standard input, output and error of the init system, for instance `/dev/ttyH0`, or `/dev/tty1` for text on a canvas. By default, it has to open them on its own.
- `quiet`: if it is `true`, the kernel prints only errors, so the output of the init system comes first. Other messages go to the browser console (as debug messages). Programs can read all messages with `klogctl`, like `dmesg` does.
- `rootfs`: the url of the rootfs archive to use
- `fsType`: the type of the filesystem to mount at `/`
- `opts`: options specific to the chosen filesystem.

An example of such configuration file is avaliable in `src/assets/config.json` in the project source tree.

If the `config` parameter is not given to the `init` function, the configuration is read from the `fsa0/config.json` file in the device filesystem.
If no such file is in this location, the default configuration from `dist/resources/config.json` is going to be saved there.

## Shared memory

Programs can use segments of System V shared memory (`shmget`, `shmat`), up to 128 MB in total.
An attached segment is a copy, because WebAssembly can not map other memory.
The kernel writes its changes to the segment when a process writes to a descriptor, sends a signal, starts a process or ends.
It reads changes of other processes after each syscall.
Shared memory needs a browser with a growable `SharedArrayBuffer`. Without it, `shmget` returns `ENOSYS`.

## Shared libraries

Programs can use shared libraries and `dlopen`, if they were made with `wasi-posix-cc --dynamic` of [wasi_ext_lib](https://github.com/antmicro/wasi_ext_lib).
The root filesystem needs `/usr/lib/ld-jswasi.so`, which has the C library and starts these programs.
The kernel looks for libraries in `LD_LIBRARY_PATH`, `/lib`, `/usr/lib` and `/usr/local/lib`, compiles each one only one time, and shows missing libraries in the kernel log (`dmesg`).
`dlclose` releases libraries, and `fork` works in programs that were made with `wasi-posix-cc --dynamic --fork`.
Each thread has its own instance of each library, so threads of programs with many large libraries start slower and need more memory.

## Filesystems

### Virtual filesystem

Virtual filesystem (`vfs`) contained in memory and is backed by a fork of [js-virtualfs](https://github.com/antmicro/js-virtualfs)
By default, it is mounted on `/tmp`.
Note that currently, this filesystem doesn't work on Firefox.
There is an ongoing effort to fix that.
This filesystem doesn't support any configuration yet.

### Fsa filesystem

Fsa filesystem (`fsa`) is backed by the [Filesystem API](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API) and is persistent.
The default kernel configuration mounts this filesystem type on `/`.
The following options are available:

- `name`: Label of the filesystem _partition_. For instance, this could be `fsa0` for the partition that holds the kernel config. The default label of the root partition is `fsa1`.
- `keepMetadata`: Filesystem metadata is kept in [IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API).
  This option disables saving metadata.
  It is useful for mounting local directories in `jswasi` and for mounting corrupted filesystems for recovery purposes.
- `prompt`: Setting this to `true` makes the kernel open a directory picker which allows to choose a local directory to mount.
- `create`: Creates a directory for the partition label if it doesn't exist.

In order to mount a local directory, you can use `mount -tfsa -oprompt=true /mnt` to open a directory picker and chose a directory to mount at `/mnt`.

### Device filesystem

Device filesystem (`devfs`) is an extension of the virtual filesystem and supports character devices.
This filesystem doesn't support any configuration options yet.
It is mounted on `/dev` by default and contains 4 character devices: `null`, `zero`, `urandom` and `ttyH0`.
The first three devices work similarly to it's Linux counterparts.
The last one, `ttyH0`, is an interface to the `hterm` object (the one passed to the `init` function), it can be used to interact with it.
Once attaching multiple terminals to the same kernel is implemented, each of them is going to have it's device analoguous to this one.
This filesystem is rather limited and should not be used in the kernel configuration.

### Proc filesystem

Proc filesystem is now an read only interface to internal kernel structures used for managing processes.
This filesystem doesn't support any configuration options.
It is mounted on `/proc` by default and supports process directories and the `mountinfo` special file.
Programs with `wasi_posix` open `linux_mountinfo` instead, which has the format of Linux.
After `exec`, the list of processes has only the new program, but the old number also leads to its directory.
Programs can watch files and directories with `inotify`.
For now, it doesn't expose much information.
More special files are going to be implemented soon.
This filesystem is read-only and it's usage is rather limited and cannot be mounted manually.

All of these filesystems, except for proc filesystem, can be mounted using the `mount` syscall or `wasibox` applet with the same name.

# Testing

This repository contains two sets of tests: unit tests and syscalls tests.
The first set can be run using `make test` command and it tests the integrity of the internal kernel structures.
Note that `nodejs` (preferably `v18`) is required in order to run the unit tests.
The latter is an userspace rust program that invokes raw syscalls to check whether the kernel responds to them correctly.
Note that for syscalls tests executable to work properly, it needs to be compiled with a custom rust toolchain that implements `canonicalize`.
For instructions on how to build such toolchain, see [wasi_ext_lib](https://github.com/antmicro/wasi_ext_lib#build).
These tests can be ran by using the executable as an init system to the kernel or by just executing it using a shell.
