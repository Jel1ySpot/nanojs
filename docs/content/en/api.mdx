# System APIs

The `std-api` feature exposes `globalThis.njs` without an import. The default build includes it. See the [method reference](#method-reference) for additional methods and error fields.

## njs.fs

```js
const path = njs.process.argv[2];
const text = await njs.fs.readTextFile(path);
console.log(JSON.parse(text));
```

| Method | Result |
| --- | --- |
| `readTextFileSync(path)` | UTF-8 string with BOM stripped |
| `readFileSync(path)` | Uint8Array |
| `writeFileSync(path, bytes)` | undefined |
| `readdirSync(path)` | Array of entries with name and kind |
| `statSync(path, follow)` | Metadata including size and mtimeMs |

With `async-io`, drop the Sync suffix for Promise versions. Check `error.code` for failures such as ENOENT.

## njs.process

Read arguments with `argv`, the live environment with `env` and the working directory with `cwd()`. Set `exitCode` to return a status after work completes. Calling `exit(code)` ends execution immediately.

## njs.os

`hostname()`, `platform()`, `arch()`, `homedir()` and `tmpdir()` return host information as strings.

## njs.heap

```js
const { memoryUsedSize } = njs.heap.statistics();
console.log(memoryUsedSize, "bytes in QuickJS");
```

This counts engine allocations. For whole-process memory see the [RSS comparison](../benchmarks/). Calling `njs.heap.capture()` snapshots the live GC graph synchronously and can pause the event loop.

## Method reference

### `njs.fs`

Synchronous:

| API | Result |
| --- | --- |
| `readFileSync(path)` | `Uint8Array` |
| `readTextFileSync(path)` | `String` (UTF-8, BOM stripped) |
| `writeFileSync(path, bytes)` / `appendFileSync` | `undefined` |
| `readdirSync(path)` | `[{ name, kind }]`; kind is `file`, `dir`, `symlink`, or `other` |
| `mkdirSync(path, recursive)` | `undefined` |
| `removeSync(path, recursive, force)` | `undefined` |
| `renameSync(from, to)` / `copyFileSync(from, to[, mode])` | `undefined` |
| `statSync(path, follow)` | metadata object; `follow=false` is `lstat` |
| `realpathSync(path)` | absolute path |
| `accessSync(path)` | `undefined` (existence only; mode is ignored) |

Metadata fields include `isFile`, `isDirectory`, `isSymbolicLink`, `size`,
`mtimeMs`, `atimeMs`, `ctimeMs`, `birthtimeMs`, `mode`, `uid`, `gid`, `dev`,
`ino`, `nlink`, `rdev`, `blksize`, and `blocks`. Filesystem errors carry
`code`, `path`, `syscall`, and `errno` where available.

With `async-io`, Promise-returning versions are also present:
`readFile`, `readTextFile`, `writeFile`, `appendFile`, `readdir`, `mkdir`,
`remove`, `rename`, `copyFile`, `stat`, `lstat`, `realpath`, `access`.
Rejections carry the same error fields.

`copyFile` and `copyFileSync` use the Node copy flags. On POSIX, copying a
file onto itself or another link to the same inode preserves the contents.
`COPYFILE_EXCL` uses exclusive creation and reports `EEXIST` for an existing
destination. `COPYFILE_FICLONE` can fall back to a byte copy. Linux builds
with `node` or `async-io` attempt a reflink, and `COPYFILE_FICLONE_FORCE`
reports an error when cloning is unavailable.

The file descriptor registry records which engine opened each file. A Worker
releases its remaining descriptors on normal exit, failure or termination.
Async opens publish their descriptors when the engine receives the result.
The Worker option `trackUnmanagedFds: false` is unsupported.

### `njs.process`

`argv`, `execArgv`, `env` (a live `Proxy` over the process environment),
`cwd()`, `chdir(path)`, `platform()`, `arch()`, `pid()`, `ppid()`,
`hostname()`, `release()`, `stdout`, `stderr`, `exitCode`, `exit(code)`, and
`nextTick(fn, ...args)`. Raw sink helpers (`envSnapshot`, `setEnv`,
`unsetEnv`, `setExitCode`, `stdoutWrite`, `stderrWrite`) support the JS
adapters.

### `njs.os`

`platform()`, `arch()`, `type()`, `release()`, `hostname()`, `homedir()`,
`tmpdir()`, `endianness()`, `eol()`, and `devNull()`.

### `njs.heap`

Native QuickJS heap diagnostics. This is the primitive behind `node:v8`; it
does not pretend QuickJS has V8 generations.

- `statistics()` returns the live allocator counters from QuickJS
  (`mallocSize`, `mallocLimit` where `0` means unlimited, `mallocCount`,
  `memoryUsedSize`, atom/string/object/property/shape/bytecode/array counters,
  and the GC object counts by QuickJS kind). `JS_ComputeMemoryUsage` supplies
  the accounting; `gcObjectCountByKind` is a direct `gc_obj_list` scan.
- `capture()` synchronously snapshots the live GC graph on the JavaScript
  thread and returns a `HeapCapture`. The C capture is immediately copied into
  Rust-owned vectors; no C pointer or borrowed QuickJS memory is exposed to
  script. Opaque edge pointers are normalized to Rust-owned indexes, which are
the capture-local positions in `gc_obj_list`.
- `HeapCapture.metadata()` reports node/edge/name counts, `truncated`,
  `skippedEdges`, allocator counters, and the QuickJS engine version.
- `readNodes(offset, limit)`, `readEdges(offset, limit)`, and
  `readNames(offset, limit)` return independent batches. `limit` defaults to
  256 and is capped at 4096; use a cursor loop for larger graphs. Node records
  contain `kind`, `classId`, `refCount`, `propCount`, `name`, `selfSize`, and
  `edgeCount`. Edge records contain `from`, `to`, `kind`, and `name` (or
  `null`). Edges are sorted and grouped by `from`.
- `close()` releases the Rust-owned snapshot and is idempotent; dropping the
  handle also releases it. Reads after `close()` throw.
- `nodeKinds`, `edgeKinds`, and the `NODE_*`/`EDGE_*` integer constants are
  installed alongside the functions.

The visitor uses the runtime's real `gc_obj_list` and `mark_children` edges. It
does not run the collector, call getters/setters, or alter GC marks or
reference counts. Edge labels come from own properties, accessors, and
`[[Prototype]]`; unnamed `mark_children` edges are reported as `internal`.
Only GC objects become nodes: strings, numbers, atoms, and other non-GC values
referenced by properties are represented by the owning object's named edge only
when they refer to another GC object, so the primitive graph is not a V8-style
graph with string/number leaf nodes.
The native primitive does not claim a GC root set: every node is live, and the
DevTools emitter adds one synthetic root node with an internal edge to every
captured node so the flat graph is traversable. That root is a display device,
not QuickJS root attribution. Node names are QuickJS class names (plus
bytecode function names); this is not V8 constructor-name inference.
Names are truncated at 511 UTF-8 bytes. Captures are bounded at 1,000,000
nodes, 4,000,000 edges, and 1,000,000 names; exceeding an edge/name cap sets
`truncated`, while exceeding the node cap or allocation failure returns an
error. `node:v8.getHeapSnapshot()` refuses a truncated capture instead of
emitting a misleading partial snapshot.
