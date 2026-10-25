---
title: Tables and Pages
sidebar_position: 2
---

# Tables and Pages

Each table is a **heap file**, `database/base/{db}/{table}.dat`, made of 8 KB pages. Page 0 is the table header; every page after it is a data page holding rows.

![Logical Layout of a Table File](/assets/Table-Architecture.png)

## The header page

Page 0 starts with a 24-byte `HeaderMetadata` (little-endian); the rest of the page is unused.

| Field | Type | Meaning |
| --- | --- | --- |
| `page_count` | `u32` | Heap pages, including page 0 |
| `fsm_page_count` | `u32` | Pages in the table's free-space map |
| `total_tuples` | `u64` | Live rows |
| `last_vacuum` | `u32` | Unix time of the last `VACUUM` |
| `dead_tuple_count` | `u32` | Deleted rows not yet reclaimed by `VACUUM` |

A new table has two pages: the header and one empty data page.

## Data pages

Data pages use a **slotted-page layout**, as in PostgreSQL: a slot directory grows forward from the page header, row bytes grow backward from the end of the page, and the free space is between them.

![Logical Layout of a Page](/assets/Page-Architecture.png)

| Part | Layout |
|---|---|
| Page header | 8 bytes: `lower` (`u32`, end of the slot directory) and `upper` (`u32`, start of the row data) |
| Slot | 8 bytes: `offset` (`u32`), `length` (`u16`), `flags` (`u16`); bit 0 of `flags` marks a deleted row |
| Number of slots | `(lower - 8) / 8` |
| Free space | `upper - lower` |

Every read checks the header first; a page whose pointers are out of bounds or cross is reported as corrupt.

## How a row's slot changes

A row is addressed by `(page_id, slot_id)` everywhere: index entries, `UPDATE`, `DELETE`. Pages keep that address stable:

- **Insert** writes the row below `upper` and reuses the first free slot, or adds a new one.
- **Delete** only sets the deleted flag; the bytes stay until `VACUUM`.
- **Update** writes a new row of the same length over the old one in place. Any other update deletes the old row and inserts the new one.
- **`VACUUM`** compacts the page: live rows are packed at the end of the page and **keep their slot ids**, so indexes stay valid and are not rebuilt.

## Files that belong to a table

| File | Contents |
|---|---|
| `{table}.dat` | The heap: header page and data pages |
| `{table}.dat.fsm` | The free-space map, used by inserts to find a page with room ([details](./data-directory.md#free-space-map)) |
| `{table}_vm` | The visibility map: one bit per page, set when the page holds no deleted rows, so `VACUUM` can skip it |
| `{table}.{index}.idx` | One B+ tree file per index |
| `{table}.{index}.idx.root` | The index's root page id |
| `{table}.stats` | Planner statistics saved by `ANALYZE` and `VACUUM` |

The code is in `src/backend/heap/` (heap files) and `src/backend/page/` (pages).
