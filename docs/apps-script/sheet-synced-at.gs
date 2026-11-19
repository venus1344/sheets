/**
 * Sheet-managed "last changed" tracking for the TERS tabs.
 *
 * The timestamp lives in its own tab inside the spreadsheet, NOT as a column on
 * the data tabs, so `Incident Import` (A:E) and `Data Import` (B:F) keep exactly
 * the shape TERS already relies on — no new column, no header to add, nothing for
 * the sync service or a downstream reader to trip over.
 *
 * How it works
 *   1. Reads the data columns of each tab (read-only).
 *   2. Hashes each row (SHA-256 of the data cells).
 *   3. Compares against the hash remembered in the `_sync_audit` tab.
 *   4. Records the current time against the rows whose hash changed.
 *
 * Rows are keyed by Incident ID / Email, so inserting, deleting or sorting rows
 * does not restamp unrelated records.
 *
 * Set MODE to 'column' only if a visible Synced At column on the data tabs is
 * explicitly wanted — see docs/sheet-synced-at.md.
 *
 * Setup: Extensions > Apps Script > paste this file > run `installTriggers`
 * once (authorise when prompted).
 */

// 'sidecar' (default): timestamps live only in the _sync_audit tab.
// 'column': also writes a Synced At column on each data tab.
const MODE = 'sidecar';

const SHEETS = [
    {
        name: 'Incident Import',
        dataStartRow: 2,        // row 1 holds the header
        firstDataColumn: 1,     // A
        dataColumns: 5,         // A..E  (Report Date, Type, Reported By, Notes, Incident ID)
        idColumn: 5,            // E = Incident ID (stable key)
        stampColumn: 6,         // F = Synced At
    },
    {
        name: 'Data Import',
        dataStartRow: 4,        // row 3 holds the header
        firstDataColumn: 2,     // B
        dataColumns: 5,         // B..F  (Name, Department, Value, Date, Email)
        idColumn: 6,            // F = Email (stable key)
        stampColumn: 7,         // G = Synced At
    },
];

const AUDIT_TAB = '_sync_audit';
const STATE_TAB = '_sync_state';
const STAMP_FORMAT = 'yyyy-mm-dd hh:mm:ss';   // rendered in the spreadsheet's timezone
const LOCK_TIMEOUT_MS = 30000;

/** Main entry point — safe to run any number of times. */
function stampChangedRows() {
    const lock = LockService.getDocumentLock();
    if (!lock.tryLock(LOCK_TIMEOUT_MS)) return;      // another run is in flight

    try {
        const book = SpreadsheetApp.getActive();
        const now = new Date();
        const columnMode = MODE === 'column';
        const state = columnMode ? loadState(book) : loadAudit(book);
        const next = {};
        let stamped = 0;

        SHEETS.forEach((cfg) => {
            const sheet = book.getSheetByName(cfg.name);
            if (!sheet) return;

            const lastRow = sheet.getLastRow();
            if (lastRow < cfg.dataStartRow) return;

            const rowCount = lastRow - cfg.dataStartRow + 1;
            const data = sheet
                .getRange(cfg.dataStartRow, cfg.firstDataColumn, rowCount, cfg.dataColumns)
                .getValues();
            const stamps = columnMode
                ? sheet.getRange(cfg.dataStartRow, cfg.stampColumn, rowCount, 1).getValues()
                : null;

            let dirty = false;

            for (let i = 0; i < data.length; i++) {
                const rowData = data[i];
                if (rowData.every(isBlank)) continue;    // skip trailing blanks

                const rowNumber = cfg.dataStartRow + i;
                const idValue = rowData[cfg.idColumn - cfg.firstDataColumn];
                const key = `${cfg.name}::${String(idValue || '').trim() || `row:${rowNumber}`}`;
                const hash = hashRow(rowData);
                const previous = state[key];

                if (previous && previous.hash === hash) {
                    next[key] = previous;               // unchanged: keep the timestamp
                    continue;
                }

                next[key] = { tab: cfg.name, hash, stampedAt: now.toISOString() };
                stamped += 1;

                if (stamps) {
                    stamps[i][0] = now;
                    dirty = true;
                }
            }

            if (dirty) {
                sheet
                    .getRange(cfg.dataStartRow, cfg.stampColumn, rowCount, 1)
                    .setValues(stamps);
            }
        });

        if (columnMode) saveState(book, next);
        else saveAudit(book, next);

        if (stamped > 0) {
            const where = columnMode ? 'data tab column' : AUDIT_TAB;
            console.log(`Last changed: recorded ${stamped} row(s) in ${where}`);
        }
    } finally {
        lock.releaseLock();
    }
}

/**
 * Creates the triggers. Run once from the editor.
 *  - onChange: fires for UI edits and for writes made through the Sheets API.
 *  - every 5 minutes: safety net if a change event is ever missed.
 */
