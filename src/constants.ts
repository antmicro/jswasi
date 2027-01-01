/*

This project is based from the Node implementation made by Gus Caplan
https://github.com/devsnek/node-wasi
However, JavaScript WASI is focused on:
 * Bringing WASI to the Browsers
 * Make easy to plug different filesystems
 * Provide a type-safe api using Typescript

Copyright 2019 Gus Caplan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.

 */
export const EXIT_SUCCESS = 0;
export const EXIT_FAILURE = 1;
export const EXIT_CMD_NOT_FOUND = 127;
export const EXIT_INTERRUPTED = 130;

export const WASI_ESUCCESS = 0;
export const WASI_E2BIG = 1;
export const WASI_EACCES = 2;
export const WASI_EADDRINUSE = 3;
export const WASI_EADDRNOTAVAIL = 4;
export const WASI_EAFNOSUPPORT = 5;
export const WASI_EAGAIN = 6;
export const WASI_EALREADY = 7;
export const WASI_EBADF = 8;
export const WASI_EBADMSG = 9;
export const WASI_EBUSY = 10;
export const WASI_ECANCELED = 11;
export const WASI_ECHILD = 12;
export const WASI_ECONNABORTED = 13;
export const WASI_ECONNREFUSED = 14;
export const WASI_ECONNRESET = 15;
export const WASI_EDEADLK = 16;
export const WASI_EDESTADDRREQ = 17;
export const WASI_EDOM = 18;
export const WASI_EDQUOT = 19;
export const WASI_EEXIST = 20;
export const WASI_EFAULT = 21;
export const WASI_EFBIG = 22;
export const WASI_EHOSTUNREACH = 23;
export const WASI_EIDRM = 24;
export const WASI_EILSEQ = 25;
export const WASI_EINPROGRESS = 26;
export const WASI_EINTR = 27;
export const WASI_EINVAL = 28;
export const WASI_EIO = 29;
export const WASI_EISCONN = 30;
export const WASI_EISDIR = 31;
export const WASI_ELOOP = 32;
export const WASI_EMFILE = 33;
export const WASI_EMLINK = 34;
export const WASI_EMSGSIZE = 35;
export const WASI_EMULTIHOP = 36;
export const WASI_ENAMETOOLONG = 37;
export const WASI_ENETDOWN = 38;
export const WASI_ENETRESET = 39;
export const WASI_ENETUNREACH = 40;
export const WASI_ENFILE = 41;
export const WASI_ENOBUFS = 42;
export const WASI_ENODEV = 43;
export const WASI_ENOENT = 44;
export const WASI_ENOEXEC = 45;
export const WASI_ENOLCK = 46;
export const WASI_ENOLINK = 47;
export const WASI_ENOMEM = 48;
export const WASI_ENOMSG = 49;
export const WASI_ENOPROTOOPT = 50;
export const WASI_ENOSPC = 51;
export const WASI_ENOSYS = 52;
export const WASI_ENOTCONN = 53;
export const WASI_ENOTDIR = 54;
export const WASI_ENOTEMPTY = 55;
export const WASI_ENOTRECOVERABLE = 56;
export const WASI_ENOTSOCK = 57;
export const WASI_ENOTSUP = 58;
export const WASI_ENOTTY = 59;
export const WASI_ENXIO = 60;
export const WASI_EOVERFLOW = 61;
export const WASI_EOWNERDEAD = 62;
export const WASI_EPERM = 63;
export const WASI_EPIPE = 64;
export const WASI_EPROTO = 65;
export const WASI_EPROTONOSUPPORT = 66;
export const WASI_EPROTOTYPE = 67;
export const WASI_ERANGE = 68;
export const WASI_EROFS = 69;
export const WASI_ESPIPE = 70;
export const WASI_ESRCH = 71;
export const WASI_ESTALE = 72;
export const WASI_ETIMEDOUT = 73;
export const WASI_ETXTBSY = 74;
export const WASI_EXDEV = 75;
export const WASI_ENOTCAPABLE = 76;

