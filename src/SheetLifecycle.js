/**
 * SheetLifecycle.js
 * Handles sheet schema validation, formula lifecycle cache-clearing, and batch status writebacks.
 */

var SheetLifecycle = (function() {
  var COL_DATE = 'Date';
  var COL_PAYEE = 'Payee';
  var COL_MEMO = 'Memo';
  var COL_OUTFLOW = 'Outflow';
  var COL_INFLOW = 'Inflow';
  var COL_IMPORT_ID = 'YNAB Import ID';
  var COL_STATUS = 'YNAB Status';
  var COL_ID = 'YNAB ID';

  /**
   * Reads row 1 headers into a map of header name -> 1-based column index without mutating the sheet.
   */
  function getHeaderMap(sheet) {
    var lastCol = Math.max(sheet.getLastColumn(), 1);
    var headerRowValues = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
    var map = {};

    for (var c = 0; c < headerRowValues.length; c++) {
      var val = String(headerRowValues[c]).trim();
      if (val) {
        map[val] = c + 1; // 1-based column index
      }
    }

    return map;
  }

  /**
   * Scans row 1 of the sheet to map required column headers to 1-based column indexes.
   * Ensures managed columns (YNAB Status, YNAB ID) are present while preserving user/formula columns.
   */
  function detectHeaders(sheet) {
    var map = getHeaderMap(sheet);

    // Validate required input headers (directly entered or formula-generated, including YNAB Import ID)
    var requiredInputs = [COL_DATE, COL_PAYEE, COL_OUTFLOW, COL_INFLOW, COL_IMPORT_ID];
    for (var i = 0; i < requiredInputs.length; i++) {
      if (!map[requiredInputs[i]]) {
        throw new Error('Required column "' + requiredInputs[i] + '" not found in sheet row 1.');
      }
    }

    var needsFormatting = false;

    // 1. Auto-insert YNAB Status if missing
    if (!map[COL_STATUS]) {
      var nextColStatus = sheet.getLastColumn() + 1;
      sheet.getRange(1, nextColStatus).setValue(COL_STATUS);
      map[COL_STATUS] = nextColStatus;
      needsFormatting = true;
    }

    // 2. Auto-insert YNAB ID if missing
    if (!map[COL_ID]) {
      var nextColId = sheet.getLastColumn() + 1;
      sheet.getRange(1, nextColId).setValue(COL_ID);
      map[COL_ID] = nextColId;
      needsFormatting = true;
    }

    // Check if initial formatting was applied or legacy Import ID column still needs migration
    if (!needsFormatting) {
      var statusNote = sheet.getRange(1, map[COL_STATUS]).getNote();
      var importIdNote = sheet.getRange(1, map[COL_IMPORT_ID]).getNote();
      if (!statusNote || (importIdNote && importIdNote.indexOf('Managed by YNAB Sync.') === 0)) {
        needsFormatting = true;
      }
    }

    if (needsFormatting) {
      formatManagedColumns(sheet, map);
    }

    return map;
  }

  /**
   * Formats a date value (Date object or string) into strict ISO 8601 YYYY-MM-DD
   * using the spreadsheet's configured timezone to prevent date shifts.
   */
  function formatIsoDate(dateVal, timeZone) {
    if (!dateVal) return '';

    // If Date object: format using spreadsheet's timezone via Utilities.formatDate to prevent timezone shifts
    if (Object.prototype.toString.call(dateVal) === '[object Date]') {
      if (isNaN(dateVal.getTime())) return '';
      if (typeof Utilities !== 'undefined' && Utilities.formatDate) {
        return Utilities.formatDate(dateVal, timeZone || 'UTC', 'yyyy-MM-dd');
      }
      var y = dateVal.getFullYear();
      var m = ('0' + (dateVal.getMonth() + 1)).slice(-2);
      var d = ('0' + dateVal.getDate()).slice(-2);
      return y + '-' + m + '-' + d;
    }

    var str = String(dateVal).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
      return str;
    }

    // Swiss/German format: DD.MM.YYYY
    var ddmmyyyy = str.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    if (ddmmyyyy) {
      return ddmmyyyy[3] + '-' + ('0' + ddmmyyyy[2]).slice(-2) + '-' + ('0' + ddmmyyyy[1]).slice(-2);
    }

    // Slash format: DD/MM/YYYY or YYYY/MM/DD
    var yyyymmdd = str.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    if (yyyymmdd) {
      return yyyymmdd[1] + '-' + ('0' + yyyymmdd[2]).slice(-2) + '-' + ('0' + yyyymmdd[3]).slice(-2);
    }
    var slashDdmmyyyy = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (slashDdmmyyyy) {
      return slashDdmmyyyy[3] + '-' + ('0' + slashDdmmyyyy[2]).slice(-2) + '-' + ('0' + slashDdmmyyyy[1]).slice(-2);
    }

    // Attempt parse if date string
    var parsed = new Date(str);
    if (!isNaN(parsed.getTime())) {
      if (typeof Utilities !== 'undefined' && Utilities.formatDate) {
        return Utilities.formatDate(parsed, timeZone || 'UTC', 'yyyy-MM-dd');
      }
      var py = parsed.getFullYear();
      var pm = ('0' + (parsed.getMonth() + 1)).slice(-2);
      var pd = ('0' + parsed.getDate()).slice(-2);
      return py + '-' + pm + '-' + pd;
    }
    return '';
  }

  /**
   * Safely parses a number or numeric string (including currency symbols, commas, or spaces)
   * into a float value.
   */
  function parseAmount(val) {
    if (typeof val === 'number') {
      return isNaN(val) ? 0 : val;
    }
    if (!val) return 0;
    var str = String(val).trim();
    str = str.replace(/[^0-9.,\-+]/g, '');
    if (!str) return 0;

    // Handle European (1.250,50) vs US (1,250.50) number formats
    if (str.indexOf(',') !== -1 && str.indexOf('.') !== -1) {
      if (str.indexOf('.') < str.indexOf(',')) {
        str = str.replace(/\./g, '').replace(',', '.');
      } else {
        str = str.replace(/,/g, '');
      }
    } else if (str.indexOf(',') !== -1) {
      str = str.replace(',', '.');
    }

    var num = parseFloat(str);
    return isNaN(num) ? 0 : num;
  }

  /**
   * Clears the managed status columns (YNAB Status and YNAB ID) for all data rows (row 2 downward).
   * Preserves user/formula-owned columns including YNAB Import ID.
   */
  function clearStatusColumns(sheet, headerMap) {
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return;

    var numRows = lastRow - 1;
    if (headerMap[COL_STATUS]) {
      sheet.getRange(2, headerMap[COL_STATUS], numRows, 1).clearContent();
    }
    if (headerMap[COL_ID]) {
      sheet.getRange(2, headerMap[COL_ID], numRows, 1).clearContent();
    }
  }

  /**
   * Returns true if a row contains transaction data in any core input column
   * (Date, Payee, or a non-zero Outflow/Inflow). Ignores blank rows that only
   * contain formulas evaluating to empty strings (e.g. ARRAYFORMULA/MAP in YNAB Import ID).
   */
  function isTransactionRow(rawDate, rawPayee, rawOutflow, rawInflow) {
    if (rawDate !== '' && rawDate !== null && rawDate !== undefined) {
      if (Object.prototype.toString.call(rawDate) === '[object Date]') {
        if (!isNaN(rawDate.getTime())) return true;
      } else if (String(rawDate).trim() !== '') {
        return true;
      }
    }
    if (rawPayee !== '' && rawPayee !== null && rawPayee !== undefined && String(rawPayee).trim() !== '') {
      return true;
    }
    if (parseAmount(rawOutflow) !== 0 || parseAmount(rawInflow) !== 0) {
      return true;
    }
    return false;
  }

  /**
   * Calculates quick transaction stats for non-blank transaction rows without mutating the sheet.
   */
  function getSheetStats(sheet) {
    var stats = { total: 0, pending: 0, uploaded: 0, duplicate: 0, skipped: 0 };
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return stats;

    var headerMap = getHeaderMap(sheet);
    var dateCol = headerMap[COL_DATE] || 0;
    var payeeCol = headerMap[COL_PAYEE] || 0;
    var outflowCol = headerMap[COL_OUTFLOW] || 0;
    var inflowCol = headerMap[COL_INFLOW] || 0;
    var statusCol = headerMap[COL_STATUS] || 0;

    if (!dateCol && !payeeCol && !outflowCol && !inflowCol) {
      return stats;
    }

    var maxCol = Math.max(dateCol, payeeCol, outflowCol, inflowCol, statusCol);
    var numRows = lastRow - 1;
    var values = sheet.getRange(2, 1, numRows, maxCol).getValues();

    for (var i = 0; i < numRows; i++) {
      var row = values[i];
      var rawDate = dateCol ? row[dateCol - 1] : '';
      var rawPayee = payeeCol ? row[payeeCol - 1] : '';
      var rawOutflow = outflowCol ? row[outflowCol - 1] : '';
      var rawInflow = inflowCol ? row[inflowCol - 1] : '';

      if (!isTransactionRow(rawDate, rawPayee, rawOutflow, rawInflow)) {
        continue;
      }

      stats.total++;
      var stVal = statusCol ? String(row[statusCol - 1] || '').trim() : '';
      if (stVal === 'Uploaded') {
        stats.uploaded++;
      } else if (stVal === 'Duplicate') {
        stats.duplicate++;
      } else if (stVal === 'Skipped') {
        stats.skipped++;
      } else {
        stats.pending++;
      }
    }

    return stats;
  }

  /**
   * Reads all transactions from row 2 down to the last row of the sheet.
   * Parses ISO dates, numeric amounts, and calculates YNAB milliunits.
   */
  function readTransactions(sheet, headerMap) {
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return [];

    var lastCol = sheet.getLastColumn();
    var values = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();

    var dateCol = headerMap[COL_DATE];
    var payeeCol = headerMap[COL_PAYEE];
    var memoCol = headerMap[COL_MEMO] || 0;
    var outflowCol = headerMap[COL_OUTFLOW];
    var inflowCol = headerMap[COL_INFLOW];
    var importIdCol = headerMap[COL_IMPORT_ID] || 0;
    var statusCol = headerMap[COL_STATUS] || 0;
    var idCol = headerMap[COL_ID] || 0;

    // Trim trailing formula-blank rows before fetching display values
    var effectiveRowCount = 0;
    for (var tail = values.length - 1; tail >= 0; tail--) {
      var tailRow = values[tail];
      if (isTransactionRow(tailRow[dateCol - 1], tailRow[payeeCol - 1], tailRow[outflowCol - 1], tailRow[inflowCol - 1])) {
        effectiveRowCount = tail + 1;
        break;
      }
    }
    if (effectiveRowCount === 0) return [];

    // Fetch display values only for the Date column across active rows
    var dateDisplayValues = sheet.getRange(2, dateCol, effectiveRowCount, 1).getDisplayValues();
    var transactions = [];
    var sheetTz = sheet.getParent().getSpreadsheetTimeZone() || 'UTC';

    for (var i = 0; i < effectiveRowCount; i++) {
      var rowNum = i + 2; // 1-based sheet row number
      var row = values[i];

      var rawDate = row[dateCol - 1];
      var rawPayee = row[payeeCol - 1];
      var rawOutflow = row[outflowCol - 1];
      var rawInflow = row[inflowCol - 1];

      // Skip blank rows
      if (!isTransactionRow(rawDate, rawPayee, rawOutflow, rawInflow)) {
        continue;
      }

      var displayDate = String(dateDisplayValues[i][0] || '').trim();
      var rawMemo = memoCol ? row[memoCol - 1] : '';
      var currentImportId = importIdCol ? row[importIdCol - 1] : '';
      var currentStatus = statusCol ? row[statusCol - 1] : '';
      var currentId = idCol ? row[idCol - 1] : '';

      // Prioritize display value if it already represents a strict ISO date (YYYY-MM-DD)
      var isoDate = '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(displayDate)) {
        isoDate = displayDate;
      } else if (rawDate) {
        isoDate = formatIsoDate(rawDate, sheetTz);
      } else if (displayDate) {
        isoDate = formatIsoDate(displayDate, sheetTz);
      }
      var payee = String(rawPayee || '').trim();
      var memo = String(rawMemo || '').trim();

      if (!isoDate) {
        throw new Error('Row ' + rowNum + ' has an invalid Date format. ISO 8601 (YYYY-MM-DD) is required.');
      }

      var outflowNum = Math.abs(parseAmount(rawOutflow));
      var inflowNum = Math.abs(parseAmount(rawInflow));

      // Milliunit calculation: Outflow is negative, Inflow is positive
      var milliunits = Math.round((inflowNum - outflowNum) * 1000);

      transactions.push({
        rowNum: rowNum,
        date: isoDate,
        payee: payee,
        memo: memo,
        outflow: outflowNum,
        inflow: inflowNum,
        milliunits: milliunits,
        importId: String(currentImportId || '').trim(),
        status: String(currentStatus || '').trim(),
        ynabId: String(currentId || '').trim()
      });
    }

    return transactions;
  }

  /**
   * Batch updates YNAB Status and YNAB ID for specific rows in the sheet.
   * Never writes to YNAB Import ID so sheet formulas remain intact.
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   * @param {Array<Object>} updates Array of { rowNum, status, ynabId }
   * @param {Object} headerMap
   */
  function updateRowStatuses(sheet, updates, headerMap) {
    if (!updates || updates.length === 0) return;

    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return;

    var maxUpdateRow = 0;
    for (var u = 0; u < updates.length; u++) {
      if (updates[u].rowNum > maxUpdateRow) {
        maxUpdateRow = updates[u].rowNum;
      }
    }
    var targetLastRow = Math.min(maxUpdateRow, lastRow);
    if (targetLastRow <= 1) return;

    var statusCol = headerMap[COL_STATUS];
    var idCol = headerMap[COL_ID];

    var numRows = targetLastRow - 1;
    var statusRange = statusCol ? sheet.getRange(2, statusCol, numRows, 1) : null;
    var idRange = idCol ? sheet.getRange(2, idCol, numRows, 1) : null;

    var statusValues = statusRange ? statusRange.getValues() : null;
    var idValues = idRange ? idRange.getValues() : null;

    for (var i = 0; i < updates.length; i++) {
      var item = updates[i];
      var idx = item.rowNum - 2;
      if (idx >= 0 && idx < numRows) {
        if (item.status !== undefined && statusValues) {
          statusValues[idx][0] = item.status;
        }
        if (item.ynabId !== undefined && idValues) {
          idValues[idx][0] = item.ynabId;
        }
      }
    }

    if (statusRange) statusRange.setValues(statusValues);
    if (idRange) idRange.setValues(idValues);
  }

  /**
   * Applies visual formatting, conditional formatting rules, and warning protections
   * to the managed columns (YNAB Status, YNAB ID).
   */
  function formatManagedColumns(sheet, headerMap) {
    if (!sheet || !headerMap) return;

    var statusCol = headerMap[COL_STATUS];
    var idCol = headerMap[COL_ID];
    if (!statusCol || !idCol) return;

    var maxRows = sheet.getMaxRows();

    // Migration cleanup: remove stale add-on note on YNAB Import ID if present
    var importIdCol = headerMap[COL_IMPORT_ID];
    if (importIdCol) {
      var headerImportId = sheet.getRange(1, importIdCol);
      var importIdNote = headerImportId.getNote();
      if (importIdNote && importIdNote.indexOf('Managed by YNAB Sync.') === 0) {
        headerImportId.clearNote();
      }
    }

    // 1. Header Styling
    var headerStatus = sheet.getRange(1, statusCol);
    headerStatus.setFontWeight('bold')
      .setBackground('#E8EAED')
      .setFontColor('#202124')
      .setHorizontalAlignment('center')
      .setNote('Managed by YNAB Sync.\nIndicates sync status (Uploaded, Duplicate, Skipped).');

    var headerId = sheet.getRange(1, idCol);
    headerId.setFontWeight('bold')
      .setBackground('#E8EAED')
      .setFontColor('#202124')
      .setHorizontalAlignment('center')
      .setNote('Managed by YNAB Sync.\nUnique transaction identifier generated by YNAB.');

    // 2. Data Rows Styling
    if (maxRows > 1) {
      var numDataRows = maxRows - 1;

      // Status column data range: subtle background, centered
      var statusDataRange = sheet.getRange(2, statusCol, numDataRows, 1);
      statusDataRange.setBackground('#F8F9FA')
        .setHorizontalAlignment('center');

      // ID column data range: subtle background, monospace font, 9pt, muted color
      var idDataRange = sheet.getRange(2, idCol, numDataRows, 1);
      idDataRange.setBackground('#F8F9FA')
        .setFontFamily('Roboto Mono')
        .setFontSize(9)
        .setFontColor('#5F6368')
        .setHorizontalAlignment('left');

      // 3. Conditional Formatting Rules for Status Column
      try {
        var existingRules = sheet.getConditionalFormatRules();
        var currentSheetName = sheet.getName();

        // Filter out existing rules on the status column of this sheet to avoid duplicates
        var cleanRules = existingRules.filter(function(rule) {
          var ranges = rule.getRanges();
          for (var i = 0; i < ranges.length; i++) {
            if (ranges[i].getSheet().getName() === currentSheetName && ranges[i].getColumn() === statusCol) {
              return false;
            }
          }
          return true;
        });

        var ruleUploaded = SpreadsheetApp.newConditionalFormatRule()
          .whenTextEqualTo('Uploaded')
          .setBackground('#E6F4EA')
          .setFontColor('#137333')
          .setRanges([statusDataRange])
          .build();

        var ruleDuplicate = SpreadsheetApp.newConditionalFormatRule()
          .whenTextEqualTo('Duplicate')
          .setBackground('#FCE8E6')
          .setFontColor('#C5221F')
          .setRanges([statusDataRange])
          .build();

        var ruleSkipped = SpreadsheetApp.newConditionalFormatRule()
          .whenTextEqualTo('Skipped')
          .setBackground('#FEF7E0')
          .setFontColor('#B06000')
          .setRanges([statusDataRange])
          .build();

        cleanRules.push(ruleUploaded, ruleDuplicate, ruleSkipped);
        sheet.setConditionalFormatRules(cleanRules);
      } catch (cfErr) {
        // Safe fallback if conditional formatting cannot be applied in current auth context
      }

      // 4. Soft Edit Warning Protection (YNAB Status & YNAB ID only)
      try {
        var protections = sheet.getProtections(SpreadsheetApp.ProtectionType.RANGE);
        var desc = 'YNAB Sync Managed Columns';
        var existingManagedProtections = [];

        for (var p = 0; p < protections.length; p++) {
          if (protections[p].getDescription() === desc) {
            existingManagedProtections.push(protections[p]);
          }
        }

        // Check if existing protections already cover only [statusCol, idCol]
        var needsProtectionUpdate = existingManagedProtections.length === 0;
        if (!needsProtectionUpdate) {
          var protectedCols = {};
          for (var ep = 0; ep < existingManagedProtections.length; ep++) {
            var pRange = existingManagedProtections[ep].getRange();
            var startCol = pRange.getColumn();
            var numCols = pRange.getNumColumns();
            for (var k = 0; k < numCols; k++) {
              protectedCols[startCol + k] = true;
            }
          }
          if (Object.keys(protectedCols).length !== 2 || !protectedCols[statusCol] || !protectedCols[idCol]) {
            needsProtectionUpdate = true;
          }
        }

        if (needsProtectionUpdate) {
          // Remove stale protection (e.g. legacy 3-column protection covering YNAB Import ID)
          for (var rem = 0; rem < existingManagedProtections.length; rem++) {
            existingManagedProtections[rem].remove();
          }

          var cols = [statusCol, idCol].sort(function(a, b) { return a - b; });
          var rangesToProtect = [];
          if (cols[1] - cols[0] === 1) {
            // Contiguous 2 columns
            rangesToProtect.push(sheet.getRange(1, cols[0], maxRows, 2));
          } else {
            rangesToProtect.push(sheet.getRange(1, cols[0], maxRows, 1));
            rangesToProtect.push(sheet.getRange(1, cols[1], maxRows, 1));
          }

          for (var r = 0; r < rangesToProtect.length; r++) {
            var prot = rangesToProtect[r].protect().setDescription(desc);
            prot.setWarningOnly(true);
          }
        }
      } catch (protErr) {
        // Protection may be restricted depending on Google account tier; safely ignore
      }
    }
  }

  return {
    getHeaderMap: getHeaderMap,
    getSheetStats: getSheetStats,
    detectHeaders: detectHeaders,
    formatIsoDate: formatIsoDate,
    clearStatusColumns: clearStatusColumns,
    formatManagedColumns: formatManagedColumns,
    readTransactions: readTransactions,
    updateRowStatuses: updateRowStatuses
  };
})();
