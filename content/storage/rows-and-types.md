---
title: Rows and Data Types
sidebar_position: 3
---

# Rows and Data Types

## Row format

A row is stored as one byte string in a page slot:

```
[header 4 B][null bitmap][var-len offset table][fixed-length data][var-len data]
```

| Part | Contents |
|---|---|
| Header | Number of columns (`u16`) and number of variable-length columns (`u16`) |
| Null bitmap | One bit per column, `ceil(columns / 8)` bytes; a set bit is NULL |
| Var-len offset table | 2 bytes per variable-length column, locating its value in the var-len data |
| Fixed-length data | Every fixed-length column, each padded to its alignment |
| Var-len data | `VARCHAR` values, with no length prefix |

The stored column order is not the `CREATE TABLE` order: all **fixed-length columns come first**, then the variable-length ones. Any fixed-length column can therefore be read at a known offset without looking at the strings before it.

```mermaid
graph LR
    subgraph "CREATE TABLE order"
        L1["id INT"] --- L2["name VARCHAR"] --- L3["ok BOOLEAN"] --- L4["n BIGINT"]
    end
    subgraph "Stored order"
        P1["id INT"] --- P3["ok BOOLEAN"] --- P4["n BIGINT"] --- P2["name VARCHAR"]
    end
```

In this example `id` is at offset 0, `ok` at 4, and `n` is padded to offset 8.

## Data types

| Type | Bytes | Stored as |
| :--- | :--- | :--- |
| `SMALLINT` | 2 | `i16` |
| `INT` / `INTEGER` | 4 | `i32` |
| `BIGINT` | 8 | `i64` |
| `REAL` | 4 | `f32` |
| `DOUBLE PRECISION` / `FLOAT8` | 8 | `f64` |
| `NUMERIC(p,s)` / `DECIMAL(p,s)` | `ceil((p+1)/2)` | Packed decimal digits with a sign nibble; precision 1–38 |
| `BOOLEAN` / `BOOL` | 1 | `0` or `1` |
| `CHAR(n)` / `CHARACTER(n)` | `n` | Space-padded |
| `VARCHAR(n)` | up to `n` | UTF-8, in the var-len data |
| `DATE` | 4 | Days since 1970-01-01 |
| `TIME` | 8 | Microseconds since midnight |
| `TIMESTAMP` | 8 | Microseconds since 1970-01-01 00:00:00 |
| `BIT(n)` | `ceil(n/8)` | Bits, most significant first |

`n` for `CHAR`, `VARCHAR` and `BIT` is 1 to 65535. A value that does not fit its column (too long, out of range) is rejected before anything is written:

```
Insert failed: column 's': Invalid argument: VARCHAR(3) value 'abcdef' is out of range: maximum length is 3 bytes
```

## In the code

- Every row is written by `executor::insert_row`, which converts each value to its column's type (`types::functions::assign_cast`) and encodes the row with `serialize_nullable_typed_row`.
- Scans decode rows with a `RowDecoder` built once per scan; `RowDecoder::only(columns)` decodes just the columns a query reads.
- In memory a value is a `DataValue` (32 bytes; `NUMERIC` values are boxed to keep it that small).
- NULL comparisons follow SQL three-valued logic; see [Filtering and Indexes](../how-it-works/filtering-and-indexes.md#three-valued-logic).

The code is in `src/backend/types/` (`datatype.rs`, `value.rs`, `row.rs`, `row_layout.rs`).