// Signal numbers used by wasi-libc, they are the same as in Linux
export const WASI_SIGHUP = 1;
export const WASI_SIGINT = 2;
export const WASI_SIGQUIT = 3;
export const WASI_SIGILL = 4;
export const WASI_SIGTRAP = 5;
export const WASI_SIGABRT = 6;
export const WASI_SIGBUS = 7;
export const WASI_SIGFPE = 8;
export const WASI_SIGKILL = 9;
export const WASI_SIGUSR1 = 10;
export const WASI_SIGSEGV = 11;
export const WASI_SIGUSR2 = 12;
export const WASI_SIGPIPE = 13;
export const WASI_SIGALRM = 14;
export const WASI_SIGTERM = 15;
export const WASI_SIGCHLD = 17;
export const WASI_SIGCONT = 18;
export const WASI_SIGSTOP = 19;
export const WASI_SIGTSTP = 20;
export const WASI_SIGTTIN = 21;
export const WASI_SIGTTOU = 22;
export const WASI_SIGURG = 23;
export const WASI_SIGWINCH = 28;
export const WASI_SIGNAL_MAX = 31;
export const WASI_SIGVTALRM = 22;
export const WASI_SIGXCPU = 23;
export const WASI_SIGXFSZ = 24;

// Fields of the memory with signals that a process shares with the kernel
export const SIGNAL_STATE_PENDING = 0;
export const SIGNAL_STATE_STOPPED = 1; // the process waits as long as it is 1
export const PROCESS_STATE_MEMORY = 2; // in pages
export const PROCESS_STATE_TERMINATED = 3; // the worker has to stop
// Memory of the process that is copied to the framebuffer, the length is in words
// of 4 bytes and 0 if there is no mapping
export const FRAMEBUFFER_MAPPING_ADDRESS = 4;
export const FRAMEBUFFER_MAPPING_LENGTH = 5;
export const FRAMEBUFFER_MAPPING_NEXT_COPY = 6; // lower bits of Date.now()
export const SIGNAL_STATE_SIZE = 7;

// Fields of the memory with the waiting time of a thread. The kernel can not see
// that a thread waits for a lock, so the thread writes it there.
export const WAIT_STATE_TIME = 0; // of completed waiting, in milliseconds
export const WAIT_STATE_SINCE = 1; // lower bits of Date.now(), 0 if it does not wait
export const WAIT_STATE_SIZE = 2;

// Memory of the framebuffer: the header and pixels
export const FRAMEBUFFER_CHANGES = 0; // increases with each change of pixels
export const FRAMEBUFFER_COPIES = 1; // number of processes that copy pixels now
export const FRAMEBUFFER_HEADER_SIZE = 64; // in bytes

// The header of a segment of shared memory has a number that increases with each
// change
export const SHARED_MEMORY_HEADER_SIZE = 64; // in bytes
export const SHARED_MEMORY_REMOVED = 0o1000; // SHM_DEST in Linux

export const WASM_PAGE_SIZE = 65536;

export const WASI_FILETYPE_UNKNOWN = 0;
export const WASI_FILETYPE_BLOCK_DEVICE = 1;
export const WASI_FILETYPE_CHARACTER_DEVICE = 2;
export const WASI_FILETYPE_DIRECTORY = 3;
export const WASI_FILETYPE_REGULAR_FILE = 4;
export const WASI_FILETYPE_SOCKET_DGRAM = 5;
export const WASI_FILETYPE_SOCKET_STREAM = 6;
export const WASI_FILETYPE_SYMBOLIC_LINK = 7;

export const WASI_STD_FDFLAG_MASK = 0x001f;
export const WASI_FDFLAG_APPEND = 0x0001;
export const WASI_FDFLAG_DSYNC = 0x0002;
export const WASI_FDFLAG_NONBLOCK = 0x0004;
export const WASI_FDFLAG_RSYNC = 0x0008;
export const WASI_FDFLAG_SYNC = 0x0010;

