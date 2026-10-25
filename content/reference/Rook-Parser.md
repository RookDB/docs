---
title: SQL Parser
slug: /Rook-Parser
sidebar_position: 1
---

# Rook Parser

Rook Parser turns SQL text into a typed **`rook_ast::QueryPlan`**, the statement tree that RookDB executes.

It uses [sqlparser-rs](https://github.com/apache/datafusion-sqlparser-rs) (`GenericDialect`) for lexical and syntactic analysis, then walks sqlparser's syntax tree and builds the matching `rook-ast` types. The parser and the engine used to exchange JSON; they now share the `rook-ast` crate, so a statement type the engine does not handle is a compile error rather than a missing JSON field at run time.

- Repository: https://github.com/RookDB/rook-parser
- Crate: [rook-parser](https://crates.io/crates/rook-parser)
- AST types: https://github.com/RookDB/rook-ast

## API

```rust
use rook_parser::parse_sql;
use rook_ast::QueryPlan;

match parse_sql("SELECT name FROM users WHERE id > 4;") {
    Ok(QueryPlan::Select(select)) => { /* select.projections, select.from, select.selection, ... */ }
    Ok(other) => println!("{}", other.statement_type()),
    Err(message) => eprintln!("Parse error: {}", message),
}
```

| Function | Returns | Purpose |
|---|---|---|
| `parse_sql(sql)` | `Result<QueryPlan, String>` | Parse exactly one statement. More than one statement in a call is an error. |
| `parse_where_text(text)` | `Result<Option<PredicateNode>, String>` | Parse the text of a `WHERE` condition. |
| `parse_set_clause(text)` | `Result<Vec<SetAssignment>, String>` | Parse the text of an `UPDATE ... SET` list. |
| `parse_check_expr(expr)` | `Result<PredicateNode, String>` | Parse a stored `CHECK` constraint expression. |
| `parse_sql_json(sql)` | `Result<String, String>` | The `QueryPlan` serialised as pretty JSON, for debugging. |

`cargo run` in the rook-parser repository starts a small interactive tool that prints sqlparser's syntax tree and the JSON form of the `QueryPlan` for each statement typed in (`help` lists the statements; `exit` or end of input quits).

## QueryPlan

`QueryPlan` has one variant per statement:

| Variant | Statement |
|---|---|
| `Select(SelectPlan)` | `SELECT`, including `WITH [RECURSIVE]`, joins, subqueries, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT/OFFSET` |
| `SetOperation(SetOperationPlan)` | `UNION [ALL]`, `INTERSECT [ALL]`, `EXCEPT [ALL]`, chained (`a UNION b EXCEPT c`) |
| `Insert(InsertPlan)` | `INSERT INTO ... VALUES` and `INSERT INTO ... SELECT` |
| `Update(UpdatePlan)` | `UPDATE ... SET ... [WHERE ...]` |
| `Delete(DeletePlan)` | `DELETE FROM ... [WHERE ...]` |
| `CreateDatabase`, `DropDatabase`, `UseDatabase(String)` | `CREATE DATABASE [IF NOT EXISTS]`, `DROP DATABASE [IF EXISTS]`, `USE` |
| `ShowDatabases`, `ShowTables` | `SHOW DATABASES`, `SHOW TABLES` |
| `CreateTable`, `CreateTableAsSelect`, `DropTable`, `Truncate`, `AlterTable` | Table DDL |
| `CreateIndex`, `DropIndex` | `CREATE [UNIQUE] INDEX [IF NOT EXISTS]`, `DROP INDEX` |
| `CreateView`, `DropView` | Views |
| `Vacuum`, `Analyze` | `VACUUM [TABLE] t`, `ANALYZE [TABLE] [t]` |
| `Explain(ExplainPlan)` | `EXPLAIN [ANALYZE] <statement>` |
| `Unknown(String)` | Any other statement sqlparser accepts; the engine reports it as unsupported |

`VACUUM` and `ANALYZE` are not in sqlparser's grammar and are recognised before grammar parsing.

### Expressions and predicates

Expressions are `ExprNode`s: column references (`Column`, `Compound` for `t.c`), constants, arithmetic (`Binary`), `Cast`, `Function` calls (aggregates included, with `DISTINCT`), `Case`, comparisons, `AND`/`OR`/`NOT`, `IS [NOT] NULL`, scalar subqueries, and `Predicate` for a predicate used as a value (`SELECT a IN (1, 2)`).

Conditions (`WHERE`, `HAVING`, `ON`, `CHECK`) are `PredicateNode`s: comparisons, `AND`/`OR`/`NOT`, `IS [NOT] NULL`, `BETWEEN`, `IN (list)`, `[NOT] IN (subquery)`, `[NOT] EXISTS`, `LIKE` with an optional `ESCAPE`, `IS [NOT] DISTINCT FROM` and `IS [NOT] TRUE/FALSE/UNKNOWN`.

The parser normalises a few forms on the way:

- A derived table (`FROM (SELECT ...) AS t`) becomes a CTE named `__derived__N`.
- An inline `REFERENCES` on a column becomes a table-level foreign key.
- `DEFAULT` written as a value in `VALUES` becomes a NULL placeholder, and its `(row, value)` position is listed in `InsertPlan.defaults`; the planner puts the column's default there. A quoted `"DEFAULT"` is a column name.
- A negative number literal is folded into one constant, so `-9223372036854775808` is the smallest `BIGINT`. A literal out of range (`1e400`) is an error.
- MySQL `INDEX`/`KEY` entries inside `CREATE TABLE` are set aside in `CreateTablePlan.ignored_indexes`; the engine reports them as a warning.

## What the parser rejects

A clause that the plan could not carry is a parse error, never silently dropped. The rejected forms include:

- Transactions: `BEGIN`, `START TRANSACTION`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE SAVEPOINT`.
- `INSERT ... RETURNING`, `ON CONFLICT` / `ON DUPLICATE KEY UPDATE`, `INSERT OR ...` / `INSERT IGNORE` / `REPLACE INTO`, `INSERT ... SET`, and `VALUES` combined with `WITH`, `ORDER BY` or `LIMIT`.
- `UPDATE ... FROM`, `UPDATE` with joins, `LIMIT` or `RETURNING`; `DELETE` from several tables or with `ORDER BY`, `LIMIT` or `RETURNING`.
- Window functions (`OVER`), `FILTER (WHERE ...)`, `WITHIN GROUP`, named function arguments.
- `NULLS FIRST` / `NULLS LAST`, `ORDER BY ALL`, `DISTINCT ON`, `FETCH FIRST` (use `LIMIT`), `LIMIT ... BY`, `TABLESAMPLE`, `FOR UPDATE` / `FOR SHARE`, negative or non-literal `LIMIT`/`OFFSET`.
- Set operations inside a subquery.
- `ALTER TABLE` with more than one operation, and `DROP` or `TRUNCATE` of several names at once.
- Foreign-key actions other than `NO ACTION`, `RESTRICT`, `CASCADE` and `SET NULL`.
- Names a file cannot hold: database, table and index names containing `/ \ : * ? " < > |`, control characters, a leading dot or `..`.
- Several statements in one `parse_sql` call.

## Example

`parse_sql_json("SELECT name FROM users WHERE id > 4")`:

```json
{
  "Select": {
    "ctes": [],
    "projections": [{ "UnnamedExpr": { "Column": "name" } }],
    "from": [{ "name": "users", "alias": null }],
    "joins": [],
    "selection": {
      "Compare": {
        "left": { "Column": "id" },
        "op": "Gt",
        "right": { "Constant": { "Int": 4 } }
      }
    },
    "group_by": [],
    "having": null,
    "order_by": [],
    "limit": null,
    "distinct": false
  }
}
```
