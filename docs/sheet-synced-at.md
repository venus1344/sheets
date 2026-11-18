# Sheet-managed "Synced At" column

A per-row timestamp that lives in the spreadsheet and updates itself whenever a
row's data changes — whether the change came from the sync service or was typed
directly into the sheet.

Script: [`docs/apps-script/sheet-synced-at.gs`](./apps-script/sheet-synced-at.gs)

## Column layout

| Tab | Data columns | Synced At | Header cell to add manually |
|---|---|---|---|
| `Incident Import` | `A:E` (Report Date, Type, Reported By, Notes, Incident ID) | `F` | `F1` |
| `Data Import` | `B:F` (Name, Department, Value, Date, Email) | `G` | `G3` |

The sync service is **not** changed by this document: it keeps writing `A:E` and
`B:F`, and never touches the stamp column, so there is no contention.

## Setup

1. Open the spreadsheet → **Extensions → Apps Script**.
2. Replace the contents of `Code.gs` with `docs/apps-script/sheet-synced-at.gs`.
3. Save, then run the `installTriggers` function and authorise it.
   It installs two triggers, applies the date format, and stamps every existing
   row once (that first pass is the "as of now" baseline).
4. Add the header text in the two cells listed above.
5. Leave the hidden `_sync_state` tab alone — it holds the per-row hashes.

## Behaviour

| Event | Result |
|---|---|
| Row appended by the sync | Stamped immediately |
| Row updated by the sync | Stamped immediately |
| Row edited by a person in the sheet | Stamped (this is the case the service cannot see) |
| Row deleted (including by reconciliation) | Its state entry is dropped on the next run |
| Row re-sorted / rows inserted | No restamp — rows are keyed by Incident ID / Email, not row number |
| Nothing changed | No writes, no restamp |

The value is a real date/time (sortable, filterable), displayed in the
spreadsheet's timezone. Set the spreadsheet timezone to **Africa/Nairobi** if the
column should read as EAT; `_sync_state` always records the same instant in UTC.

## Why not `=NOW()`

`NOW()` is volatile: it recalculates on every sheet open, edit and recalculation,
so every row would show the current time rather than the time *that row* last
changed. There is no native `LAST_MODIFIED()` per cell in Google Sheets, so a
script is required.

## Why not server-side

Writing the stamp from the sync service is simpler, but it only knows about
changes the service makes. Edits typed into the sheet by a person — which is
exactly what TERS reviewers do — would leave no trace. The sheet-managed column
covers both writers with one mechanism.

Trade-off: the stamp records **when the change was detected**, not the exact
moment the API write landed. Expect a few seconds of latency from the `onChange`
trigger, and up to 5 minutes in the unlikely case only the fallback timer fires.

## Operational notes

- The script runs as the account that authorised it; that account must retain
  edit access to the spreadsheet.
- Never put a formula in the stamp column — the script owns those cells.
- If the `_sync_state` tab is deleted, the next run treats every row as new and
  restamps the whole tab.
- Trigger quotas are trivial for this workload: one read plus at most one write
  per tab per run, and runs only when something changed.

## Wording for the formal response (§7)

> **Traceability.** Each row in `Incident Import` and `Data Import` carries a
> `Synced At` value, maintained inside the spreadsheet. It is set automatically
> whenever the row's data changes, by the sync service or by a manual edit, and
> is excluded from field-level reconciliation. A hidden `_sync_state` tab retains
> the per-row hash used to detect changes, so the column is reproducible and
> auditable. Values are stored as absolute instants and displayed in the
> spreadsheet timezone (set to Africa/Nairobi for EAT).