export const WASI_EXT_FDFLAG_CTRL_BIT = 0x0020;
export const WASI_EXT_FDFLAG_MASK = 0xffc0;
export const WASI_EXT_FDFLAG_CLOEXEC = 0x0040;

export const WASI_LOOKUPFLAGS_SYMLINK_FOLLOW = 0x0001;

export const WASI_RIGHT_FD_DATASYNC = BigInt(0x0000000000000001);
export const WASI_RIGHT_FD_READ = BigInt(0x0000000000000002);
export const WASI_RIGHT_FD_SEEK = BigInt(0x0000000000000004);
export const WASI_RIGHT_FD_FDSTAT_SET_FLAGS = BigInt(0x0000000000000008);
export const WASI_RIGHT_FD_SYNC = BigInt(0x0000000000000010);
export const WASI_RIGHT_FD_TELL = BigInt(0x0000000000000020);
export const WASI_RIGHT_FD_WRITE = BigInt(0x0000000000000040);
export const WASI_RIGHT_FD_ADVISE = BigInt(0x0000000000000080);
export const WASI_RIGHT_FD_ALLOCATE = BigInt(0x0000000000000100);
export const WASI_RIGHT_PATH_CREATE_DIRECTORY = BigInt(0x0000000000000200);
export const WASI_RIGHT_PATH_CREATE_FILE = BigInt(0x0000000000000400);
export const WASI_RIGHT_PATH_LINK_SOURCE = BigInt(0x0000000000000800);
export const WASI_RIGHT_PATH_LINK_TARGET = BigInt(0x0000000000001000);
export const WASI_RIGHT_PATH_OPEN = BigInt(0x0000000000002000);
export const WASI_RIGHT_FD_READDIR = BigInt(0x0000000000004000);
export const WASI_RIGHT_PATH_READLINK = BigInt(0x0000000000008000);
export const WASI_RIGHT_PATH_RENAME_SOURCE = BigInt(0x0000000000010000);
export const WASI_RIGHT_PATH_RENAME_TARGET = BigInt(0x0000000000020000);
export const WASI_RIGHT_PATH_FILESTAT_GET = BigInt(0x0000000000040000);
export const WASI_RIGHT_PATH_FILESTAT_SET_SIZE = BigInt(0x0000000000080000);
export const WASI_RIGHT_PATH_FILESTAT_SET_TIMES = BigInt(0x0000000000100000);
export const WASI_RIGHT_FD_FILESTAT_GET = BigInt(0x0000000000200000);
export const WASI_RIGHT_FD_FILESTAT_SET_SIZE = BigInt(0x0000000000400000);
export const WASI_RIGHT_FD_FILESTAT_SET_TIMES = BigInt(0x0000000000800000);
export const WASI_RIGHT_PATH_SYMLINK = BigInt(0x0000000001000000);
export const WASI_RIGHT_PATH_REMOVE_DIRECTORY = BigInt(0x0000000002000000);
export const WASI_RIGHT_PATH_UNLINK_FILE = BigInt(0x0000000004000000);
export const WASI_RIGHT_POLL_FD_READWRITE = BigInt(0x0000000008000000);
export const WASI_RIGHT_SOCK_SHUTDOWN = BigInt(0x0000000010000000);

export const WASI_RIGHTS_ALL = BigInt(0x1fff_ffff);
export const WASI_EXT_RIGHTS_STDIN =
  WASI_RIGHT_FD_DATASYNC |
  WASI_RIGHT_FD_READ |
  WASI_RIGHT_FD_SYNC |
  WASI_RIGHT_FD_ADVISE |
  WASI_RIGHT_FD_FILESTAT_GET |
  WASI_RIGHT_POLL_FD_READWRITE;
