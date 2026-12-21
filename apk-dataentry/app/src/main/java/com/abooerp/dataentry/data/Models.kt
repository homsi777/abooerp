package com.abooerp.dataentry.data

import com.squareup.moshi.JsonClass

// NOTE: these mirror the API shape this screen layer expects from the
// backend. The /shift/* and /ledger/* endpoints don't exist yet on the
// server — this is the design/screens phase agreed with the manager;
// wiring against real endpoints is the next phase, after printing is
// deliberately left for last.

@JsonClass(generateAdapter = false)
data class ApiResponse<T>(
    val success: Boolean,
    val data: T? = null,
    val error: String? = null,
)

@JsonClass(generateAdapter = false)
data class LoginRequest(val username: String, val password: String)

@JsonClass(generateAdapter = false)
data class SessionData(val accessToken: String, val refreshToken: String)

@JsonClass(generateAdapter = false)
data class UserData(
    val id: String,
    val username: String,
    val fullName: String?,
    val userType: String,
    val branchId: String? = null,
    /** Role code from the server, e.g. "manager_mobile" or "data_entry_mobile". */
    val role: String? = null,
)

@JsonClass(generateAdapter = false)
data class BranchInfo(val id: String, val code: String?, val name: String)

@JsonClass(generateAdapter = false)
data class LoginResponseData(val user: UserData, val session: SessionData)

@JsonClass(generateAdapter = false)
data class AgentQuickCode(
    val id: String,
    val code: String,
    val name: String?,
    val governorate: String?,
    @com.squareup.moshi.Json(name = "is_active") val isActive: Boolean = true,
)

enum class ShiftStatus { NONE, OPEN, PENDING_CONFIRMATION, CONFIRMED, REJECTED }

data class CurrencyBalance(val currencyCode: String, val amount: Double)

data class Shift(
    val id: String,
    val employeeName: String,
    val status: ShiftStatus,
    val openedAt: String,
    val closedAt: String? = null,
    // Cash handed to the employee by the accountant at shift start — kept
    // separate from `balances` (which is opening + collected-today) so the
    // closing summary can show both clearly to the accountant.
    val openingBalances: List<CurrencyBalance> = emptyList(),
    val balances: List<CurrencyBalance> = emptyList(),
    val rowCount: Int = 0,
    val rejectionReason: String? = null,
)

// Real, existing endpoint (same one the desktop app uses): POST
// /daily-ledger/rows/upsert. lineLabel groups rows into a session — tablet
// intake always uses a fixed, distinguishable label so office staff can
// spot and later transfer these rows into a real trip session.
@JsonClass(generateAdapter = false)
data class UpsertLedgerRowRequest(
    val branchId: String,
    val ledgerDate: String,
    val lineLabel: String,
    val rowNo: Int,
    val receiptNo: String? = null,
    /** Company-wide unique number from [ReceiptNumberStore]; this is what
     *  the label's QR carries, so it must never repeat. */
    val tabletReceiptNo: Long? = null,
    val destination: String? = null,
    val parcelType: String? = null,
    val parcelCount: Int? = null,
    val weightKg: Double? = null,
    val senderName: String? = null,
    val receiverName: String? = null,
    /** Receiver phone as typed (server normalises to +963…). Null = leave the stored value untouched. */
    val receiverPhone: String? = null,
    val collectAmountUsd: Double? = null,
    val prepaidAmountUsd: Double? = null,
    val hawalaAmountUsd: Double? = null,
    val transferServiceFeeUsd: Double? = null,
    val notes: String? = null,
)

