---
title: Architecture
sidebar_position: 1
---

# Architecture

The `RookDB` crate (package `storage_manager`) contains everything below the parser: it takes a parsed `rook_ast::QueryPlan` and runs it. This page goes through its layers from the top down; [How Statements Run](./statements.md) follows individual statements through them.

---

## RookDB Architecture

```mermaid
flowchart TB
    S["Session<br/>(session/)"] --> P["Binder + logical planner<br/>(planner/)"]
    S --> D["DDL, catalog changes<br/>(session/ddl.rs, alter.rs)"]
    P --> O["Optimizer<br/>(planner/optimizer/)"]
    O --> PP["Physical planner<br/>(executor/physical/planner/)"]
    PP --> OP["Volcano operators<br/>(executor/physical/operators/)"]
    OP --> W["DML writers<br/>(executor/update.rs, delete.rs, load_csv.rs)"]
    OP --> H["Heap manager + FSM + VM<br/>(heap/, fsm/, visibility_map/)"]
    OP --> B["B+ tree indexes<br/>(index/btree/)"]
    W --> H
    W --> B
    D --> C["System tables<br/>(system_table/, catalog/)"]
    C --> H
    H --> BP["Global buffer pool<br/>(buffer_manager/)"]
    B --> BP
    BP --> F["Disk manager<br/>(disk/)"]
```

An **`Engine`** (`src/backend/engine.rs`) holds the state of one data directory: its file layout (`Paths`), the open tables and indexes, per-table metadata, statistics, foreign-key and index caches, the plan cache, and the data-directory lock. Code reaches it through the `Catalog` it is given (`catalog.engine()`), never through a process-wide static, so two data directories never share cached state.

---

## Session Layer

`Session::execute(plan)` (`src/backend/session/`) runs one parsed statement and returns a `StatementResult`:

- `rows`: result rows with their schema, for queries;
- `messages`: what the statement did (`3 rows inserted.`, warnings), in order;
- `plan`: the physical plan, for `EXPLAIN`.

Nothing in the engine prints; the CLI decides how to show a result. Errors are `RookError`s whose text is the full line to show.

The session first resolves table names case-insensitively, then routes the statement:

| Statement | Path |
|---|---|
| `SELECT`, set operations, `INSERT` | `planner::plan_query`, then `execute_shared` runs the operator tree |
| `UPDATE`, `DELETE` | The planner finds the target rows' `(page, slot)` pointers (`row_select::select_matching_pointers`); `update_by_pointers` / `delete_by_pointers` change them |
| `EXPLAIN [ANALYZE]` | Plans the statement and returns the operator tree; `ANALYZE` also runs it (queries only) |
| DDL, `VACUUM`, `ANALYZE`, `USE`, `SHOW` | `session/ddl.rs`, `session/alter.rs` |

