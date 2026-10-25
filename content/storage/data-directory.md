---
title: Data Directory and Catalog
sidebar_position: 1
---

# Data Directory and Catalog

## Directory layout

All persistent data lives in a `database/` directory under the data directory root (the working directory of the CLI):

```bash
database/
  ├── rookdb.lock
  ├── system/
  │   ├── databases.dat      ├── databases.dat.fsm
  │   ├── tables.dat         ├── tables.dat.fsm
  │   ├── columns.dat        ├── columns.dat.fsm
  │   ├── constraints.dat    ├── constraints.dat.fsm
  │   ├── indexes.dat        ├── indexes.dat.fsm
  │   └── views.dat          └── views.dat.fsm
  ├── base/
  │   ├── db1/
  │   │   ├── {table}.dat
  │   │   ├── {table}.dat.fsm
  │   │   ├── {table}_vm
  │   │   ├── {table}.stats
  │   │   ├── {table}.{index}.idx
  │   │   └── {table}.{index}.idx.root
  │   └── db2/
  │       └── ...
  ├── tmp/          (sorted runs of large ORDER BYs, deleted after the query)
  └── logs/         (only with --log-operations)
```

Every path is defined in one place, `src/backend/paths.rs` (`Paths`), and code asks its `Engine` for a path rather than joining directory names itself.

### Directory Descriptions