// Raw daily_ledger_rows DB row as returned by the server (snake_case,
// numeric columns come back as strings from Postgres).
@JsonClass(generateAdapter = false)
data class LedgerRowRemote(
    val id: String,
    @com.squareup.moshi.Json(name = "row_no") val rowNo: Int,
    @com.squareup.moshi.Json(name = "receipt_no") val receiptNo: String?,
    val destination: String?,
    @com.squareup.moshi.Json(name = "parcel_type") val parcelType: String?,
    @com.squareup.moshi.Json(name = "parcel_count") val parcelCount: Int?,
    @com.squareup.moshi.Json(name = "weight_kg") val weightKg: String?,
    @com.squareup.moshi.Json(name = "sender_name") val senderName: String?,
    @com.squareup.moshi.Json(name = "receiver_name") val receiverName: String?,
    @com.squareup.moshi.Json(name = "receiver_phone") val receiverPhone: String? = null,
    @com.squareup.moshi.Json(name = "collect_amount_usd") val collectAmountUsd: String?,
    @com.squareup.moshi.Json(name = "prepaid_amount_usd") val prepaidAmountUsd: String?,
    @com.squareup.moshi.Json(name = "hawala_amount_usd") val hawalaAmountUsd: String?,
    @com.squareup.moshi.Json(name = "transfer_service_fee_usd") val transferServiceFeeUsd: String?,
    val notes: String?,
    @com.squareup.moshi.Json(name = "created_at") val createdAt: String?,
    @com.squareup.moshi.Json(name = "created_by") val createdBy: String? = null,
    @com.squareup.moshi.Json(name = "created_by_name") val createdByName: String? = null,
    @com.squareup.moshi.Json(name = "source_branch_name") val sourceBranchName: String? = null,
)

// Field order mirrors the real desktop ledger table exactly (server of
// truth: ShipmentQuickLedger.tsx columns), so staff moving between the
// tablet and the office PC see the same sequence: goods type, pieces,
// weight, collect, hawala, hawala fee, prepaid, sender, receiver,
// destination, receipt no, notes.
data class LedgerRow(
    val id: String,
    val rowNo: Int = 0,
    val parcelType: String,
    val parcelCount: Int,
    val weightKg: Double,
    val collectAmount: Double,
    val hawalaAmount: Double,
    val hawalaFee: Double,
    val prepaidAmount: Double,
    val senderName: String,
    val receiverName: String,
    val destination: String,
    val receiptNo: String,
    val notes: String,
    val currencyCode: String,
    val createdAt: String,
    val syncStatus: QueuedRowStatus = QueuedRowStatus.SYNCED,
    // Device-only, for the parcel label — see QueuedLedgerRow.
    val senderPhone: String = "",
    val receiverPhone: String = "",
    /** Set only when the customer paid in Syrian pounds. */
    val sypPayment: SypPayment? = null,
    /** yyyy-MM-dd the row belongs to — lets the records sheet filter by day. */
    val ledgerDate: String = "",
    /** "yyyy-MM-dd HH:mm" of the original entry — what receipts/labels print. */
    val enteredAt: String = "",
    /** Why the server rejected this row (only for FAILED rows). */
    val lastError: String? = null,
)

// Offline-first queue: every row is written here THE INSTANT it's entered
// (before any network call), so it survives an app crash/restart even if
// it was never sent. A row moves PENDING -> SYNCED once the server confirms
// it, and — critically — a SYNCED row is never resent, because by then a
// desk reviewer may have already edited it on the office PC; resending
// would silently overwrite that edit. FAILED means the server rejected it
// outright (bad data), which retrying won't fix, so it needs the employee's
// attention instead of being retried forever.
enum class QueuedRowStatus { PENDING, SYNCED, FAILED }

// Real, existing endpoint (same one the agent app uses): GET
// /app/version?platform=android-dataentry — a distinct platform value from
// the agent app's "android" so each app only ever sees its own releases.
@JsonClass(generateAdapter = false)
data class AppVersionInfo(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val changelog: String? = null,
    val mandatory: Boolean = false,
)

// Real, existing endpoint: POST /custody-shifts — opens a custody
// (عهدة) for this employee on the server, replacing the old local-only
// shift state. holderType is always "data_entry_employee" from this app.
@JsonClass(generateAdapter = false)
data class OpeningBalanceRequest(
    val currencyCode: String,
    val amount: Double,
)

