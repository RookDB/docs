---
title: Filtering and Indexes
sidebar_position: 3
---

# Selection Operator (σ)

In relational algebra, the **selection operator** (σ) keeps the tuples for which a Boolean predicate is **TRUE**. In SQL it is the `WHERE` clause, and the same machinery evaluates `HAVING`, join `ON` conditions, `CHECK` constraints, and the `WHERE` of `UPDATE` and `DELETE`.

```sql
SELECT * FROM employees WHERE salary > 50000 AND dept_id = 1;
```

Selection is not a separate code path: a `WHERE` clause goes through the same parser, binder, optimizer and physical planner as the rest of the query, and ends up as a `Filter` operator, an `IndexScan`, a join condition, or a combination of them.

> The original selection design (a `where_builder` that parsed the WHERE text into a predicate tree, a bytecode VM in `executor/selection.rs`, and a "Select tuples" menu entry) was replaced by this pipeline. Its documentation is in the history of this repository.

## End-to-End Flow

```mermaid
flowchart TB
    A["WHERE text"] -->|rook-parser| B["rook_ast::PredicateNode"]
    B -->|binder| C["Names resolved,<br/>types checked"]
    C -->|logical planner| D["LogicalFilter"]
    D -->|optimizer| E["Folded constants,<br/>pushed below joins and projections"]
    E -->|physical planner| F{"Matches an index?"}
    F -->|yes| G["IndexScan<br/>(+ Filter for the rest)"]
    F -->|no| H["SeqScan + Filter"]
    G --> I["Predicate evaluated per row,<br/>three-valued"]
    H --> I
```

1. **Parse.** rook-parser turns the condition into a `rook_ast::PredicateNode`: `Compare`, `BinaryOp` (`AND`/`OR`), `Not`, `IsNull`, `IsNotNull`, `Between`, `InList`, `Like`, `Exists`, `InSubquery`, `IsDistinctFrom`, `IsBoolean`.
2. **Bind.** The binder (`planner/binder.rs`) resolves each column to `qualifier.column`, or to `OuterColumn` when it belongs to an enclosing query, and reports unknown or ambiguous names. `planner/types.rs` checks that each comparison's sides are comparable and that `LIKE` is applied to a string.
3. **Plan.** The logical planner puts the condition in a `LogicalFilter` above the scans and joins of the `FROM` clause.
4. **Optimize** (`planner/optimizer/`):
   - constant sub-expressions are folded (`salary > 1000 * 50` becomes `salary > 50000`);
   - the filter is split at its `AND`s and each part is pushed as far down as it can go: below projections, sorts and `DISTINCT`, and into the join input whose columns it uses. A condition is never pushed into the NULL-supplying side of an outer join;
   - consecutive filters are merged.
5. **Choose the access path** (`executor/physical/planner/index_scan.rs`). A filter directly above a table scan is matched against the table's indexes. A comparison of an indexed column with a constant becomes an `IndexScan`:

   | Mode | Matches |
   |---|---|
   | `Point` | `col = constant` |
   | `Range` | `col < / <= / > / >= constant`, `BETWEEN`, and both bounds together |
   | `CompositePoint` | equality on every column of a composite index |

   `5 > c` is read as `c < 5`. When a constant does not convert exactly to the column's type (`int_col > 2.5`), the bound is rounded so the scan keeps every row the condition admits. When several indexes match, the most selective mode wins. The whole condition is still evaluated on the rows the index returns, as a `Filter` above the `IndexScan`.
6. **Evaluate.** The `Filter` operator evaluates a `Predicate` (`executor/physical/expr/predicate.rs`) on each row and passes it on only when the result is TRUE.

## Predicate evaluation

The physical `Predicate` and `Expr` types (`executor/physical/expr/`) are built from the AST once per query (`expr_from_ast`) and **bound** to the input's schema (`Predicate::bind`): each column reference becomes `Expr::Slot(i)`, a position in the row, so evaluating a row involves no name lookups.

| AST | Evaluated as |
|---|---|
| `a BETWEEN l AND h` | `a >= l AND a <= h` |
| `a IN (x, y, z)` | `a = x OR a = y OR a = z` |
| `a IN (subquery)` (uncorrelated) | The subquery runs once; its values are kept in a hash set (`InList`), so each row costs one lookup |
| `EXISTS (subquery)` (uncorrelated) | Run once, the result is a constant |
| Correlated `EXISTS` / `IN` / scalar subquery | `CorrelatedLookup` reads the inner side once, into a hash table or through an index on the correlated column, and answers each outer row from it |
| `a LIKE 'p%' [ESCAPE 'c']` | A pattern matcher for `%` and `_`; `LIKE` on a non-string is a type error |
| `a IS DISTINCT FROM b` | NULL-safe inequality |

### Three-valued logic

Predicates return `Some(true)`, `Some(false)` or `None` (UNKNOWN), following SQL:

- A comparison with a NULL operand is UNKNOWN.
- `AND` is FALSE if either side is FALSE, UNKNOWN if either side is UNKNOWN, otherwise TRUE. `OR` is TRUE if either side is TRUE, UNKNOWN if either side is UNKNOWN, otherwise FALSE. `NOT UNKNOWN` is UNKNOWN.
- `AND` stops at a FALSE left side and `OR` at a TRUE one, so the right side is not evaluated.
- `IS [NOT] TRUE/FALSE/UNKNOWN` turn an UNKNOWN into TRUE or FALSE.
- A row passes a `WHERE` only when the predicate is TRUE. A `CHECK` constraint fails only when it is FALSE, so a NULL passes it.

### Comparisons across types

Values of different numeric types compare by value: an `INT` equals a `BIGINT`, a `NUMERIC` or a `DOUBLE PRECISION` with the same value, and `NUMERIC` against an integer is exact. `CHAR` and `VARCHAR` compare as strings. Comparing values of unrelated kinds (a string with a number) is a type error found by the binder.

## In UPDATE and DELETE

`UPDATE` and `DELETE` find their target rows through the same path: `row_select::select_matching_pointers` plans `SELECT * FROM table WHERE <condition>` and collects each matching row's `(page_id, slot_id)`, using an index when one matches. See [How Statements Run](./statements.md#update).

## Seeing the plan

`EXPLAIN` shows where a condition ended up:

```
rookdb (shop)> EXPLAIN SELECT name FROM users WHERE id = 5;
Project (columns=name, est_rows=1)
  Filter (est_rows=1)
    IndexScan (table=users, index=pk_users_id, key_columns=id, mode=Point, key=5)
```

## Source files

| File | Role |
|---|---|
| `rook-parser/src/utils/expr.rs` | SQL condition to `PredicateNode` |
| `src/backend/planner/binder.rs`, `planner/types.rs` | Name resolution and type checks |
| `src/backend/planner/optimizer/` | Constant folding and predicate pushdown |
| `src/backend/executor/physical/planner/index_scan.rs` | Index access path selection |
| `src/backend/executor/physical/expr/convert.rs` | `PredicateNode` to `Predicate` |
| `src/backend/executor/physical/expr/predicate.rs` | `Predicate` and its evaluation |
| `src/backend/executor/physical/operators/filter_project.rs` | `FilterOperator` |
| `src/backend/executor/row_select.rs` | Target rows of `UPDATE` and `DELETE` |