- **database/**
  Root directory for all persistent data used and created by the system.

- **rookdb.lock**
  Locked (`flock`) by the process that has the data directory open. A second process on the same directory is refused, because two processes would each cache pages the other overwrites.

- **system/**
  The system catalog: six system tables, each an ordinary heap file with its FSM fork. See [System tables](#system-tables).

- **base/**
  Contains one subdirectory per database.

- **`{database}/`**
  Represents a single database and holds all table files and index files belonging to it.

- **`{table}.dat`**
  The table's heap file: a header page followed by data pages. See [Tables and Pages](./tables-and-pages.md).

- **`{table}.dat.fsm`**
  Free Space Map (FSM) fork. Stores one free-space category per heap page so an insert finds a page with room without scanning the heap. See [Free Space Map](#free-space-map).

- **`{table}_vm`**
  Visibility map: one bit per heap page, set when the page holds no dead tuples, so `VACUUM` skips it.

- **`{table}.{index}.idx`, `.idx.root`**
  A B+ tree index and the file holding its root page id.

- **`{table}.stats`**
  Statistics saved by `ANALYZE` and `VACUUM` for the planner.

A data directory from before the system catalog (one with `database/global/catalog.json` and no `system/`) is no longer migrated: startup stops with an error asking for a fresh data directory.

## System tables

The catalog is stored as six system tables in `database/system/`. They use the same heap files, pages and tuple format as user tables.

| System table | Columns |
|---|---|
| `databases` | `db_id INT`, `name VARCHAR(255)` |
| `tables` | `table_id INT`, `db_id INT`, `name VARCHAR(255)`, `file_path VARCHAR(512)` |
| `columns` | `col_id INT`, `table_id INT`, `name VARCHAR(255)`, `data_type VARCHAR(100)`, `ordinal INT`, `nullable BOOL`, `has_default BOOL`, `default_value VARCHAR(255)` |
| `constraints` | `constraint_id INT`, `table_id INT`, `constraint_type VARCHAR(50)`, `columns VARCHAR(1024)`, `ref_table VARCHAR(255)`, `ref_columns VARCHAR(1024)` |
| `indexes` | `index_id INT`, `table_id INT`, `name VARCHAR(255)`, `is_unique BOOL`, `is_primary BOOL`, `columns VARCHAR(255)` |
| `views` | `view_id INT`, `db_id INT`, `name VARCHAR(255)`, `query_json VARCHAR(8192)` |

- `file_path` is relative to the data directory root (`database/base/{db}/{table}.dat`), so a data directory can be moved.
- `constraint_type` is `PRIMARY KEY`, `UNIQUE`, `NOT NULL`, `CHECK` or `FOREIGN KEY`, with the foreign key's `ON DELETE` / `ON UPDATE` actions appended. For a `CHECK`, the expression is stored in `columns`. Column lists are stored as names joined by `", "`.
- A view's defining query is stored as the JSON form of its `rook_ast` plan.

At startup `init_catalog_in` creates any missing directory and system table, and `try_load_catalog_in` reads the system tables into the in-memory `Catalog` (databases, their tables and columns, and views). Constraints, indexes and foreign keys are read from the system tables when a statement needs them and cached per table by the engine. A system-table row that cannot be read stops the load with an error, and the CLI exits, rather than starting with part of the catalog missing.

### INFORMATION_SCHEMA

The catalog can be queried through standard views. A view's rows are computed from the in-memory catalog and the system tables each time a query scans it (`system_table::info_schema_rows`). Each data-directory database is a schema, and the catalog is named `rookdb`. Rows are sorted by schema, table and position.

| View | Columns |
|---|---|
| `information_schema.schemata` | `catalog_name`, `schema_name` |
| `information_schema.tables` | `table_catalog`, `table_schema`, `table_name`, `table_type` (`BASE TABLE` or `VIEW`) |
| `information_schema.columns` | `table_catalog`, `table_schema`, `table_name`, `column_name`, `ordinal_position` (from 1), `data_type`, `is_nullable` (`YES`/`NO`), `column_default` (NULL when none) |
| `information_schema.table_constraints` | `constraint_catalog`, `constraint_schema`, `constraint_name`, `table_name`, `constraint_type` (`PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY`, `CHECK`), `constraint_columns`, `check_clause` |
| `information_schema.key_column_usage` | `table_catalog`, `table_schema`, `table_name`, `column_name`, `ordinal_position` (within the key), `constraint_catalog`, `constraint_schema`, `constraint_name` |
| `information_schema.statistics` (or `indexes`) | `table_catalog`, `table_schema`, `table_name`, `index_name`, `unique`, `primary` (`YES`/`NO`), `column_names` |
| `information_schema.views` | `table_catalog`, `table_schema`, `table_name`, `view_definition` (the stored plan, as JSON) |

- A key constraint is named after the index that enforces it (`pk_orders_id`, `uq_users_email`). A foreign key is `fk_{table}_{columns}` and a check `ck_{table}_{n}`.
- `NOT NULL` is not listed as a constraint; it shows as `is_nullable = 'NO'`.
- An unknown view is an error: `INFORMATION_SCHEMA view 'nope' not found`.

```sql
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'shop' AND table_name = 'users';
```

## Catalog changes are all-or-nothing

A statement that changes the catalog (`CREATE`/`DROP DATABASE`, `CREATE`/`DROP`/`ALTER TABLE`, `CREATE TABLE AS SELECT`, `TRUNCATE`, `CREATE`/`DROP INDEX`, `CREATE`/`DROP VIEW`) may edit several system tables. `Session::execute` runs it as one **catalog change** (`system_table::begin_catalog_change`), using shadow paging:

1. **Begin.** Copy `system/` to `system.new/`. Until the change ends, every system-table read and write goes to the copy, without fsync.
2. **Run the statement.** It edits the copy. A full catalog save builds `system.build/` and replaces the copy with it.
3. **Commit.** Fsync each file of the copy once, then rename `system` to `system.old` and `system.new` to `system`, fsync the directory and delete `system.old`.
4. **Rollback** (the statement failed). Delete the copy and reload the in-memory catalog from `system/`, which was never touched.

After a crash, startup completes or undoes an interrupted change (`recover_system_dir`):

- `system/` present: it is the committed catalog. A leftover `system.new/` never committed and is deleted, as are `system.old/` and `system.build/`.
- `system/` missing: the crash fell between the two renames, so `system.new/` is complete and becomes `system/`; without one, `system.old/` is restored.

The catalog is therefore always as one statement left it, or as it was before that statement. Table and index data files are not part of the copy.

## Free Space Map

Each heap file has an FSM fork, `{table}.dat.fsm`, in a fixed **three-level PostgreSQL layout**:

- Every heap page maps to one byte, its free-space category: `floor(free_bytes × 255 / PAGE_SIZE)`.
- Each 8 KB FSM page holds a binary max-tree of 7999 nodes over 4000 leaf slots. Leaf pages (level 0) hold heap-page categories; level 1 and the root (level 2) hold the maximum of the page below.
- The position of a heap page's entry depends only on its page number, never on the heap's size, so FSM pages never move as the heap grows.
- An insert asks the FSM for a page whose category covers the row's size (`fsm_search_for_page`). If the page turns out to have less space than its category says, its entry is corrected and the search repeats; if no page has room, a new heap page is allocated.
- The FSM is a hint: it is rebuilt from the heap after `VACUUM` and whenever its size does not match its layout.

## Tables, pages and rows

See [Tables and Pages](./tables-and-pages.md) for the heap file and page format, and [Rows and Data Types](./rows-and-types.md) for how a row is encoded.