@JsonClass(generateAdapter = false)
data class OpenCustodyShiftRequest(
    val branchId: String? = null,
    val holderType: String = "data_entry_employee",
    val holderUserId: String,
    val holderLabel: String? = null,
    val openingBalances: List<OpeningBalanceRequest>,
)

@JsonClass(generateAdapter = false)
data class CustodyBalanceRemote(
    val currencyCode: String,
    val openingAmount: String?,
    val currentAmount: String?,
)

// Raw custody_shifts DB row as returned by the server.
@JsonClass(generateAdapter = false)
data class CustodyShiftRemote(
    val id: String,
    @com.squareup.moshi.Json(name = "holder_user_id") val holderUserId: String?,
    val status: String,
    @com.squareup.moshi.Json(name = "opened_at") val openedAt: String,
    @com.squareup.moshi.Json(name = "closed_at") val closedAt: String?,
    @com.squareup.moshi.Json(name = "rejection_reason") val rejectionReason: String?,
    val balances: List<CustodyBalanceRemote> = emptyList(),
)

@JsonClass(generateAdapter = false)
data class ReserveReceiptNumbersRequest(val count: Int)

@JsonClass(generateAdapter = false)
data class ReservedReceiptNumbers(val numbers: List<Long>)

@JsonClass(generateAdapter = false)
data class ParcelScanRequest(
    val code: Long,
    val deliveredToName: String? = null,
    val notes: String? = null,
)

/** One parcel as the tracking endpoints return it. */
@JsonClass(generateAdapter = false)
data class ParcelRemote(
    val id: String,
    @com.squareup.moshi.Json(name = "tablet_receipt_no") val tabletReceiptNo: Long?,
    @com.squareup.moshi.Json(name = "parcel_status") val parcelStatus: String,
    val statusLabel: String?,
    val destination: String?,
    @com.squareup.moshi.Json(name = "parcel_type") val parcelType: String?,
    @com.squareup.moshi.Json(name = "parcel_count") val parcelCount: Int?,
    @com.squareup.moshi.Json(name = "sender_name") val senderName: String?,
    @com.squareup.moshi.Json(name = "receiver_name") val receiverName: String?,
    @com.squareup.moshi.Json(name = "delivered_to_name") val deliveredToName: String?,
    @com.squareup.moshi.Json(name = "branch_name") val branchName: String?,
)

/**
 * A row the customer actually paid in Syrian pounds. The ledger itself is
 * USD-only — shift totals, reports, everything — so the converted USD is
 * what gets recorded; this keeps what the customer really handed over, and
 * the rate it was converted at, so the receipt can show both and the
 * figure stays auditable months later. The rate is per shipment, not per
 * day: it moves too fast in Syria to reuse yesterday's.
 */
@JsonClass(generateAdapter = false)
data class SypPayment(
    val rate: Double,
    val collectAmount: Double,
    val prepaidAmount: Double,
    val hawalaAmount: Double,
    val hawalaFee: Double,
)

@JsonClass(generateAdapter = false)
data class QueuedLedgerRow(
    val localId: String,
    val request: UpsertLedgerRowRequest,
    val status: QueuedRowStatus,
    val lastError: String? = null,
    val serverId: String? = null,
    val serverCreatedAt: String? = null,
    // Phone numbers live only on the device: daily_ledger_rows has no
    // columns for them, so they are kept here to print on the parcel label
    // rather than being dropped. Defaulted so queue files written by older
    // builds still parse.
    val senderPhone: String = "",
    val receiverPhone: String = "",
    /** Set only when the customer paid in Syrian pounds. */
    val sypPayment: SypPayment? = null,
    /** Exactly what the employee typed in the notes box. [request] carries
     *  the same text plus an audit trace of any pounds conversion, which
     *  the office needs but has no business being printed on the customer's
     *  receipt — the receipt shows the pounds figures in their own fields. */
    val userNotes: String = "",
    /** Device clock at the moment the row was entered. Printing and PDF export
     *  must show THIS, never the moment of printing. 0 = row adopted from the
     *  server (no local entry time known). */
    val enteredAtMillis: Long = 0L,
)
