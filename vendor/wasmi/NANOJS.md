# Wasmi in nanojs

The baseline is the library source and README from the wasmi 0.46.0 crate
(SHA-256 `c602dd253549139314b217cb18557ac290135ed25a3d806c81d73db6b0effd49`).
The licenses are from upstream commit `50ac76771d631f642e8c4c61bf44c99546024461`.
The normalized manifest omits targets for the external tests and benchmarks.
Cargo applies the local copy through the workspace patch table.

## Store lifetime patch

The store uses typed slab slots. `Store::track_allocations` records new entities
even when the operation returns an error. Dropping a record commits the
allocations to the store. Each record belongs to a single store and excludes
borrowed imports and pooled external references.

Only the embedder can establish that a record is unreachable. Before calling
`Store::release_allocations`, the Wasm binding checks live tables, globals,
function wrappers and suspended guest calls, removes cached handles and keeps
separate records for directly published host functions. Tracking ends before
entering start so reentrant calls own their allocations independently.

If a segment traps after publishing a function, the instance builder completes
the remaining segment handles without applying further writes. This leaves the
published function with a valid instance until its last reference disappears.

After an upstream update, run `cargo test --test cli wasm::` and check both
source and bytecode builds.
