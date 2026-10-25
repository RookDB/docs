---
title: User Guide
sidebar_position: 2
---

# User Guide/Interface
Follow the instructions in the README of the [CLI repository](https://github.com/RookDB/rookdb-cli) to install or build the `rookdb` shell. To run it from a checkout of the four repositories side by side:

```bash
cd rookdb-cli
cargo run --bin rookdb
```

The shell keeps its data in a `database/` directory under the **current working directory**, creating it on first start. Only one process can have a data directory open at a time; a second `rookdb` in the same directory is refused.

## Using the shell

```
--------------------------------------
Welcome to RookDB
--------------------------------------

rookdb> CREATE DATABASE shop;
Database 'shop' created successfully.
rookdb> USE shop;
Database 'shop' selected.
rookdb (shop)> CREATE TABLE users (
...   id INT PRIMARY KEY,
...   name VARCHAR(100)
... );
Table 'users' created successfully.
rookdb (shop)> INSERT INTO users VALUES (1, 'Alice'), (2, 'Bob'), (5, 'Hemanth');
3 rows inserted.

rookdb (shop)> SELECT * FROM users WHERE id > 1;
┌────────────┬─────────┬────────────────────┐
│ row number │ id: INT │ name: VARCHAR(100) │
├────────────┼─────────┼────────────────────┤
│          1 │ 2       │ 'Bob'              │
│          2 │ 5       │ 'Hemanth'          │
└────────────┴─────────┴────────────────────┘
(2 rows)

2 row(s) returned.
```

- A statement ends at a `;` that is not inside quotes or a `--` comment. It may span several lines (the prompt shows `...` while one is incomplete), and several statements may share a line.
- `--` starts a comment that runs to the end of the line.
- `exit` or `quit`, alone on a line, leaves the shell. End of input (Ctrl-D, or the end of a piped file) does too.
- Input can be piped: `rookdb < script.sql`. The banner and prompts are then left out.
- Errors are printed and the shell carries on, e.g. `Parse error: ...`, `Insert failed: CHECK constraint violated: 'salary >= 0'`, `Planning error: Column 'nosuch' not found`.

### Command-line flags

| Flag | Effect |
|---|---|
| `--echo`, `-e` | Print each statement in a banner before its result (also `ROOKDB_ECHO=1`). |
| `--engine-log`, `-v` | Also print the engine's debug log (planner notes, DML summaries). `RUST_LOG` overrides the log filter. |
| `--no-cache[=TIERS]` | Switch off the engine's caches: all of them, or the comma-separated tiers named (`plans`, `meta`, `handles`, `paths`). Results are the same, only slower. `ROOK_NO_CACHE=TIERS` does the same for any program using the engine. |
| `--cache-stats` | After each statement, print its cache lookups per site as `hits/lookups`. |
| `--log-operations` | Append a JSON line per `UPDATE`, `DELETE` and compaction under `database/logs/`. |

`ROOK_POOL_FRAMES` sets the buffer pool size in 8 KB frames (default 8192, i.e. 64 MiB).

### Durability

Each statement's pages are written to their files when it finishes, so a crash of the shell loses nothing already done. The fsync that protects against power loss is shared by statements arriving within 200 ms of each other, and runs as soon as the shell is about to wait for input, and at exit. There are no transactions: each statement commits on its own.

## Supported Statements

### Databases and tables

| Statement | Example |
|---|---|
| `SHOW DATABASES;` | `SHOW DATABASES;` |
| `CREATE DATABASE [IF NOT EXISTS] name;` | `CREATE DATABASE company;` |
| `DROP DATABASE [IF EXISTS] name;` | `DROP DATABASE company;` |
| `USE name;` | `USE company;` |
| `SHOW TABLES;` | `SHOW TABLES;` |
| `CREATE TABLE [IF NOT EXISTS] name (...);` | `CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL);` |
| `CREATE TABLE name AS SELECT ...;` | `CREATE TABLE eng_staff AS SELECT * FROM employees WHERE dept_id = 1;` |
| `DROP TABLE [IF EXISTS] name [CASCADE];` | `DROP TABLE users;` |
| `TRUNCATE [TABLE] name;` | `TRUNCATE TABLE users;` (reports `Truncated table 'users': N row(s) removed.`) |
| `ALTER TABLE name ADD [COLUMN] col type;` | `ALTER TABLE users ADD COLUMN email VARCHAR(100);` |
| `ALTER TABLE name DROP [COLUMN] col;` | `ALTER TABLE users DROP COLUMN email;` |
| `ALTER TABLE name RENAME [COLUMN] a TO b;` | `ALTER TABLE users RENAME COLUMN name TO full_name;` |
| `ALTER TABLE name RENAME TO new_name;` | `ALTER TABLE users RENAME TO customers;` |
| `ALTER TABLE name ALTER [COLUMN] col SET DEFAULT v / DROP DEFAULT / SET NOT NULL / DROP NOT NULL;` | `ALTER TABLE users ALTER COLUMN name SET NOT NULL;` |
| `CREATE [UNIQUE] INDEX [IF NOT EXISTS] name ON t (cols);` | `CREATE UNIQUE INDEX idx_email ON users (email);` |
| `DROP INDEX [IF EXISTS] name;` | `DROP INDEX idx_name;` |
| `CREATE VIEW name AS SELECT ...;` | `CREATE VIEW eng AS SELECT name FROM employees WHERE dept_id = 1;` |
| `DROP VIEW [IF EXISTS] name;` | `DROP VIEW eng;` |

`CREATE DATABASE` of an existing database and `DROP DATABASE` of a missing one are errors unless `IF [NOT] EXISTS` is given. Each `ALTER TABLE` takes one operation. A table that foreign keys reference can only be dropped with `CASCADE`, which drops those foreign keys. `CREATE UNIQUE INDEX` rejects later rows whose key the index already holds, and fails if the table already repeats a key (NULLs never collide).

### Constraints

Column constraints: `PRIMARY KEY`, `NOT NULL`, `NULL`, `UNIQUE`, `DEFAULT <literal>`, `CHECK (<condition>)`, `REFERENCES parent(col)`.
Table constraints: `PRIMARY KEY (cols)`, `UNIQUE (cols)`, `CHECK (...)`, `FOREIGN KEY (cols) REFERENCES parent(cols)`, multi-column keys included.

Foreign keys take `ON DELETE` and `ON UPDATE` actions: `NO ACTION` (the default), `RESTRICT`, `CASCADE` and `SET NULL`.

```sql
CREATE TABLE employees (
  id INT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  salary NUMERIC(10,2) CHECK (salary >= 0),
  dept_id INT REFERENCES departments(id) ON DELETE SET NULL,
  hired DATE DEFAULT '2024-01-01'
);
```

`PRIMARY KEY` and `UNIQUE` are enforced through B+ tree indexes created with the table; foreign-key columns and the parent columns they reference are indexed too. MySQL-style `INDEX`/`KEY` entries in `CREATE TABLE` are ignored with a warning; use `CREATE INDEX`.

### Data types

| Type | Notes |
|---|---|
| `SMALLINT`, `INT` / `INTEGER`, `BIGINT` | 2, 4 and 8-byte integers |
| `REAL`, `DOUBLE PRECISION` / `FLOAT8` | 4 and 8-byte floats |
| `NUMERIC(p,s)`, `DECIMAL(p,s)` | Exact decimals, precision 1 to 38 |
| `BOOLEAN` / `BOOL` | |
| `CHAR(n)` / `CHARACTER(n)`, `VARCHAR(n)` | `n` from 1 to 65535 |
| `DATE`, `TIME`, `TIMESTAMP` | |
| `BIT(n)` | Fixed-length bit string, written as a string of digits: `'1010'` |

See [Rows and Data Types](./storage/rows-and-types.md) for how each type is stored.

### Inserting and changing rows

| Statement | Example |
|---|---|
| `INSERT INTO t [(cols)] VALUES (...), (...);` | `INSERT INTO users (id, name) VALUES (1, 'Alice'), (2, 'Bob');` |
| `INSERT INTO t [(cols)] SELECT ...;` | `INSERT INTO archive SELECT * FROM users WHERE id < 100;` |
| `UPDATE t SET col = expr, ... [WHERE ...];` | `UPDATE employees SET salary = salary * 1.1 WHERE dept_id = 1;` |
| `DELETE FROM t [WHERE ...];` | `DELETE FROM users WHERE id = 1;` |

Columns left out of an `INSERT` column list, and values written as `DEFAULT` (`INSERT INTO t VALUES (1, DEFAULT)`), take the column's `DEFAULT`, or NULL. A multi-row `INSERT` or an `UPDATE` that fails a constraint changes no rows.

### Queries

`SELECT` supports:

- `DISTINCT`, column aliases, `*` and `t.*`, expressions with `+ - * / %` and `||`;
- `FROM` with table and column aliases, derived tables `(SELECT ...) AS t`, and views;
- joins: `[INNER] JOIN`, `LEFT`, `RIGHT` and `FULL [OUTER] JOIN`, `CROSS JOIN`, comma joins, `NATURAL JOIN`, `ON` and `USING (...)`;
- `WHERE` with comparisons, `AND`/`OR`/`NOT`, `BETWEEN`, `IN (list)`, `[NOT] IN (subquery)`, `[NOT] EXISTS`, `LIKE` (with `ESCAPE`), `IS [NOT] NULL`, `IS [NOT] DISTINCT FROM`, `IS [NOT] TRUE/FALSE/UNKNOWN`;
- scalar subqueries anywhere an expression goes, and correlated subqueries;
- `GROUP BY` (columns, expressions, positions, output aliases) and `HAVING`;
- aggregates `COUNT(*)`, `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, each with `DISTINCT`;
- `ORDER BY` (columns, expressions, positions, aliases; `ASC`/`DESC`), `LIMIT` and `OFFSET`;
- `UNION`, `INTERSECT` and `EXCEPT`, each with `ALL`, chained;
- `WITH` and `WITH RECURSIVE` common table expressions;
- `CASE` (searched and simple), `CAST(expr AS type)`, and `SELECT` without `FROM` (`SELECT 1 + 1;`, after `USE`).

Scalar functions:

| Kind | Functions |
|---|---|
| Strings | `UPPER`/`UCASE`, `LOWER`/`LCASE`, `LENGTH`/`LEN`/`CHAR_LENGTH`/`CHARACTER_LENGTH`, `SUBSTRING`/`SUBSTR`, `TRIM`, `LTRIM`, `RTRIM`, `CONCAT`, `POSITION`/`CHARINDEX` |
| Numbers | `ABS`, `ROUND`, `FLOOR`, `CEIL`/`CEILING`, `MOD`, `POWER`/`POW`, `SQRT` |
| Dates and times | `CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`/`NOW`, `EXTRACT(field FROM v)` and `DATE_PART('field', v)` for `YEAR`, `MONTH`, `DAY`, `HOUR`, `MINUTE`, `SECOND` |
| NULL handling | `COALESCE`, `NULLIF` |

The catalog can be read through `information_schema.schemata`, `tables`, `columns`, `table_constraints`, `key_column_usage`, `statistics` and `views` (see [Data Directory and Catalog](./storage/data-directory.md#information_schema)).

### Plans and maintenance

| Statement | Effect |
|---|---|
| `EXPLAIN <statement>;` | Show the physical plan of a `SELECT`, `INSERT`, `UPDATE` or `DELETE` without running it. |
| `EXPLAIN ANALYZE <query>;` | Run a query and show its plan with what running it showed. |
| `VACUUM [TABLE] t;` | Reclaim the space of deleted rows. |
| `ANALYZE [TABLE] [t];` | Gather planner statistics for one table, or every table of the database. |

```
rookdb (shop)> EXPLAIN SELECT e.name FROM employees e JOIN departments d ON e.dept_id = d.id WHERE e.id = 1;
Project (columns=name, est_rows=1)
  HashJoin (type=Inner, equi_keys=1, residual=no, build_side=left, memory_budget=67108864 bytes, est_rows=1)
    Filter (est_rows=1)
      IndexScan (table=employees, alias=e, index=pk_employees_id, key_columns=id, mode=Point, key=1)
    SeqScan (table=departments, alias=d, est_rows=1)
Note: HashJoin chosen over the index on 'departments': about 1 outer and 1 inner row(s), estimated cost 3 against 8 for probing
```

### Not supported

- Transactions (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`): every statement commits on its own.
- Window functions, `NULLS FIRST/LAST`, `DISTINCT ON`, `FETCH FIRST` (use `LIMIT`), set operations inside subqueries.
- `RETURNING`, `ON CONFLICT` / upserts, `UPDATE ... FROM`, multi-table `DELETE`.
- Foreign-key `SET DEFAULT` actions.

See [Rook Parser](./reference/Rook-Parser.md#what-the-parser-rejects) for the full list of rejected clauses.