A statement that changes the catalog runs as one **catalog change**: if it fails, the system tables and the in-memory catalog go back to how they were before it (see [Data Directory and Catalog](../storage/data-directory.md#catalog-changes-are-all-or-nothing)).

---

## Query Processing Layer

### Binder and logical planner (`planner/`)

`plan_query` turns a `QueryPlan` into a `rook_ast::logical::LogicalPlan` tree (`TableScan`, `Filter`, `Project`, `Join`, `Aggregate`, `Sort`, `Limit`, `Distinct`, `SetOp`, `Subquery`, `Cte`, `RecursiveCte`, `CteScan`, `Insert`).

Before a SELECT is planned, the **binder** (`planner/binder.rs`) resolves every name once:

- a column becomes `qualifier.column`, with the qualifier its rows carry at run time (alias, table, CTE or view name);
- a column merged by `USING` / `NATURAL` becomes the copy it reads (`COALESCE` of both for a `FULL` join);
- a column of an enclosing query becomes `ExprNode::OuterColumn`, so whether a subquery is correlated is in the tree;
- `*` and `t.*` are expanded; output aliases are resolved in `GROUP BY`, `HAVING` and `ORDER BY`.

An unknown or ambiguous name is an error here, before any planning. The binder also **types** every expression (`planner/types.rs`), so a type error (`'a' + 1`, `LIKE` on an integer, `COALESCE` over mixed kinds) is reported at plan time. Aggregations give their computed columns their own names (`planner/grouping.rs`), so a `HAVING` or `ORDER BY` aggregate matches the one computed by its arguments, not by its display text.

### Optimizer (`planner/optimizer/`)

A rule-based optimizer rewrites the logical plan, in order:

1. **Constant folding**: evaluate constant sub-expressions. Only constant operands are folded; overflow and bad types are left to the executor to report.
2. **Predicate pushdown**: move filters below projections, sorts and `DISTINCT`, into join inputs (never into the NULL-supplying side of an outer join), and merge consecutive filters.
3. **Projection pruning**: scans decode only the columns some ancestor reads.
4. **Sort hoisting**: move a sort below a projection when its keys survive the projection.
5. **Limit pushdown**: push `LIMIT` into `ORDER BY`, so the sort keeps only the top N rows.
6. **Join ordering**: rebuild each chain of inner joins greedily from the smallest estimated relation outwards. This needs statistics and is skipped without them.

### Physical planner (`executor/physical/planner/`)

The physical planner turns the logical plan into a tree of operators, choosing algorithms by estimated cost (`statistics/estimator.rs`):

- **Scans.** A filter that matches an index becomes an `IndexScan` (point lookup, range lookup, composite-key lookup); when several indexes qualify, the most selective mode wins. Otherwise a `SeqScan` reads the heap in file order.
- **Joins**, in order of preference:
  1. `IndexNestedLoopJoin` for `INNER`/`LEFT` joins whose inner side is a table with an index on the join key, when probing it once per estimated outer row is cheaper than a hash join;
  2. `HashJoin` for equality joins (inner, and outer when both key sides hash alike), building on the smaller input; extra conditions become a residual filter;
  3. `NestedLoopJoin` for every other join and condition shape.
- **Subqueries.** An uncorrelated `IN (subquery)` is hashed once. A correlated `EXISTS`, `IN` or scalar subquery reads its inner side once (`CorrelatedLookup`): into a hash table, or by probing an index on the correlated column.
- **Hash join outputs** only the columns read above the join.

`EXPLAIN` prints the chosen tree with estimated rows and the decisions that left no operator behind; `EXPLAIN ANALYZE` runs the query and adds what happened (rows produced, spills).

### Operators (`executor/physical/operators/`)

Operators follow the **Volcano** (iterator) model: each implements `PhysicalOperator::next()` and pulls rows from its children; `next_batch()` moves up to 1024 rows per call to cut per-row dispatch.

| Operator | Purpose |
|---|---|
| `SeqScan`, `IndexScan` | Read a table, all of it or through an index |
| `Filter`, `Projection`, `Limit`, `Distinct` | Row-at-a-time transforms; `Distinct` streams |
| `HashJoin`, `NestedLoopJoin`, `IndexNestedLoopJoin` | Joins; `MergedColumns` relabels `USING`/`NATURAL` columns |
| `Aggregate` | Hash aggregation with `GROUP BY`, `HAVING`, `COUNT/SUM/AVG/MIN/MAX`, `DISTINCT` aggregates |
| `Sort` | `ORDER BY`; top-N with a `LIMIT`; external merge sort beyond its memory budget |
| `SetOp` | `UNION`, `INTERSECT`, `EXCEPT`, with or without `ALL` |
| `SubqueryExec`, `CorrelatedLookup` | Scalar, `EXISTS` and `IN` subqueries |
| `CteScan`, `Relabel` | CTEs (recursive ones included), views, and `INFORMATION_SCHEMA` views (rows computed from the catalog) |
| `Insert`, `Values` | `INSERT ... VALUES` and `INSERT ... SELECT` |

Operators that can run out of memory spill to `database/tmp/`:

- `Sort` holds up to 256 MiB of rows, then writes sorted runs and merges them;
- `HashJoin` holds up to 64 MiB of build rows (`ROOK_HASH_JOIN_BUDGET_BYTES`), then hash-partitions both inputs to files;
- `NestedLoopJoin` writes an inner side over the same budget to a file and runs as a block nested loop.

Equality, `DISTINCT`, `GROUP BY` and hashing agree across types: values hash together only within types whose keys agree with `=` (for example all integer types and `NUMERIC`), and other pairs are compared one by one.

### DML writers (`executor/`)

- **INSERT** (`load_csv::insert_row`): convert each value to its column's type, check `NOT NULL`, `CHECK`, `UNIQUE` and foreign keys, write the row to the heap and add it to every index. A table's constraints and indexes are resolved once per statement, not once per row. A multi-row `INSERT` that fails changes no rows.
- **UPDATE** (`update.rs`): evaluate every `SET` against the old row, validate all constraints for all target rows first (including uniqueness among the updated rows themselves), then write. A new row image of the same length as the old one is written in place, keeping its slot and every index entry whose key did not change; otherwise the row is deleted and re-inserted. Foreign-key `ON UPDATE` actions run on referencing rows.
- **DELETE** (`delete.rs`): check `RESTRICT` foreign keys for every target row before deleting any, then soft-delete each row (`SLOT_FLAG_DELETED`), remove its index entries and run `ON DELETE CASCADE` / `SET NULL` on referencing rows. Cascaded rows keep their own constraints.
- **VACUUM** (`vacuum.rs`): compact every page holding dead rows, keeping each live row's slot so indexes stay valid, rebuild the FSM and set visibility-map bits. The `VACUUM` statement then gathers fresh statistics.

---

## Storage Layers

- **Catalog.** Six system tables under `database/system/` (databases, tables, columns, constraints, indexes, views), stored as ordinary heap files. The in-memory `Catalog` holds databases, tables, columns and views; constraints and indexes are read on demand and cached per table. See [Data Directory and Catalog](../storage/data-directory.md).
- **Tables.** A table is a heap file managed by `HeapManager` (`src/backend/heap/`), with a free-space map and a visibility map beside it. See [Tables and Pages](../storage/tables-and-pages.md).
- **Pages and rows.** 8 KB slotted pages; rows store fixed-length columns first. See [Tables and Pages](../storage/tables-and-pages.md#data-pages) and [Rows and Data Types](../storage/rows-and-types.md).

---

## Index Layer

Indexes are disk-resident **B+ trees** (`src/backend/index/btree/`), one `.idx` file per index with 8 KB pages:

- Internal nodes hold child page ids and separator keys; leaves hold `(page_id, slot_id)` row pointers and are linked both ways for range scans.
- Keys are variable-length encoded values, single or composite (several columns). An encoded key may take at most a third of a leaf, so a split always yields two halves that fit.
- The root page id is kept in a `.idx.root` file, written to a temporary file, fsynced and renamed into place. A missing or unreadable root file is an error.
- `CREATE INDEX` builds the tree **bottom-up** (`btree/bulk.rs`): sort all keys, then fill leaves to 90% and internal nodes to 70%. Later inserts split nodes as usual.
- `PRIMARY KEY` and `UNIQUE` constraints are enforced through unique indexes created with the table; foreign-key columns and the parent columns they reference are indexed too. `CREATE UNIQUE INDEX` builds the same kind of index, and fails if the table already holds a key twice.

An index file that has gone missing is rebuilt from its table the next time a statement needs it.

---

## Buffer Manager Layer

All page caching goes through **one global buffer pool** (`src/backend/buffer_manager/`) with a single memory budget: 8192 frames of 8 KB (64 MiB) by default, set with `ROOK_POOL_FRAMES`. Each open file has a `BufferPool` view onto the shared frame store.

- Frames are addressed by `(file_id, page_id)`. A file replaced on disk (`TRUNCATE`, rewrite, `DROP`, index rebuild) gets a new `file_id`, so it never sees its predecessor's pages.
- Eviction is **CLOCK**: pinned frames are skipped, a frame with its reference bit set gets a second chance, and the victim is written back to its own file if dirty.
- A new page, or a page read past the end of its file, starts zeroed.

Heap files, B+ trees and the system tables all use the pool.

---

## Caches and durability

The engine keeps four groups of caches (`src/backend/cache.rs`), which can each be switched off (`Engine::set_cache_enabled`, `ROOK_NO_CACHE`, CLI `--no-cache`) to measure what they save; results are the same with any of them off:

| Tier | Holds |
|---|---|
| `plans` | Plans and insert templates for SQL text with its literals replaced by placeholders |
| `meta` | Per-table constraints, ids, referencing foreign keys, index lists and statistics |
| `handles` | Open heap managers and B+ trees kept between rows and statements, with batched fsyncs |
| `paths` | Resolved file paths |

`cache::checkpoint()` writes every dirty page to its file; the CLI calls it after each statement. `cache::checkpoint_durable()` also fsyncs; fsyncs are shared by statements arriving within 200 ms, and run before the shell waits for input and at exit. There is no write-ahead log (see [Scope](../index.md#scope)).

---

## Errors

Every fallible engine function returns `RookResult<T>`, with a `RookError` that keeps its kind through added context:

| Variant | Meaning |
|---|---|
| `ConstraintViolation` | `NOT NULL`, `UNIQUE`, `PRIMARY KEY`, `FOREIGN KEY` or `CHECK` failed |
| `NotFound`, `NotFoundIn` | A database, table, column or index does not exist |
| `AlreadyExists` | An object being created exists |
| `AmbiguousColumn` | A bare column name matches more than one input |
| `InvalidIdentifier` | A name failed path-safety checks |
| `TypeMismatch` | A value or expression has the wrong type |
| `Evaluation` | Division by zero, overflow, a scalar subquery returning several rows |
| `InvalidQuery` | A statement that parses but cannot run as written (no database selected, wrong row width, ungrouped column) |
| `Unsupported` | A statement or clause RookDB does not implement |
| `IndexMaintenance` | Keeping a table's indexes in step with its rows failed |
| `Io`, `Storage` | Storage I/O failures |
| `Contextual` | Another error with a context phrase (`Update failed: ...`) |
| `Internal` | A broken internal invariant |

`RookError::root()` returns the underlying error beneath any context.
