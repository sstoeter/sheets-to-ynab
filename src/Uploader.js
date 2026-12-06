/**
 * Uploader.js
 * Validates formula-provided YNAB import IDs, batches transactions, and uploads to YNAB.
 */

var Uploader = (function() {
  var FORMULA_ERROR_REGEX = /^#(REF!|N\/A|VALUE!|NAME\?|DIV\/0!|NUM!|ERROR!|NULL!)$/i;
  var MAX_IMPORT_ID_LENGTH = 36;

  /**
   * Prepares and uploads transaction rows with sheet-computed Import IDs to YNAB.
   * Zero-amount rows and rows with a blank YNAB Import ID are marked as Skipped.
   *
   * @param {string} budgetId
   * @param {string} accountId
   * @param {Array<Object>} sheetTransactions
   * @return {Object} {
   *   uploadedCount: number,
   *   duplicateCount: number,
   *   updates: Array<{ rowNum, status, ynabId }>
   * }
   */
  function uploadAllTransactions(budgetId, accountId, sheetTransactions) {
    if (!budgetId || !accountId) {
      throw new Error('Budget ID and Account ID are required.');
    }

    var updates = [];
    var payloadItems = [];
    var rowMapping = []; // Tracks payload index to sheet rowNum
    var seenImportIds = {};

    for (var i = 0; i < sheetTransactions.length; i++) {
      var tx = sheetTransactions[i];
      var importId = tx.importId ? String(tx.importId).trim() : '';

      // Skip zero-amount rows and rows with a blank Import ID
      if (tx.milliunits === 0 || !importId) {
        updates.push({
          rowNum: tx.rowNum,
          status: 'Skipped',
          ynabId: ''
        });
        continue;
      }

      if (FORMULA_ERROR_REGEX.test(importId)) {
        throw new Error('Row ' + tx.rowNum + ' has a formula error in YNAB Import ID (' + importId + ').');
      }

      if (importId.length > MAX_IMPORT_ID_LENGTH) {
        throw new Error('Row ' + tx.rowNum + ' has a YNAB Import ID exceeding YNAB\'s ' + MAX_IMPORT_ID_LENGTH + '-character limit (' + importId.length + ' chars).');
      }

      if (seenImportIds[importId]) {
        throw new Error('Duplicate YNAB Import ID "' + importId + '" found on rows ' + seenImportIds[importId] + ' and ' + tx.rowNum + '.');
      }
      seenImportIds[importId] = tx.rowNum;

      payloadItems.push({
        account_id: accountId,
        date: tx.date,
        amount: tx.milliunits,
        payee_name: tx.payee ? tx.payee.substring(0, 100) : null,
        memo: tx.memo ? tx.memo.substring(0, 200) : null,
        cleared: 'cleared',
        approved: false,
        import_id: importId
      });

      rowMapping.push({
        rowNum: tx.rowNum,
        importId: importId,
        existingYnabId: tx.ynabId || ''
      });
    }

    if (payloadItems.length === 0) {
      return {
        uploadedCount: 0,
        duplicateCount: 0,
        updates: updates
      };
    }

    // Dispatch batch upload to YNAB
    var result = YnabClient.postTransactions(budgetId, payloadItems);

    var createdIds = result.transaction_ids || [];
    var duplicateImportIds = result.duplicate_import_ids || [];

    // Map results back to rows
    var dupSet = {};
    for (var d = 0; d < duplicateImportIds.length; d++) {
      dupSet[duplicateImportIds[d]] = true;
    }

    var createdIndex = 0;
    for (var r = 0; r < rowMapping.length; r++) {
      var mapItem = rowMapping[r];
      var isDuplicate = !!dupSet[mapItem.importId];

      if (isDuplicate) {
        updates.push({
          rowNum: mapItem.rowNum,
          status: 'Duplicate',
          ynabId: mapItem.existingYnabId || ''
        });
      } else {
        // Assign created UUID sequentially from YNAB response
        var createdId = (createdIndex < createdIds.length) ? createdIds[createdIndex] : '';
        createdIndex++;
        updates.push({
          rowNum: mapItem.rowNum,
          status: 'Uploaded',
          ynabId: createdId
        });
      }
    }

    return {
      uploadedCount: createdIds.length,
      duplicateCount: duplicateImportIds.length,
      updates: updates
    };
  }

  return {
    uploadAllTransactions: uploadAllTransactions
  };
})();
