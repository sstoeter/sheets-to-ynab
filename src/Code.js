/**
 * Code.js
 * Main entry point and RPC endpoints for the YNAB Google Sheets Editor Add-on.
 */

/**
 * Standard trigger executed when the spreadsheet is opened.
 */
function onOpen(e) {
  SpreadsheetApp.getUi()
    .createMenu('YNAB Sync')
    .addItem('Open Sidebar', 'showSidebar')
    .addSeparator()
    .addItem('Upload Transactions', 'menuUploadTransactions')
    .addItem('Reset Status Columns', 'menuResetStatus')
    .addSeparator()
    .addItem('Log Out from YNAB', 'menuLogOut')
    .addToUi();
}

/**
 * Displays the main Add-on sidebar.
 */
function showSidebar() {
  var html = HtmlService.createHtmlOutputFromFile('Sidebar')
    .setTitle('YNAB Sync')
    .setWidth(340);
  SpreadsheetApp.getUi().showSidebar(html);
}

/**
 * Menu action: Upload Transactions
 */
function menuUploadTransactions() {
  try {
    var result = apiUploadTransactions();
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Upload complete: ' + result.uploadedCount + ' uploaded, ' + result.duplicateCount + ' duplicates.',
      'YNAB Upload'
    );
  } catch (err) {
    SpreadsheetApp.getUi().alert('Upload Error: ' + err.message);
  }
}

/**
 * Menu action: Reset Status
 */
function menuResetStatus() {
  try {
    apiResetStatus();
    SpreadsheetApp.getActiveSpreadsheet().toast('Status columns reset.', 'YNAB Reset');
  } catch (err) {
    SpreadsheetApp.getUi().alert('Error: ' + err.message);
  }
}

/**
 * Menu action: Log Out from YNAB
 */
function menuLogOut() {
  var ui = SpreadsheetApp.getUi();
  var resp = ui.alert(
    'Log Out from YNAB',
    'Are you sure you want to log out and disconnect your YNAB account? You will need to re-enter your Personal Access Token before syncing again.',
    ui.ButtonSet.YES_NO
  );
  if (resp === ui.Button.YES) {
    AuthManager.disconnect();
    SpreadsheetApp.getActiveSpreadsheet().toast('Successfully disconnected from YNAB.', 'YNAB Sync');
  }
}

/* ==========================================================================
   RPC API Methods called from Sidebar.html
   ========================================================================== */

/**
 * Calculates quick transaction stats for non-blank rows without mutating the sheet.
 */
function getQuickSheetStats(sheet) {
  try {
    return SheetLifecycle.getSheetStats(sheet);
  } catch (e) {
    return { total: 0, pending: 0, uploaded: 0, duplicate: 0, skipped: 0 };
  }
}

/**
 * Tab change detector & state sync in a single roundtrip.
 */
function apiCheckActiveSheet(clientSheetName) {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (!sheet) return { changed: false };
  var activeName = sheet.getName();

  if (clientSheetName && activeName === clientSheetName) {
    return { changed: false };
  }

  return {
    changed: true,
    isAuthorized: AuthManager.isAuthorized(),
    activeSheetName: activeName,
    linkedAccount: MetadataManager.getLinkedAccount(sheet),
    stats: getQuickSheetStats(sheet)
  };
}

/**
 * Retrieves the current state of authentication, active sheet, and account link.
 */
function apiGetState() {
  var sheet = SpreadsheetApp.getActiveSheet();
  var sheetName = sheet ? sheet.getName() : 'Unknown';
  var isAuth = AuthManager.isAuthorized();

  var linked = sheet ? MetadataManager.getLinkedAccount(sheet) : null;
  var stats = sheet ? getQuickSheetStats(sheet) : { total: 0, pending: 0, uploaded: 0, duplicate: 0, skipped: 0 };

  return {
    isAuthorized: isAuth,
    activeSheetName: sheetName,
    linkedAccount: linked,
    stats: stats
  };
}

/**
 * Fetches all budgets and accounts for the account linking picker.
 */
