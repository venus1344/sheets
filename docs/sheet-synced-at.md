# Sheet-managed "last changed" tracking

A per-record timestamp maintained **inside the spreadsheet**, in its own tab, so
`Incident Import` and `Data Import` keep exactly the shape TERS already relies
on. No column is added to either data tab, no header needs adding, and the sync
service is untouched.

Script: [`docs/apps-script/sheet-synced-at.gs`](./apps-script/sheet-synced-at.gs)

## What it writes

| Tab | Role | Shape |
|---|---|---|
| `_sync_audit` | Created and owned by the script | `Tab │ Record │ Last changed (local) │ Last changed (UTC) │ Fingerprint` |
| `Incident Import` | **Read only** | unchanged: `A:E` |
| `Data Import` | **Read only** | unchanged: `B:F` |

`Record` is the stable key — Incident ID for incidents, Email for users — so
inserting, deleting or sorting rows in the data tabs never restamps neighbours.
`Fingerprint` (a SHA-256 of the row's data cells) is hidden; it is how the script
knows whether a row actually changed.

The sync service is **not** changed by this document: it keeps writing `A:E` and
`B:F`.

## Setup

1. Open the spreadsheet → **Extensions → Apps Script**.
2. Replace the contents of `Code.gs` with `docs/apps-script/sheet-synced-at.gs`.
3. Save, then run `installTriggers` and authorise it.
   That installs two triggers, formats the audit tab and records every row once
   as the "as of now" baseline.
4. Nothing else. There is no column to add to the data tabs.

## Behaviour

| Event | Result |
|---|---|
| Row appended by the sync | Recorded in `_sync_audit` |
| Row updated by the sync | Recorded |
| Row edited by a person in the sheet | Recorded (the case the service cannot see) |
| Row deleted (including by reconciliation) | Entry is dropped on the next run |
| Row re-sorted / rows inserted | No restamp — keyed by Incident ID / Email, not row number |
| Nothing changed | No writes at all |

The audit tab stores the readable local date/time plus the same instant as a UTC
ISO string for unambiguous citation. Set the spreadsheet timezone to
**Africa/Nairobi** if the local column should read as EAT.

## If a visible column is actually wanted

Set `MODE = 'column'` at the top of the script and re-run `installTriggers`. It
then also writes `Incident Import!F` / `Data Import!G` and keeps hashes in a
hidden `_sync_state` tab instead. Only do that if no downstream reader depends
on the current column layout — appending a column is safe, inserting one in the
middle is not.

## Why not `=NOW()`

`NOW()` is volatile: it recalculates on every sheet open, edit and recalculation,
so every row would show the current time rather than the time *that row* last
changed. There is no native `LAST_MODIFIED()` per cell in Google Sheets, so a
script is required.

## Why not server-side

Writing the timestamp from the sync service is simpler, but it only knows about
changes the service makes. Edits typed into the sheet by a person — which is
exactly what TERS reviewers do — would leave no trace. The sheet-managed tab
covers both writers with one mechanism.

Trade-off: the stamp records **when the change was detected**, not the exact
moment the API write landed. Expect a few seconds of latency from the `onChange`
trigger, and up to 5 minutes in the unlikely case only the fallback timer fires.

## Operational notes

- The script runs as the account that authorised it; that account must retain
  edit access to the spreadsheet.
- Leave `_sync_audit` in place. Deleting it makes the next run treat every row as
  new and re-baseline the whole sheet.
- Trigger load is trivial for this workload: one read per data tab per run, and
  writes only to the audit tab, and only when something changed.

## Wording for the formal response (§7)

> **Traceability.** Last-change times for `Incident Import` and `Data Import` are
> maintained inside the spreadsheet in a dedicated `_sync_audit` tab, keyed by
> incident ID and email respectively. Each entry records the local timestamp, the
> equivalent UTC ISO instant and a per-row fingerprint used to detect changes; it
> is updated automatically whether the sync service or a person edits a row, and
> the data tabs keep their existing column layout unchanged.