function installTriggers() {
    const book = SpreadsheetApp.getActive();

    ScriptApp.getProjectTriggers()
        .filter((trigger) => trigger.getHandlerFunction() === 'stampChangedRows')
        .forEach((trigger) => ScriptApp.deleteTrigger(trigger));

    ScriptApp.newTrigger('stampChangedRows').forSpreadsheet(book).onChange().create();
    ScriptApp.newTrigger('stampChangedRows').timeBased().everyMinutes(5).create();

    if (MODE === 'column') formatStampColumns();
    else formatAuditTab();

    stampChangedRows();     // first pass: record every row as of now
}

/** Applies the date format to the stamp columns (MODE = 'column' only). */
function formatStampColumns() {
    const book = SpreadsheetApp.getActive();

    SHEETS.forEach((cfg) => {
        const sheet = book.getSheetByName(cfg.name);
        if (!sheet) return;

        const rows = Math.max(sheet.getMaxRows() - cfg.dataStartRow + 1, 1);
        sheet
            .getRange(cfg.dataStartRow, cfg.stampColumn, rows, 1)
            .setNumberFormat(STAMP_FORMAT);
    });
}

/** Applies the date format to the audit tab's display column. */
function formatAuditTab() {
    const sheet = ensureAuditTab(SpreadsheetApp.getActive());
    sheet.getRange(2, 3, Math.max(sheet.getMaxRows() - 1, 1), 1).setNumberFormat(STAMP_FORMAT);
    sheet.hideColumns(5);   // Fingerprint column — machine bookkeeping, not for reading
}

// --- helpers -------------------------------------------------------------

const isBlank = (value) => value === '' || value === null || value === undefined;

/** SHA-256 of the data cells only, so writing the stamp never re-triggers it. */
function hashRow(values) {
    const payload = values
        .map((value) => (value instanceof Date ? value.toISOString() : String(value ?? '')))
        .join('\u0001');

    return Utilities
        .computeDigest(Utilities.DigestAlgorithm.SHA_256, payload)
        .map((byte) => ((byte & 0xff) + 0x100).toString(16).slice(1))
        .join('');
}

function loadState(book) {
    const sheet = ensureStateTab(book);
    const values = sheet.getDataRange().getValues();
    const state = {};

    values.slice(1).forEach((row) => {
        const key = String(row[0] || '');
        if (key) state[key] = { hash: String(row[1] || ''), stampedAt: String(row[2] || '') };
    });

    return state;
}

function saveState(book, state) {
    const sheet = ensureStateTab(book);
    const keys = Object.keys(state).sort();
    const rows = keys.map((key) => [key, state[key].hash, state[key].stampedAt]);

    sheet.clearContents();
    sheet.getRange(1, 1, 1, 3).setValues([['Key', 'Hash', 'Stamped at (UTC)']]);
    if (rows.length) sheet.getRange(2, 1, rows.length, 3).setValues(rows);
}

function ensureStateTab(book) {
    let sheet = book.getSheetByName(STATE_TAB);

    if (!sheet) {
        sheet = book.insertSheet(STATE_TAB);
        sheet.hideSheet();
    }

    return sheet;
}

// --- sidecar audit tab (MODE = 'sidecar') --------------------------------
// Tab | Record | Last changed (local) | Last changed (UTC) | Fingerprint
// The data tabs are only ever read.

function loadAudit(book) {
    const sheet = ensureAuditTab(book);
    const values = sheet.getDataRange().getValues();
    const state = {};

    values.slice(1).forEach((row) => {
        const tab = String(row[0] || '');
        const record = String(row[1] || '');
        if (!tab || !record) return;

        state[`${tab}::${record}`] = {
            tab,
            hash: String(row[4] || ''),
            stampedAt: String(row[3] || ''),
        };
    });

    return state;
}

function saveAudit(book, state) {
    const sheet = ensureAuditTab(book);
    const keys = Object.keys(state).sort();
    const rows = keys.map((key) => {
        const entry = state[key];
        const record = key.split('::').slice(1).join('::');

        return [
            entry.tab || key.split('::')[0],
            record,
            entry.stampedAt ? new Date(entry.stampedAt) : '',
            entry.stampedAt,
            entry.hash,
        ];
    });

    sheet.clearContents();
    sheet.getRange(1, 1, 1, 5).setValues([
        ['Tab', 'Record', 'Last changed (local)', 'Last changed (UTC)', 'Fingerprint'],
    ]);
    if (rows.length) sheet.getRange(2, 1, rows.length, 5).setValues(rows);
}

function ensureAuditTab(book) {
    let sheet = book.getSheetByName(AUDIT_TAB);

    if (!sheet) {
        sheet = book.insertSheet(AUDIT_TAB);
    }

    return sheet;
}