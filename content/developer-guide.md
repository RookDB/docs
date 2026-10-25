---
title: Developer Guide
sidebar_position: 6
---

# Developer Guide

## Setup

The four crates depend on each other by relative path, so check them out side by side:

```bash
mkdir RookDB-project && cd RookDB-project
git clone https://github.com/RookDB/RookDB.git        # engine (crate: storage_manager)
git clone https://github.com/RookDB/rook-ast.git      # shared statement types
git clone https://github.com/RookDB/rook-parser.git   # SQL parser
git clone https://github.com/RookDB/rookdb-cli.git    # the rookdb shell
```

Install Rust from [rustup.rs](https://www.rust-lang.org/tools/install); CI uses Rust 1.94.0. Run the shell with `cd rookdb-cli && cargo run --bin rookdb`.

## Where the code is

**RookDB** keeps everything under `src/backend/`:

| Module | Contents |
|---|---|
| `session/` | `Session::execute`: routes each statement; DDL (`ddl.rs`), `ALTER TABLE` (`alter.rs`), DML (`dml.rs`) |
| `planner/` | Binder, expression types, logical planner, optimizer |
| `executor/physical/` | Physical planner, Volcano operators, expression evaluator, external sort, `EXPLAIN` |
| `executor/` | Row writers: insert (`load_csv.rs`), `update.rs`, `delete.rs`, `vacuum.rs`, `create_index.rs` |
| `constraint/` | `NOT NULL`, `UNIQUE`, `CHECK` and foreign-key checks and actions |
| `catalog/`, `system_table/` | The in-memory catalog, the system tables on disk, `INFORMATION_SCHEMA`, catalog changes |
| `heap/`, `page/`, `fsm/`, `visibility_map/` | Heap files, slotted pages, free-space map, visibility map |
| `buffer_manager/`, `index/btree/` | The global buffer pool, B+ tree indexes |
| `statistics/`, `types/` | Planner statistics and cost estimates; data types, row encoding, functions |
| `engine.rs`, `cache.rs`, `paths.rs`, `error.rs` | Per-directory state, caches and `checkpoint`, file layout, `RookError` |

Every module starts with a `//!` comment describing its design; `cargo doc --no-deps --open` renders them.

**rookdb-cli** is small: `src/main.rs` is the shell (read a statement up to `;`, `parse_sql`, `Session::execute`, print the result), `src/bin/` holds the benchmarks, and `tests/` runs the `rookdb` binary on SQL input.

**rook-parser** turns sqlparser's syntax tree into `rook_ast::QueryPlan` in `src/utils/` (`statement.rs`, `select.rs`, `dml.rs`, `ddl.rs`, `expr.rs`).

## Running the engine from your own code

```rust
use rook_parser::parse_sql;
use storage_manager::backend::{engine::Engine, session::Session};
use storage_manager::catalog::{init_catalog_in, try_load_catalog_in};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let engine = Engine::current_dir();               // data lives in ./database
    init_catalog_in(&engine)?;
    let mut session = Session::new(try_load_catalog_in(&engine)?);

    let result = session.execute(parse_sql("SHOW DATABASES")?)?;
    for line in &result.messages {
        println!("{}", line);
    }
    storage_manager::backend::cache::checkpoint_durable()?; // fsync before exit
    Ok(())
}
```

See the [Engine API](./reference/engine-api.md) for the rest.

## Tests

```bash
cd RookDB
cargo test                          # everything
cargo test --test test_binder       # one file of tests/
ROOK_NO_CACHE=all cargo test        # the same suite with every cache off

cd ../rookdb-cli && cargo test      # shell tests
cd ../rook-parser && cargo test     # parser tests
```

Each test makes its own temporary data directory. Useful ones to know in `RookDB/tests/`:

| Test file | Covers |
|---|---|
| `test_differential_sqlite.rs` | Random queries must return the same rows in RookDB and SQLite. `ROOK_FUZZ_SEED`, `ROOK_FUZZ_QUERIES` (default 400) and `ROOK_FUZZ_SHOW` control it. |
| `test_session.rs` | Statements through `Session`, checked by their results and messages |
| `test_binder.rs`, `test_planner_rewrites.rs` | Name resolution and optimizer rewrites |
| `test_catalog_change.rs`, `test_catalog_crash.rs` | All-or-nothing catalog changes and crash recovery |

## Before you push

CI runs these on every push to `main` of RookDB:

```bash
cargo fmt -p storage_manager -- --check
cargo clippy -p storage_manager --all-targets -- -D warnings
cargo test
```

For this docs site, `npm run build` must succeed (a pre-push hook runs it); `npm start` serves it at `http://localhost:3000/docs/` while you edit.

## Environment variables

| Variable | Effect |
|---|---|
| `RUST_LOG` | Log filter, e.g. `RUST_LOG=storage_manager=debug` |
| `ROOK_NO_CACHE` | Switch cache tiers off: `all`, or any of `plans`, `meta`, `handles`, `paths` |
| `ROOK_POOL_FRAMES` | Buffer pool size in 8 KB frames (default 8192 = 64 MiB) |
| `ROOK_HASH_JOIN_BUDGET_BYTES` | Hash-join memory before it spills to disk (default 64 MiB) |

## Benchmarks

Build in release mode from `rookdb-cli`, e.g. `cargo build --release --bin query_bench`. Each builds its tables in a temporary directory and prints the fastest and median of several runs.

| Binary | Measures |
|---|---|
| `stress_bench` | Bulk inserts, the full SQL pipeline, joins, and update/delete/vacuum, up to 10M rows |
| `query_bench` | Scans, index scans, sorts, `GROUP BY`, per-row expressions |
| `join_bench` | Hash, nested-loop and cross joins and join chains (`ROOK_KEEP_JOIN_ORDER` keeps the written order) |
| `btree_bench` | B+ tree inserts, lookups, range scans and deletes |
| `constraint_bench` | Foreign-key inserts, cascading and restricted deletes |
| `pool_bench` | Memory with many open tables (run under `/usr/bin/time -v`) |

In RookDB itself, `cargo run --release --bin benchmark_fsm_heap` measures heap inserts and free-space-map lookups.