export const WASI_EXT_RIGHTS_STDOUT =
  WASI_RIGHT_FD_DATASYNC |
  WASI_RIGHT_FD_WRITE |
  WASI_RIGHT_FD_SYNC |
  WASI_RIGHT_FD_ADVISE |
  WASI_RIGHT_FD_FILESTAT_GET |
  WASI_RIGHT_POLL_FD_READWRITE;
export const WASI_EXT_RIGHTS_STDERR = WASI_EXT_RIGHTS_STDOUT;

export const WASI_CLOCK_REALTIME = 0;
export const WASI_CLOCK_MONOTONIC = 1;
export const WASI_CLOCK_PROCESS_CPUTIME_ID = 2;
export const WASI_CLOCK_THREAD_CPUTIME_ID = 3;

export const WASI_EVENTTYPE_CLOCK = 0;
export const WASI_EVENTTYPE_FD_READ = 1;
export const WASI_EVENTTYPE_FD_WRITE = 2;

export const WASI_FILESTAT_SET_ATIM = 1;
export const WASI_FILESTAT_SET_ATIM_NOW = 2;
export const WASI_FILESTAT_SET_MTIM = 4;
export const WASI_FILESTAT_SET_MTIM_NOW = 8;

export const WASI_O_CREAT = 1;
export const WASI_O_DIRECTORY = 2;
export const WASI_O_EXCL = 4;
export const WASI_O_TRUNC = 8;

export const WASI_PREOPENTYPE_DIR = 0;

export const WASI_DIRCOOKIE_START = 0;

export const WASI_FD_STDIN = 0;
export const WASI_FD_STDOUT = 1;
export const WASI_FD_STDERR = 2;

export const WASI_WHENCE_SET = 0;
export const WASI_WHENCE_CUR = 1;
export const WASI_WHENCE_END = 2;

export const WASI_FSTFLAGS_ATIM = 0x0001;
export const WASI_FSTFLAGS_ATIM_NOW = 0x0002;
export const WASI_FSTFLAGS_MTIM = 0x0004;
export const WASI_FSTFLAGS_MTIM_NOW = 0x0008;

export const WASI_EXT_POLL_BUF_STATUS_NVALID = -1;
export const WASI_EXT_POLL_BUF_STATUS_VALID = 0;
export const WASI_EXT_POLL_BUF_STATUS_READY = 1;
export const WASI_EXT_POLL_BUF_STATUS_ERR = 2;

// Events
// Empty mask of WASI_EXT_EVENT_* flags, it is not a poll event type
// (0 is WASI_EVENTTYPE_CLOCK there)
export const WASI_EXT_EVENT_NONE = 0;
export const WASI_EXT_EVENT_MASK_SIZE = 4;
export const WASI_EXT_EVENTS_NUM = 2;

export const WASI_EXT_EVENT_WINCH = 1 << 0;
export const WASI_EXT_EVENT_SIGINT = 1 << 1;

// Options of the waitpid extended syscall
export const WASI_EXT_WNOHANG = 1;
export const WASI_EXT_WUNTRACED = 2;
export const WASI_EXT_WCONTINUED = 8;
// What happened to the child reported by waitpid
export const WASI_EXT_CHILD_TERMINATED = 0;
export const WASI_EXT_CHILD_STOPPED = 1;
export const WASI_EXT_CHILD_CONTINUED = 2;

export const WASI_EXT_REDIRECT_TYPE_READ = 0;
export const WASI_EXT_REDIRECT_TYPE_WRITE = 1;
export const WASI_EXT_REDIRECT_TYPE_APPEND = 2;
export const WASI_EXT_REDIRECT_TYPE_READWRITE = 3;
export const WASI_EXT_REDIRECT_TYPE_PIPEIN = 4;
export const WASI_EXT_REDIRECT_TYPE_PIPEOUT = 5;
export const WASI_EXT_REDIRECT_TYPE_DUPLICATE = 6;
export const WASI_EXT_REDIRECT_TYPE_CLOSE = 7;
