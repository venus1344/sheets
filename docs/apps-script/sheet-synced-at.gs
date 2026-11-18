/**
 * Sheet-managed "Synced At" for the TERS tabs.
 *
 * Stamps each row the moment its data changes, so the timestamp lives in the
 * spreadsheet and covers every kind of change — API writes from the sync
 * service AND manual edits typed directly into the sheet, which the service
 * never sees.
 *
 * How it works
 *   1. Reads the data columns of each tab.
 *   2. Hashes each row (SHA-256 of the data cells only — never the stamp column).
 *   3. Compares against the hash recorded in the hidden `_sync_state` tab.
 *   4. Writes the current time into "Synced At" only where the hash changed.
 *
 * Rows are keyed by Incident ID / Email, so inserting or deleting rows does not
 * restamp unrelated rows.
 *
 * Setup: Extensions > Apps Script > paste this file > run `installTriggers`
 * once (authorise when prompted). See docs/sheet-synced-at.md.
 */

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

const STATE_TAB = '_sync_state';
const STAMP_FORMAT = 'yyyy-mm-dd hh:mm:ss';   // rendered in the spreadsheet's timezone
const LOCK_TIMEOUT_MS = 30000;

/** Main entry point — safe to run any number of times. */
function stampChangedRows() {
    const lock = LockService.getDocumentLock();
    if (!lock.tryLock(LOCK_TIMEOUT_MS)) return;      // another run is in flight

    try {
        const book = SpreadsheetApp.getActive();
        const state = loadState(book);
        const next = {};
        const now = new Date();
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
            const stamps = sheet
                .getRange(cfg.dataStartRow, cfg.stampColumn, rowCount, 1)
                .getValues();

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
                    next[key] = previous;               // unchanged: keep the stamp
                    continue;
                }

                stamps[i][0] = now;
                next[key] = { hash, stampedAt: now.toISOString() };
                dirty = true;
                stamped += 1;
            }

            if (dirty) {
                sheet
                    .getRange(cfg.dataStartRow, cfg.stampColumn, rowCount, 1)
                    .setValues(stamps);
            }
        });

        saveState(book, next);

        if (stamped > 0) {
            console.log(`Synced At: stamped ${stamped} row(s)`);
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

    formatStampColumns();
    stampChangedRows();     // first pass: stamp every row as of now
}

/** Applies the date format to the stamp columns. */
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