function apiGetBudgetsAndAccounts() {
  var budgets = YnabClient.fetchBudgets();
  var result = [];

  for (var i = 0; i < budgets.length; i++) {
    var b = budgets[i];
    var accounts = [];
    try {
      accounts = YnabClient.fetchAccounts(b.id);
    } catch (e) {
      // Skip accounts if inaccessible
    }
    result.push({
      id: b.id,
      name: b.name,
      accounts: accounts.map(function(a) {
        return { id: a.id, name: a.name, type: a.type };
      })
    });
  }

  return result;
}

/**
 * Links the active sheet to the selected YNAB Budget and Account.
 */
function apiLinkActiveSheet(budgetId, budgetName, accountId, accountName) {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (!sheet) throw new Error('No active sheet.');
  MetadataManager.setLinkedAccount(sheet, budgetId, budgetName, accountId, accountName);
  return { success: true };
}

/**
 * Unlinks the active sheet.
 */
function apiUnlinkActiveSheet() {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (!sheet) throw new Error('No active sheet.');
  MetadataManager.clearLinkedAccount(sheet);
  return { success: true };
}

/**
 * Uploads all transaction rows on the active sheet to YNAB using formula-computed YNAB Import IDs.
 */
function apiUploadTransactions() {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (!sheet) throw new Error('No active sheet.');

  var linked = MetadataManager.getLinkedAccount(sheet);
  if (!linked) {
    throw new Error('This sheet tab is not linked to any YNAB account. Please link an account first.');
  }

  var headerMap = SheetLifecycle.detectHeaders(sheet);
  var sheetTxs = SheetLifecycle.readTransactions(sheet, headerMap);

  if (sheetTxs.length === 0) {
    return { uploadedCount: 0, duplicateCount: 0, total: 0 };
  }

  // 1. Dispatch upload to YNAB using sheet-computed Import IDs
  var uploadResult = Uploader.uploadAllTransactions(linked.budgetId, linked.accountId, sheetTxs);

  // 2. Batch update row statuses (Uploaded with YNAB ID, Duplicate, or Skipped)
  if (uploadResult.updates.length > 0) {
    SheetLifecycle.updateRowStatuses(sheet, uploadResult.updates, headerMap);
  }

  return {
    uploadedCount: uploadResult.uploadedCount,
    duplicateCount: uploadResult.duplicateCount,
    total: sheetTxs.length
  };
}

/**
 * Retrieves the most recent YNAB transaction for the linked account on the active sheet.
 */
function apiGetLatestTransaction() {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (!sheet) return null;

  var linked = MetadataManager.getLinkedAccount(sheet);
  if (!linked || !linked.budgetId || !linked.accountId) return null;

  return YnabClient.getLatestAccountTransaction(linked.budgetId, linked.accountId);
}

/**
 * Resets managed status columns (YNAB Status, YNAB ID) on the active sheet.
 * Preserves user/formula-owned columns including YNAB Import ID.
 */
function apiResetStatus() {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (!sheet) throw new Error('No active sheet.');
  var headerMap = SheetLifecycle.detectHeaders(sheet);
  SheetLifecycle.clearStatusColumns(sheet, headerMap);
  SheetLifecycle.formatManagedColumns(sheet, headerMap);
  return { success: true };
}

/**
 * Disconnects YNAB authorization.
 */
function apiDisconnect() {
  AuthManager.disconnect();
  return { success: true };
}



/**
 * Validates and saves a Personal Access Token into UserProperties.
 * @param {string} token
 */
function apiSaveToken(token) {
  if (!token || !token.trim()) {
    throw new Error('Please enter a valid Personal Access Token.');
  }
  var trimmed = token.trim();
  // Strip optional "Bearer " prefix if included
  if (trimmed.toLowerCase().indexOf('bearer ') === 0) {
    trimmed = trimmed.substring(7).trim();
  }
  // Validate token against YNAB API before saving
  YnabClient.validateToken(trimmed);
  // Persist token in private UserProperties
  AuthManager.setAccessToken(trimmed);
  return { success: true };
}
