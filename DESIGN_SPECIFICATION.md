# Technical Design Specification: YNAB & Google Sheets Synchronizer

## 1. Executive Summary

This document specifies the technical design, data structures, and algorithms for synchronizing bank transactions from a Google Sheet to **YNAB (You Need A Budget)** using the YNAB REST API v1.

The solution enables users to:
1. Maintain imported bank transactions in a Google Sheet populated directly or via formulas referencing raw bank exports.
2. Link any individual sheet tab to a specific YNAB Budget and Account via an interactive sidebar.
3. Authenticate with YNAB securely using **Personal Access Tokens (PAT)** persisted in private Google `UserProperties` (zero developer app registration, zero redirect URIs, zero session conflicts).
4. Safely handle dynamic formula recalculations and CSV updates while preserving formula-owned columns (including `YNAB Import ID`) and updating only managed status columns (`YNAB Status`, `YNAB ID`).
5. Ensure timezone consistency between Google Sheets local timezone and Apps Script runtime to guarantee exact calendar day agreement.
6. Read and validate sheet-computed `import_id` values (`YNAB Import ID`, max 36 chars) to protect against duplicate uploads without duplicating ID generation logic in code.
7. Maintain a live visual anchor and upload action in a unified sidebar card displaying the most recent YNAB transaction.

---

## 2. Architecture & Distribution Model

### 2.1 Distribution Strategy: Container-Bound Script with Personal Access Tokens

The project is architected as a container-bound **Google Sheets Apps Script**:

```
+---------------------------------------------------------------------------------------+
|                 Container-Bound Script with Personal Access Tokens                    |
|                                                                                       |
|  * Bound directly to Google Sheets with native custom menu: "YNAB Sync".              |
|  * Authentication via YNAB Personal Access Token (PAT):                               |
|      - Generated in YNAB Settings > Developer Settings.                               |
|      - Saved into private UserProperties (never shared across users or sheets).       |
|  * Family / Multi-Sheet Experience:                                                   |
|      1. User makes a copy of the Google Sheet (File > Make a copy).                   |
|      2. Opens menu: YNAB Sync > Open Sidebar.                                         |
|      3. Pastes their personal YNAB token.                                             |
|      4. Ready to link budget & sync immediately.                                      |
+---------------------------------------------------------------------------------------+
```

### 2.2 System Architecture

```
+---------------------------------------------------------------------------------------+
|                                    Google Sheets                                      |
|                                                                                       |
|   +--------------------------+          Formulas          +-----------------------+   |
|   |  Raw CSV Import Tab      | ------------------------>  |  Transactions Tab     |   |
|   |  (Pasted/imported data)  |  (ARRAYFORMULA / FILTER)   |  (ISO Date, Payee,    |   |
|   +--------------------------+                            |   Memo, In/Outflow)   |   |
|                                                           +-----------------------+   |
|                                                                       |               |
|                                                                       |               |
|                             Container-Bound Sync Engine               v               |
|   +-------------------------------------------------------------------------------+   |
|   |  * Sheet Lifecycle Manager: Header detection, timezone formatting, managed    |   |
|   |    column formatting (YNAB Status, YNAB ID) and soft edit protections       |   |
|   |  * Metadata Manager: DeveloperMetadata per Sheet (Budget ID & Account ID)     |   |
|   |  * Auth Manager: Bearer Personal Access Token stored in UserProperties        |   |
|   |  * Batch Uploader: Milliunit math, formula import_id validation, and          |   |
|   |    batch POST upload with duplicate detection                                 |   |
|   +-------------------------------------------------------------------------------+   |
|                  |                                                    ^               |
|          (HTML Service)                                       (YNAB REST API)         |
+------------------+----------------------------------------------------+---------------+
                   |                                                    |
            Sidebar Dialog                                         api.ynab.com
         (Account Destination,                                (Budgets, Accounts,
        Most Recent Record Card,                                  Transactions)
          Sync Action Button)
```

---

## 3. Authentication & Security

