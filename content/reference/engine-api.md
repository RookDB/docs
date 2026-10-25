---
title: Engine API
sidebar_position: 2
---

# Engine API

The `RookDB` repository builds the `storage_manager` library crate. Most programs need only the first two sections: open a data directory, then run parsed statements through a `Session`. The lower-level APIs below them are what the session is built on, and what tests and benchmarks call directly.

Every fallible function returns `RookResult<T>` (`Result<T, RookError>`; see [Errors](../how-it-works/architecture.md#errors)).

## Index of APIs

### Data directory and catalog
1. `Engine::open` / `Engine::current_dir`
2. `init_catalog_in`
3. `try_load_catalog_in` / `load_catalog_in`
4. `save_catalog`
5. Engine settings

### Statements
6. `Session::new` / `Session::execute`
7. `planner::plan_query` and `execute_shared`

### Rows and tables
8. `insert_row` / `insert_text_row` / `load_csv`
9. `select_matching_pointers`
10. `update_by_pointers` / `delete_by_pointers`
11. `vacuum_table`
12. `create_index` / `create_index_with_flags`

### Storage
13. `HeapManager`
14. `Page` and page helpers
15. `BTree`
16. `checkpoint` / `checkpoint_durable`
17. Catalog changes

---

## Data directory and catalog

### 1. **Engine::open** API

**Description:**
Returns the engine of a data directory: the state the engine keeps for it between statements (file paths, open tables and indexes, metadata and statistics caches, plan cache). Opening the same directory twice returns the same instance. `Engine::current_dir()` is `Engine::open(".")`.

**Function:**
```rust
pub fn open(root: impl AsRef<Path>) -> Arc<Engine>
pub fn current_dir() -> Arc<Engine>
```

**Input:**
- `root` — The data directory root. Data lives in `root/database/`.

**Output:**
- The directory's `Arc<Engine>`.

---

### 2. **init_catalog_in** API

**Description:**
Prepares a data directory: takes the data-directory lock, completes or undoes a catalog change a crash interrupted, and creates `database/`, `database/base/`, `database/system/` and any missing system table.

**Function:**
```rust
pub fn init_catalog_in(engine: &Arc<Engine>) -> RookResult<()>
```

**Output:**
- `Ok(())` when the directory is ready.
- An error if another process holds the directory, if it is a data directory from before the system catalog (`database/global/catalog.json` without `database/system/`), or on I/O failure.

`init_catalog()` does the same for `Engine::current_dir()`.

---

### 3. **try_load_catalog_in** API

**Description:**
Reads the system tables into an in-memory `Catalog`: every database with its tables, their columns in order, and views.

**Function:**
```rust
pub fn try_load_catalog_in(engine: &Arc<Engine>) -> RookResult<Catalog>
pub fn load_catalog_in(engine: &Arc<Engine>) -> Catalog
```

**Output:**
- The loaded `Catalog`. It carries its engine: `catalog.engine()`.
- An error if a system table or one of its rows cannot be read. `load_catalog_in` panics in that case instead; the CLI uses `try_load_catalog_in` and exits with the error.

**Catalog structure:**
```rust
pub struct Catalog { pub databases: HashMap<String, Database>, /* engine */ }
pub struct Database { pub tables: HashMap<String, Table>, pub views: HashMap<String, ViewDef> }
pub struct Table { pub columns: Vec<Column> }
pub struct Column { pub name: String, pub data_type: DataType, pub nullable: bool, pub constraints: Constraints }
pub struct Constraints { pub not_null: bool, pub unique: bool, pub default: Option<DataValue>, pub check: Option<String> }
```

Table-level constraints, foreign keys and indexes are not in `Catalog`; they are read from the system tables when needed and cached by the engine.

---

### 4. **save_catalog** API

**Description:**
Writes the in-memory catalog's databases, tables, columns and views to the system tables. Outside a catalog change it builds a complete new `system/` directory and swaps it in, so a crash leaves the old catalog or the new one. Inside a catalog change it replaces the change's copy.

**Function:**
```rust
pub fn save_catalog(catalog: &Catalog) -> RookResult<()>
```

---

### 5. Engine settings

| Method | Effect |
|---|---|
| `lock_data_dir()` | Take `database/rookdb.lock` for this process; an error if another process has it. Called by `init_catalog_in` and `try_load_catalog_in`. |
| `set_cache_enabled(tier, on)`, `cache_enabled(tier)` | Switch a cache tier (`CacheTier::Plans`, `Meta`, `Handles`, `Paths`) off or on. |
| `cache_stats()` | Hits and lookups per cache site; `stats.since(&before)` gives one statement's. |
| `set_log_operations(on)` | Append a JSON line per `UPDATE`, `DELETE` and compaction under `database/logs/`. |
| `set_sort_memory_budget(bytes)`, `set_sort_merge_fan_in(runs)` | Memory an `ORDER BY` uses before sorting on disk, and runs merged at a time. |
| `set_keep_join_order(keep)`, `set_decode_all_columns(all)` | Turn off join reordering or column pruning, to check they change no result. |
| `paths()` | The directory's file layout (`Paths::heap`, `index`, `system_table`, ...). |

---

## Statements

### 6. **Session::execute** API

**Description:**
Runs one parsed statement against the catalog and the database selected with `USE`. A statement that changes the catalog runs as one catalog change: if it fails, the system tables and the in-memory catalog go back to how they were before it.

**Function:**
```rust
pub fn new(catalog: Catalog) -> Session
pub fn execute(&mut self, plan: QueryPlan) -> RookResult<StatementResult>
```

**Input:**
- `plan` — A statement from `rook_parser::parse_sql`.

**Output:**
```rust
pub struct StatementResult {
    pub rows: Option<(Vec<ColumnInfo>, Vec<Tuple>)>, // query results with their schema
    pub messages: Vec<String>,                       // what the statement did, warnings included
    pub plan: Option<PlanDescription>,               // EXPLAIN only
}
```
- An error whose `Display` text is the line to show, e.g. `Insert failed: CHECK constraint violated: 'salary >= 0'`.

**Session state:**
- `session.catalog: Arc<Catalog>` — shared by running queries; DDL changes it in place.
- `session.current_db: Option<String>` — set by `USE`. Statements that need a database fail with `No database selected. Use 'USE <database>' first.` without one.

**Example:**
```rust
use rook_parser::parse_sql;
use storage_manager::backend::{engine::Engine, session::Session};
use storage_manager::catalog::{init_catalog_in, try_load_catalog_in};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let engine = Engine::open("/tmp/rook");
    init_catalog_in(&engine)?;
    let mut session = Session::new(try_load_catalog_in(&engine)?);

    for sql in [
        "CREATE DATABASE IF NOT EXISTS shop",
        "USE shop",
        "CREATE TABLE IF NOT EXISTS users (id INT PRIMARY KEY, name VARCHAR(100))",
        "INSERT INTO users VALUES (1, 'Alice'), (2, 'Bob')",
        "SELECT name FROM users WHERE id > 1",
    ] {
        let result = session.execute(parse_sql(sql)?)?;
        if let Some((schema, rows)) = &result.rows {
            for row in rows {
                println!("{:?}", row.values);
            }
            let _ = schema;
        }
        for line in &result.messages {
            println!("{}", line);
        }
    }
    storage_manager::backend::cache::checkpoint_durable()?;
    Ok(())
}
```

---

### 7. **plan_query** and **execute_shared** API

**Description:**
The two halves of running a query, for callers that want the plan. `plan_query` binds, plans and optimizes a `SELECT`, set operation or `INSERT` into a `LogicalPlan`; `execute_shared` builds the physical operator tree and pulls every row from it. `explain_shared` returns the physical plan without running it, and `explain_analyze_shared` runs it and returns the plan with what happened.

**Function:**
```rust
// storage_manager::planner
pub fn plan_query(query: &QueryPlan, catalog: &Catalog, db_name: &str) -> RookResult<LogicalPlan>

// storage_manager::executor::physical::engine
pub fn execute_shared(plan: &LogicalPlan, catalog: Arc<Catalog>, db_name: &str)
    -> RookResult<(Vec<Tuple>, Vec<ColumnInfo>)>
pub fn explain_shared(plan: &LogicalPlan, catalog: Arc<Catalog>, db_name: &str)
    -> RookResult<PlanDescription>
```

---

## Rows and tables

### 8. **insert_row** API

**Description:**
Inserts one row. Each value is converted to its column's type; `NOT NULL`, `CHECK`, `UNIQUE` / `PRIMARY KEY` and foreign keys are checked; the row is written to the heap and added to every index. Nothing is written when a value or constraint is rejected. If an index rejects the row after it is written, the row is removed again and the error returned.

**Function:**
```rust
pub fn insert_row(catalog: &Catalog, db_name: &str, table_name: &str,
                  values: &[Option<DataValue>]) -> RookResult<(u32, u32)>
pub fn insert_text_row(catalog: &Catalog, db_name: &str, table_name: &str,
                       values: &[&str]) -> RookResult<(u32, u32)>
pub fn load_csv(catalog: &Catalog, db_name: &str, table_name: &str,
                csv_path: &str) -> RookResult<u32>
```

**Input:**
- `values` — One value per column, in column order; `None` is NULL. `insert_text_row` takes text, parsed the way SQL literals are (`''` and `NULL` are NULL).
- `csv_path` — A CSV file, one row per line, loaded through the same path.

**Output:**
- `insert_row` / `insert_text_row`: the row's heap location `(page_id, slot_id)`.
- `load_csv`: the number of rows loaded.

SQL `INSERT` goes through `Session::execute`, which plans it and resolves the table's constraints and indexes once for the whole statement.

---

### 9. **select_matching_pointers** API

**Description:**
Finds the rows of a table that match a `WHERE` predicate, through the planner (so it uses an index when one helps), and returns their heap locations. `UPDATE` and `DELETE` use it to find their target rows.

**Function:**
```rust
pub fn select_matching_pointers(catalog: &Catalog, db_name: &str, table_name: &str,
                                selection: Option<PredicateNode>) -> RookResult<Vec<(u32, u32)>>
```

**Input:**
- `selection` — The `WHERE` predicate, or `None` for every row. `row_select::parse_where_text("id > 5")` builds one from text.

---

### 10. **update_by_pointers** / **delete_by_pointers** API

**Description:**
Change or remove the rows at the given heap locations.

- **Update** evaluates every `SET` expression against the old row, converts each result to its column's type, checks every constraint for all rows (uniqueness among the updated rows included) before writing any, then writes. A new row image of the same length as the old one is written in place and keeps its slot; any other is deleted and re-inserted. Indexes whose key changed are updated, and foreign-key `ON UPDATE` actions run.
- **Delete** checks `RESTRICT` foreign keys for every row before deleting any, soft-deletes each row (`SLOT_FLAG_DELETED`), removes its index entries and runs `ON DELETE CASCADE` / `SET NULL` on referencing rows.

**Function:**
```rust
pub fn update_by_pointers(catalog: &Catalog, db_name: &str, table_name: &str,
                          pointers: &[(u32, u32)], assignments: &[SetAssignment])
                          -> RookResult<UpdateResult>
pub fn delete_by_pointers(catalog: &Catalog, db_name: &str, table_name: &str,
                          pointers: &[(u32, u32)]) -> RookResult<DeleteResult>
```

**Output:**
- `UpdateResult { updated_count, returning_rows }` and `DeleteResult { deleted_count, returning_rows }`. `returning_rows` is filled only by the `_returning` variants.

---

### 11. **vacuum_table** API

**Description:**
Reclaims the space of soft-deleted rows. Every page holding dead slots or unused bytes is compacted; every live row keeps its slot, so indexes need no rebuild and a VACUUM stopped part-way leaves them correct. Then the FSM is rebuilt, `dead_tuple_count` is reset and `last_vacuum` is stamped in the header. Pages marked all-visible in the visibility map are skipped. The SQL `VACUUM` statement also gathers fresh statistics afterwards.

**Function:**
```rust
pub fn vacuum_table(catalog: &Catalog, db_name: &str, table_name: &str) -> RookResult<VacuumStats>
```

**Output:**
- `VacuumStats { pages_compacted, dead_tuples_before }`.

---

### 12. **create_index** API

**Description:**
Builds a B+ tree index on one or more columns from a scan of the table, bottom-up (keys sorted, then packed into leaves and internal nodes), and records it in the `indexes` system table. From then on `INSERT`, `UPDATE` and `DELETE` keep it up to date and the planner can use it.

**Function:**
```rust
pub fn create_index(catalog: &Catalog, db_name: &str, table_name: &str,
                    index_name: &str, column_names: &[String]) -> RookResult<usize>
pub fn create_index_with_flags(catalog: &Catalog, db_name: &str, table_name: &str,
                               index_name: &str, column_names: &[String],
                               is_unique: bool, is_primary: bool) -> RookResult<usize>
```

**Output:**
- The number of entries indexed. A key over the size limit (a third of a page) is an error. With `is_unique`, a key that appears in more than one row of the table is a `UNIQUE` constraint violation and no index is created (rows with a NULL key column are not indexed, so they never collide); afterwards, inserts and updates whose key is already present are rejected. `CREATE UNIQUE INDEX`, `PRIMARY KEY` and `UNIQUE` constraints create their indexes this way.

**Files Created:**
- `database/base/{db}/{table}.{index_name}.idx` and `.idx.root`.

---

## Storage

### 13. **HeapManager** API

**Description:**
A table's heap file: the header page, data pages, and its FSM fork. Pages are read and written through the global buffer pool.

**Function:**
```rust
pub fn create(file_path: PathBuf) -> RookResult<HeapManager>
pub fn open(file_path: PathBuf) -> RookResult<HeapManager>
pub fn insert_tuple(&mut self, tuple_data: &[u8]) -> RookResult<(u32, u32)>
pub fn get_tuple(&mut self, page_id: u32, slot_id: u32) -> RookResult<Vec<u8>>
pub fn delete_tuple(&mut self, page_id: u32, slot_id: u32) -> RookResult<u32>
pub fn scan(&self) -> HeapScanIterator
pub fn page_count(&self) -> u32
pub fn header(&self) -> RookResult<HeaderMetadata>
pub fn flush(&mut self) -> RookResult<()>
```

- `create` writes the header page and the first data page, and creates the FSM fork. `open` rebuilds an FSM fork whose size does not match the heap.
- `insert_tuple` asks the FSM for a page with room, allocates a new page when none has, stores the tuple and returns `(page_id, slot_id)`. Empty tuples and tuples larger than a page are rejected. See [How Statements Run](../how-it-works/statements.md#insert).
- `scan` iterates every live tuple as `(page_id, slot_id, bytes)`.

Inside the engine, tables are opened through the engine's handle cache (`cache::with_heap`, `cache::lease_heap`) rather than with `HeapManager::open` per call.

---

### 14. **Page** API

**Description:**
One 8 KB slotted page (see [Tables and Pages](../storage/tables-and-pages.md#data-pages)).

**Function:**
```rust
pub fn init_page(page: &mut Page)
pub fn page_free_space(page: &Page) -> RookResult<u32>
pub fn get_tuple_count(page: &Page) -> RookResult<u32>
pub fn get_slot_entry(page: &Page, slot_id: u32) -> RookResult<(u32, u32)>

impl Page {
    pub fn insert(&mut self, data: &[u8]) -> RookResult<u32>
    pub fn tuple(&self, slot_id: u32) -> Option<&[u8]>
    pub fn tuples(&self) -> impl Iterator<Item = (u32, &[u8])>
    pub fn mark_deleted(&mut self, slot_id: u32) -> bool
    pub fn overwrite(&mut self, slot_id: u32, bytes: &[u8]) -> bool
    pub fn compact(&mut self)
}
```

- `init_page` sets `lower = 8` and `upper = 8192`.
- `page_free_space` is `upper - lower`; it and `get_tuple_count` fail on a page whose pointers are out of bounds or cross.
- `insert` reuses the first dead slot or appends one. `mark_deleted` soft-deletes. `overwrite` replaces a row in place when the new bytes fit. `compact` packs live rows, each keeping its slot.

---

### 15. **BTree** API

**Description:**
A disk-resident B+ tree in its own `.idx` file (`storage_manager::backend::index::btree::BTree`). Keys are one value or several (composite); values are heap locations. A key may appear more than once.

**Function:**
```rust
pub fn create(file_path: PathBuf, key_type: DataType) -> RookResult<BTree>
pub fn create_composite(file_path: PathBuf, key_types: Vec<DataType>) -> RookResult<BTree>
pub fn open(file_path: PathBuf) -> RookResult<BTree>
pub fn insert(&mut self, key: &DataValue, page_id: u32, slot_id: u32) -> RookResult<()>
pub fn delete(&mut self, key: &DataValue, page_id: u32, slot_id: u32) -> RookResult<bool>
pub fn search(&mut self, key: &DataValue) -> RookResult<Option<(u32, u32)>>
pub fn search_all(&mut self, key: &DataValue) -> RookResult<Vec<(u32, u32)>>
pub fn search_range(&mut self, low: &DataValue, high: &DataValue) -> RookResult<Vec<(u32, u32)>>
pub fn contains(&mut self, key: &DataValue) -> RookResult<bool>
pub fn scan_all(&mut self) -> RookResult<Vec<(u32, u32)>>
```

Each method has a `_keys` form taking `&[DataValue]` for composite keys (`insert_keys`, `search_range_keys`, ...). `search_range` is inclusive at both ends. `open` fails if the `.idx.root` file is missing or unreadable.

---

### 16. **checkpoint** API

**Description:**
`checkpoint()` writes every dirty cached page of every open engine to its file, and fsyncs if the last fsync was 200 ms or more ago. `checkpoint_durable()` always fsyncs. The CLI calls `checkpoint` after each statement and `checkpoint_durable` before waiting for input and at exit; a library user should call `checkpoint_durable` before relying on data surviving a power loss.

**Function:**
```rust
pub fn checkpoint() -> RookResult<()>
pub fn checkpoint_durable() -> RookResult<()>
```

Both are in `storage_manager::backend::cache` and return write and fsync failures.

---

### 17. Catalog changes

**Description:**
Runs a group of system-table edits as one all-or-nothing change (see [Catalog changes](../storage/data-directory.md#catalog-changes-are-all-or-nothing)). `Session::execute` does this for every catalog-changing statement; a change opened inside another joins it.

**Function:**
```rust
// storage_manager::backend::system_table
pub fn begin_catalog_change(engine: &Engine) -> RookResult<CatalogChange<'_>>
pub fn in_catalog_change<T>(engine: &Engine, f: impl FnOnce() -> RookResult<T>) -> RookResult<T>

impl CatalogChange<'_> {
    pub fn commit(self) -> RookResult<()>
    pub fn rollback(self)
}
```

A `CatalogChange` dropped without `commit` rolls back. After a rollback the in-memory catalog must be reloaded with `try_load_catalog_in`.
