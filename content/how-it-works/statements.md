---
title: How Statements Run
sidebar_position: 2
---

# How Statements Run

Every statement takes the same first steps: the CLI reads it, `rook_parser::parse_sql` turns it into a `QueryPlan`, and `Session::execute` runs it. This page follows each kind of statement from there. File paths are under `RookDB/src/backend/`.

Statements that change the catalog (`CREATE`, `DROP`, `ALTER`, `TRUNCATE`) run as one **catalog change**: the system tables are edited in a copy that replaces the original only if the statement succeeds ([details](../storage/data-directory.md#catalog-changes-are-all-or-nothing)).

## Databases

**`CREATE DATABASE [IF NOT EXISTS] shop`** (`session/ddl.rs`, `catalog/catalog.rs`)
1. Fail if the database exists, unless `IF NOT EXISTS`.
2. Check the name can be a directory name.
3. Add the database to the catalog, save it to the `databases` system table, and create `database/base/shop/`.

**`DROP DATABASE [IF EXISTS] shop`** removes its directory and its system-table rows. If it was the selected database, nothing is selected afterwards.

**`USE shop`** sets `Session::current_db`; nothing is written. Statements that need a database fail with `No database selected. Use 'USE <database>' first.` until one is selected.

**`SHOW DATABASES`** and **`SHOW TABLES`** list names from the in-memory catalog; no file is read.

## CREATE TABLE

```sql
CREATE TABLE employees (
  id INT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  dept_id INT REFERENCES departments(id) ON DELETE SET NULL
);
```

(`session/ddl.rs::create_table`)
1. **Validate everything first.** Every type must exist, every `DEFAULT` must convert to its column's type, and every foreign key must reference existing columns that form a `PRIMARY KEY` or `UNIQUE` key of the parent (a parent created later is checked then).
2. **Record the table:** rows in the `tables`, `columns` and `constraints` system tables, and a new heap file (`{table}.dat` with its free-space map).
3. **Build the key indexes:** `pk_{table}_{col}` for a primary key, `uq_…` for a `UNIQUE` column, `fk_…` for a foreign-key column, and an index on any referenced parent column that has none.

If any step fails, the whole table is rolled back and the error ends with `Table 'employees' was not created.`

## INSERT

```sql
INSERT INTO users (id, name) VALUES (1, 'Alice'), (2, DEFAULT);
INSERT INTO archive SELECT * FROM users WHERE id < 100;
```

(`planner/mod.rs::plan_insert`, `executor/physical/operators/insert.rs`, `executor/load_csv.rs`)
1. **Plan.** Check the row width, and fill every column left out or written as `DEFAULT` with the column's default (or NULL).
2. **For each row:** convert each value to its column's type; check `NOT NULL`, `CHECK`, `UNIQUE` and foreign keys (through indexes); write the row to the heap; add it to every index.
3. **All or nothing.** If any row fails, the rows already inserted by this statement are removed again.

Writing a row (`heap/heap_manager.rs::insert_tuple`): the free-space map names a page with room; if that page turns out to be full, its entry is corrected and a new page is added to the end of the file.

## SELECT

```sql
SELECT d.name, COUNT(*) AS n
FROM employees e JOIN departments d ON e.dept_id = d.id
GROUP BY d.name ORDER BY n DESC;
```

(`planner/`, `executor/physical/`)
1. **Bind** (`planner/binder.rs`): resolve every table and column name, expand `*`, and type every expression. Unknown or ambiguous names and type errors are reported here.
2. **Plan and optimize** (`planner/mod.rs`, `planner/optimizer/`): build a logical plan, fold constants, push filters down, prune columns, and order joins using statistics.
3. **Pick algorithms** (`executor/physical/planner/`): index scan or sequential scan for each table; index nested-loop, hash or nested-loop join for each join.
4. **Execute:** pull rows from the operator tree, up to 1024 at a time.

`EXPLAIN` shows the chosen operator tree; see [Architecture](./architecture.md#query-processing-layer) for every step.

## UPDATE

```sql
UPDATE employees SET salary = salary * 1.1 WHERE dept_id = 1;
```

(`executor/row_select.rs`, `executor/update.rs`)
1. **Find the rows:** plan `SELECT * … WHERE …` (using an index when one helps) and collect each row's `(page, slot)`.
2. **Compute the new values** from the old row and convert them to the column types.
3. **Check everything before writing:** `NOT NULL`, `CHECK`, foreign keys, uniqueness (including between the updated rows themselves), and index key sizes. If anything fails, no row changes.
4. **Write:** a new row of the same length overwrites the old one in place; any other replaces it (delete + insert). Indexes whose key changed are updated.
5. **Foreign-key actions:** `ON UPDATE CASCADE` / `SET NULL` run on referencing rows.

## DELETE

```sql
DELETE FROM departments WHERE id = 2;
```

(`executor/delete.rs`)
1. **Find the rows** as `UPDATE` does.
2. **Check `RESTRICT` / `NO ACTION` foreign keys** for every row first; one referenced row fails the whole statement.
3. **For each row:** run `ON DELETE CASCADE` / `SET NULL` on referencing rows, remove the row from every index, and mark its slot deleted.

The space is reclaimed later by `VACUUM`, which compacts pages without moving rows to new slots.

## Other statements

| Statement | What it does |
|---|---|
| `ALTER TABLE` (`session/alter.rs`) | One change per statement: add, drop or rename a column, rename the table, set or drop a default or `NOT NULL`. Adding or dropping a column rewrites every row. |
| `DROP TABLE [CASCADE]` | Removes the table's files and catalog rows. A table other tables reference needs `CASCADE`, which drops those foreign keys. |
| `TRUNCATE` | Replaces the heap with an empty one and rebuilds the indexes empty; reports how many rows were removed. |
| `CREATE [UNIQUE] INDEX` | Sorts every key of the table and builds the B+ tree bottom-up. A unique index fails if the table already repeats a key. |
| `CREATE VIEW` | Stores the view's query; reading the view plans that query. |
| `VACUUM t` | Compacts pages with deleted rows, rebuilds the free-space map, then gathers fresh statistics. |
| `ANALYZE [t]` | Gathers row counts and per-column statistics for the planner. |
| `EXPLAIN [ANALYZE]` | Shows the plan; with `ANALYZE`, runs the query and adds what happened. |