### 3.1 Personal Access Token (PAT) Architecture
1. **User Authorization**:
   - The user opens the Add-on sidebar and pastes their PAT from [YNAB Developer Settings](https://app.ynab.com/settings/developer).
   - The token is validated against the `/user` endpoint before saving.
2. **Private Storage**:
   - Stored in `PropertiesService.getUserProperties()`, ensuring complete isolation: each collaborator on a shared Google Sheet uses their own private credentials.
   - Fallback read from `ScriptProperties` if configured for automated single-user environments.
3. **Disconnect / Logout**:
   - Removes stored credentials from `UserProperties` and `ScriptProperties`.

### 3.2 Add-on OAuth Scopes
The Add-on declares minimal, least-privilege scopes in `appsscript.json`:
- `https://www.googleapis.com/auth/spreadsheets.currentonly`: Read and write transaction data and formatting on the active spreadsheet.
- `https://www.googleapis.com/auth/script.external_request`: Connect to `api.ynab.com` for account queries and transaction uploads.
- `https://www.googleapis.com/auth/script.container.ui`: Render sidebar panels, alerts, and modal prompts.

### 3.3 Injection & XSS Mitigations
- All dynamic HTML in `Sidebar.html` is escaped via `escapeHtml()`, encoding `&`, `<`, `>`, `"`, and `'`.
- Budget and Account `<option>` elements are created programmatically using `document.createElement('option')` and `textContent`.

---

## 4. Sheet Schema & Timezone Integrity

### 4.1 Input & Managed Columns
The active sheet requires the following table headers in row 1:

| Header Name | Type | Format / Constraints | Origin | Description |
| :--- | :--- | :--- | :--- | :--- |
| **Date** | String / Date | **ISO 8601 strictly (`YYYY-MM-DD`)** | Direct / Formula | Transaction calendar date |
| **Payee** | String | Text (e.g. `Coop`) | Direct / Formula | Payee name |
| **Memo** | String | Text (Optional) | Direct / Formula | Bank memo or notes |
| **Outflow** | Number | **Numeric only** (e.g. `43.00` or `0`) | Direct / Formula | Debit expense amount |
| **Inflow** | Number | **Numeric only** (e.g. `1250.00` or `0`) | Direct / Formula | Credit deposit amount |
| **YNAB Import ID** | String | Formula-computed `import_id` (max 36 chars, e.g. `YNAB:[milliunits]:[YYYY-MM-DD]:[occurrence]`) | Direct / Formula | Read-only deduplication key; never modified or cleared by script |
| **YNAB Status** | String | Managed (`Uploaded`, `Duplicate`, `Skipped`) | Add-on (Managed) | Synchronization status (blank until uploaded) |
| **YNAB ID** | String | Managed (UUID) | Add-on (Managed) | YNAB UUID (filled on upload; preserved on duplicate) |

### 4.2 Timezone-Safe Date Resolution
- Google Sheets stores dates as timestamps at midnight in the spreadsheet's local timezone (e.g. `2026-10-11 00:00:00 CEST`).
- Because Google Apps Script runtimes frequently execute in UTC (`Etc/UTC`), calling native JavaScript `date.getDate()` can result in a 1-day backward shift (e.g. `22:00 UTC` on the previous day).
- **Resolution Strategy**:
  1. `readTransactions` reads `getDisplayValues()` alongside `getValues()`. If the cell displays a strict ISO date (`YYYY-MM-DD`), it is used directly without Date object conversion.
  2. For Date objects or locale-formatted dates, `formatIsoDate` explicitly evaluates the calendar day using `Utilities.formatDate(dateVal, spreadsheetTimeZone, 'yyyy-MM-dd')`.

---

## 5. Sheet-to-Account Binding

Each sheet tab is bound to a specific YNAB Budget and Account using Google Sheets **Developer Metadata**:
- `YNAB_BUDGET_ID`: Selected YNAB budget UUID.
- `YNAB_BUDGET_NAME`: Display name of budget.
- `YNAB_ACCOUNT_ID`: Selected YNAB account UUID.
- `YNAB_ACCOUNT_NAME`: Display name of account.

The sidebar displays the active connection in the **Account Destination** card:
- `Sheet: [Sheet Name]`
- `YNAB Budget: [Budget Name]`
- `YNAB Account: [Account Name]`

---

## 6. Currency & Milliunit Conversion

YNAB calculates all monetary amounts as integers in **milliunits** ($1.00 = 1000 milliunits).

### Conversion Rules
- Values in `Outflow` and `Inflow` are numeric.
- Outflows represent negative amounts (debts/payments).
- Inflows represent positive amounts (deposits/credits).
- Calculation:
  $$\text{milliunits} = \text{Math.round}\left( (\text{Inflow} - \text{Outflow}) \times 1000 \right)$$
- Examples:
  - Outflow `43.00`, Inflow `0` $\rightarrow$ `-43000` milliunits
  - Outflow `0`, Inflow `1250.00` $\rightarrow$ `1250000` milliunits

---

## 7. Formula-Driven Import ID & Upload Pipeline

### 7.1 Import ID Formula & Validation
The `YNAB Import ID` column is computed by a single spilling Google Sheets formula in row 2 (e.g. `F2`, assuming `Date` in `A`, `Outflow` in `D`, `Inflow` in `E`) using YNAB's official format `YNAB:[milliunit_amount]:[iso_date]:[occurrence]` (max 36 characters):

```excel
=LET(
  dates, A2:A,
  outflows, D2:D,
  inflows, E2:E,
  amounts, ARRAYFORMULA(IF(inflows="", 0, inflows) - IF(outflows="", 0, outflows)),
  keys, ARRAYFORMULA(IF((dates="") + ((outflows="")*(inflows="")), "", "YNAB:" & ROUND(amounts*1000, 0) & ":" & TEXT(dates, "yyyy-mm-dd"))),
  rows, ARRAYFORMULA(ROW(dates)),
  MAP(keys, rows, LAMBDA(k, r, IF(k="", "", k & ":" & SUMPRODUCT((keys=k)*(rows<=r)))))
)
```

Before dispatching to YNAB, `Uploader.uploadAllTransactions` enforces:
* **Zero-amount or blank `YNAB Import ID`**: row is marked `Skipped` and omitted from the upload payload.
* **Formula errors** (e.g. `#VALUE!`, `#REF!`, `#N/A`, `#NAME?`, `#DIV/0!`, `#NUM!`, `#ERROR!`): upload aborts with a row-specific error.
* **Length > 36 characters**: upload aborts with a row-specific error (YNAB API hard limit).
* **Duplicate `import_id` within the same sheet batch**: upload aborts with both conflicting row numbers to prevent misaligned status/UUID writebacks.

### 7.2 Upload & Deduplication Pipeline
1. **Single-Pass Read & Upload**:
   - When **Upload Transactions** is clicked, transactions (including formula-computed `YNAB Import ID` values) are read once and dispatched to YNAB.
2. **Batch POST Request**:
   - Dispatches eligible transactions in chunks of up to 250 items to:
     `POST /v1/budgets/{budget_id}/transactions`
3. **Response Handling**:
   - **Created Rows** (`transaction_ids`): Marked as `Uploaded` with their newly assigned YNAB UUID.
   - **Duplicate Rows** (`duplicate_import_ids`): Marked as `Duplicate` (retaining any existing YNAB ID already on the sheet). No additional API calls are executed.
   - **Skipped Rows** (zero-amount or blank `YNAB Import ID`): Marked as `Skipped`.
   - Only `YNAB Status` and `YNAB ID` are written back; `YNAB Import ID` is never modified.

---

## 8. User Interface & Menu Structure

### 8.1 Google Sheets Menu (`YNAB Sync`)
- **Open Sidebar**: Launches the interactive sidebar.
- **Upload Transactions**: Validates formula-computed Import IDs and uploads all eligible rows.
- **Reset Status Columns**: Clears managed status columns (`YNAB Status`, `YNAB ID`) while preserving `YNAB Import ID` formulas.
- **Log Out from YNAB**: Disconnects authorization and clears stored PAT.

### 8.2 Interactive Sidebar
- **Header**: Live connection badge (`Connected` / `Disconnected`) and Log Out button.
- **Unified Account & Sync Card**:
  - Displays Sheet name, YNAB Budget, and YNAB Account, with Refresh (`↻`), Change, and Unlink buttons (or the Budget/Account picker when unlinked).
  - **Most Recent YNAB Record**: Receipt card previewing the latest transaction in YNAB (Payee, Date, Memo, Amount pill).
  - **Sync Action Section** (shown when linked): Informative status line indicating total/pending transactions and the prominent **`Upload Transactions`** button.
- **Dismissible Alert Banners**: Provides feedback for successes, errors, and info notifications.
- **Activity Log**: Collapsible technical log console.
