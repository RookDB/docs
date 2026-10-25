---
title: Introduction
sidebar_position: 1
slug: /
---

# RookDB

RookDB is an open-source relational database written in Rust, built to explore how a relational DBMS works inside. It is **disk-oriented**: tables, indexes and the catalog live in files, and pages move between disk and memory through a buffer pool. It aims at broad **SQL-99** coverage: joins of every kind, subqueries (correlated included), CTEs (recursive included), views, set operations, aggregation, constraints with foreign-key actions, B+ tree indexes and a cost-based planner.

![Relation Model DBMS Architecture](/assets/DBMS-Arch.png)

## Where to start

| If you want to… | Read |
|---|---|
| Run RookDB and write SQL | [User Guide](./CLI.md) |
| Understand how a query is executed | [Architecture](./how-it-works/architecture.md), then [How Statements Run](./how-it-works/statements.md) |
| Understand what is on disk | [Data Directory and Catalog](./storage/data-directory.md), [Tables and Pages](./storage/tables-and-pages.md), [Rows and Data Types](./storage/rows-and-types.md) |
| Use or change the code | [Developer Guide](./developer-guide.md), [Engine API](./reference/engine-api.md), [SQL Parser](./reference/Rook-Parser.md) |

## The four repositories

| Repository | Role |
|---|---|
| [rookdb-cli](https://github.com/RookDB/rookdb-cli) | The `rookdb` shell: reads SQL, runs it, prints the result |
| [rook-parser](https://github.com/RookDB/rook-parser) | Turns SQL text into a typed `QueryPlan` ([crate](https://crates.io/crates/rook-parser)) |
| [rook-ast](https://github.com/RookDB/rook-ast) | The statement and plan types the other three share |
| [RookDB](https://github.com/RookDB/RookDB) | The engine: planner, executor and storage ([crate](https://crates.io/crates/storage_manager)) |

## How a query flows

```mermaid
flowchart LR
    A["rookdb-cli<br/>reads a statement"] --> B["rook-parser<br/>parse_sql"]
    B -->|QueryPlan| C["RookDB<br/>Session::execute"]
    C --> D["Binder + planner"] --> E["Optimizer"] --> F["Physical planner"] --> G["Operators"]
    G --> H["Heap files, B+ trees,<br/>buffer pool"]
    C -->|StatementResult| A
```

1. The shell reads a statement up to its `;`.
2. rook-parser parses it into a `QueryPlan`.
3. RookDB plans it (resolve names and types, optimize, choose algorithms) and runs it.
4. The operators read and write rows through heap files and indexes, cached in the buffer pool.
5. The result rows and messages go back to the shell to print.

## Scope

RookDB is not a transactional database, by design:

- **No transactions.** Each statement commits on its own; `BEGIN`, `COMMIT`, `ROLLBACK` and `SAVEPOINT` are rejected. A statement that fails a constraint changes no rows.
- **No write-ahead log.** Pages are written at statement boundaries and fsynced within 200 ms. A crash can lose the latest statements or leave a table partly written.
- **Atomic catalog.** Schema changes are all-or-nothing, even across a crash.
- **One process per data directory**, and one statement at a time within it.
