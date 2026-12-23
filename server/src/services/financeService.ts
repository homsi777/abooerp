import { HttpError } from '../utils/errors.js';
import type { DataScope } from '../utils/scope.js';
import { AgentPortalVoucherService } from './agentPortalVoucherService.js';
import { computeBaseAmountUsd } from '../utils/money.js';
import { env } from '../config/env.js';
import { ExchangeRateRepository } from '../repositories/exchangeRateRepository.js';
import { ProfitLossReportService, type ProfitLossReportFilters } from './profitLossReportService.js';
import {
  MonthlyInventoryReportService,
  type MonthlyInventoryFilters,
} from './monthlyInventoryReportService.js';
import {
  AccountingReportsService,
  buildAgentMainBranchReconciliationPackage,
  buildHawalaReconciliationPackage,
  enrichAgentSettlementSummary,
  type AccountingReportFilters,
} from './accountingReportsService.js';
import type { AgentRepository } from '../repositories/agentRepository.js';
import { BilateralReconciliationService } from './bilateralReconciliationService.js';
import type {
  CashboxInput,
  CashboxListFilters,
  DashboardCacheResetAuditRecord,
  DashboardCacheMetricsSnapshot,
  DebitCreditSummaryFilters,
  FinanceRepository,
  AccountStatementFilters,
  PartyAnalyticsFilters,
  PartyLedgerFilters,
  PaymentVoucherInput,
  PartyStatementFilters,
  ReceiptVoucherInput,
  VoucherStatus,
} from '../repositories/financeRepository.js';

const allowedVoucherTransitions: Record<VoucherStatus, VoucherStatus[]> = {
  draft: ['confirmed', 'cancelled'],
  confirmed: ['cancelled'],
  cancelled: [],
};

const DASHBOARD_CACHE_TTL_MS = env.DASHBOARD_CACHE_TTL_MS;

interface DashboardCacheEntry {
  value: any;
  expiresAt: number;
}

interface DashboardCacheMetrics {
  hits: number;
  misses: number;
  inFlightHits: number;
  sets: number;
  invalidations: number;
  evictions: number;
}

interface DashboardCacheResetAuditEntry {
  at: string;
  userId?: string;
  scope: {
    branchId?: string;
    agentId?: string;
  };
  resetCache: boolean;
  resetMetrics: boolean;
  confirm: boolean;
  outcome: 'success' | 'blocked';
  reason?: string;
}

export class FinanceService {
  private readonly dashboardPackageCache = new Map<string, DashboardCacheEntry>();
  private readonly profitLossReportService = new ProfitLossReportService();
  private readonly monthlyInventoryReportService = new MonthlyInventoryReportService();
  private readonly accountingReportsService = new AccountingReportsService();

  private readonly dashboardPackageInFlight = new Map<string, Promise<any>>();

  private readonly dashboardCacheMetrics: DashboardCacheMetrics = {
    hits: 0,
    misses: 0,
    inFlightHits: 0,
    sets: 0,
    invalidations: 0,
    evictions: 0,
  };

  private readonly dashboardCacheResetAudit: DashboardCacheResetAuditEntry[] = [];

  private resetDashboardCacheMetrics() {
    this.dashboardCacheMetrics.hits = 0;
    this.dashboardCacheMetrics.misses = 0;
    this.dashboardCacheMetrics.inFlightHits = 0;
    this.dashboardCacheMetrics.sets = 0;
    this.dashboardCacheMetrics.invalidations = 0;
    this.dashboardCacheMetrics.evictions = 0;
  }

  private readonly exchangeRateRepository = new ExchangeRateRepository();

  private readonly agentPortalVoucherService: AgentPortalVoucherService;
  private bilateralReconciliationService?: BilateralReconciliationService;

  constructor(
    private readonly repository: FinanceRepository,
    private readonly agentRepository?: AgentRepository,
  ) {
    this.agentPortalVoucherService = new AgentPortalVoucherService(this.repository, this);
  }

  agentPortalVouchers() {
    return this.agentPortalVoucherService;
  }

  private async validateConfirmedCashbox(
    cashboxId: string | null | undefined,
    originalCurrency: string,
    companyId: string | undefined,
    scope?: DataScope,
  ) {
    if (!cashboxId) {
      throw new HttpError(400, 'يجب اختيار صندوق لتأكيد السند.');
    }
    if (!companyId) {
      throw new HttpError(400, 'نطاق الشركة مطلوب للتحقق من الصندوق.');
    }
    const box = await this.repository.getCashboxById(cashboxId, { companyId });
    if (!box || String(box.company_id) !== String(companyId)) {
      throw new HttpError(403, 'هذا الصندوق غير مرتبط بحساب الشركة الحالية.');
    }
    if (box.is_active === false) {
      throw new HttpError(400, 'الصندوق غير نشط ولا يمكن استخدامه في السند.');
    }
    if (String(box.currency_code).toUpperCase() !== String(originalCurrency).toUpperCase()) {
      throw new HttpError(400, 'عملة السند لا تطابق عملة الصندوق.');
    }
    if (scope?.financeAgentScope && scope.agentId) {
      if (box.type !== 'AGENT' || String(box.agent_id) !== String(scope.agentId)) {
        throw new HttpError(403, 'هذا الصندوق غير مرتبط بحساب الوكيل الحالي.');
      }
    }
  }

  async resolveExchangeRateToUsd(options: {
    originalCurrency: string;
    exchangeRateToUsd?: number;
    companyId?: string;
    effectiveDate?: string;
    baseCurrency?: string;
  }): Promise<number> {
    const normalizedCurrency = String(options.originalCurrency || '').toUpperCase();
    const baseCurrency = String(options.baseCurrency || 'USD').toUpperCase();
    if (!normalizedCurrency) {
      throw new HttpError(400, 'originalCurrency is required.');
    }
    if (normalizedCurrency === baseCurrency) {
      return 1;
    }

    if (typeof options.exchangeRateToUsd === 'number' && options.exchangeRateToUsd > 0) {
      return options.exchangeRateToUsd;
    }

    if (!options.companyId) {
      throw new HttpError(400, 'Missing company scope to resolve exchange rate.');
    }

    const atDate = options.effectiveDate?.slice(0, 10) ?? new Date().toISOString().slice(0, 10);
    const byDate = await this.exchangeRateRepository.getRateByDateByCode(normalizedCurrency, atDate, options.companyId);
    if (byDate && byDate.rate > 0) {
      return byDate.rate;
    }
    const latest = await this.exchangeRateRepository.getLatestRateByCode(normalizedCurrency, options.companyId);
    if (latest && latest.rate > 0) {
      return latest.rate;
    }
    throw new HttpError(400, `Missing exchange rate for currency ${normalizedCurrency}.`);
  }

  private buildDashboardCacheKey(
    scope?: DataScope,
    options?: (PartyStatementFilters & {
      page?: number;
      pageSize?: number;
      topN?: number;
      tabs?: Array<'statement' | 'comparison' | 'analytics'>;
      comparisonFromAt?: string;
      comparisonToAt?: string;
    }),
  ) {
    const normalizedTabs = [...(options?.tabs?.length ? options.tabs : ['statement', 'comparison', 'analytics'])].sort();
    return JSON.stringify({
      scope: {
        branchId: scope?.branchId ?? null,
        agentId: scope?.agentId ?? null,
      },
      filters: {
        partyType: options?.partyType ?? null,
        partyId: options?.partyId ?? null,
        fromAt: options?.fromAt ?? null,
        toAt: options?.toAt ?? null,
        includeReversals: options?.includeReversals ?? true,
        page: options?.page ?? 1,
        pageSize: options?.pageSize ?? 25,
        topN: options?.topN ?? 5,
        comparisonFromAt: options?.comparisonFromAt ?? null,
        comparisonToAt: options?.comparisonToAt ?? null,
      },
      tabs: normalizedTabs,
    });
  }

  private getDashboardCache(key: string) {
    const existing = this.dashboardPackageCache.get(key);
    if (!existing) return null;
    if (Date.now() >= existing.expiresAt) {
      this.dashboardPackageCache.delete(key);
      this.dashboardCacheMetrics.evictions += 1;
      return null;
    }
    return existing.value;
  }

  private setDashboardCache(key: string, value: any) {
    this.dashboardPackageCache.set(key, {
      value,
      expiresAt: Date.now() + DASHBOARD_CACHE_TTL_MS,
    });
    this.dashboardCacheMetrics.sets += 1;
  }

  private clearDashboardCache(trackInvalidation = true) {
    if (trackInvalidation) {
      this.dashboardCacheMetrics.invalidations += 1;
    }
    this.dashboardPackageCache.clear();
    this.dashboardPackageInFlight.clear();
  }

  private invalidateDashboardCache() {
    this.clearDashboardCache(true);
  }

  private buildDashboardCacheMetricsSnapshot(): DashboardCacheMetricsSnapshot {
    return {
      ttlMs: DASHBOARD_CACHE_TTL_MS,
      resetControl: {
        enabled: env.DASHBOARD_CACHE_RESET_ENABLED,
        requireConfirm: env.DASHBOARD_CACHE_RESET_REQUIRE_CONFIRM,
      },
      cacheEntries: this.dashboardPackageCache.size,
      inFlightEntries: this.dashboardPackageInFlight.size,
      counters: { ...this.dashboardCacheMetrics },
    };
  }

  private async persistDashboardCacheMetrics() {
    await this.repository.saveDashboardCacheMetricsState(this.buildDashboardCacheMetricsSnapshot());
  }

  async getDashboardCacheMetrics() {
    const persisted = await this.repository.getDashboardCacheMetricsState();
    if (!persisted) {
      const snapshot = this.buildDashboardCacheMetricsSnapshot();
      await this.repository.saveDashboardCacheMetricsState(snapshot);
      return snapshot;
    }
    return {
      ttlMs: Number(persisted.ttl_ms),
      resetControl: {
        enabled: Boolean(persisted.reset_enabled),
        requireConfirm: Boolean(persisted.reset_require_confirm),
      },
      cacheEntries: Number(persisted.cache_entries),
      inFlightEntries: Number(persisted.in_flight_entries),
      counters: {
        hits: Number(persisted.hits),
        misses: Number(persisted.misses),
        inFlightHits: Number(persisted.in_flight_hits),
        sets: Number(persisted.sets),
        invalidations: Number(persisted.invalidations),
        evictions: Number(persisted.evictions),
      },
    };
  }

  async getDashboardCacheResetAudit(limit = 20) {
    return this.repository.listDashboardCacheResetAudit(limit);
  }

  async resetDashboardCacheState(
    options?: { resetCache?: boolean; resetMetrics?: boolean; confirm?: boolean },
    context?: { userId?: string; scope?: DataScope },
  ) {
    const resetCache = options?.resetCache ?? true;
    const resetMetrics = options?.resetMetrics ?? true;
    const confirm = options?.confirm ?? false;

    const before = await this.getDashboardCacheMetrics();

    const logResetAudit = async (entry: DashboardCacheResetAuditEntry) => {
      const payload: DashboardCacheResetAuditRecord = {
        userId: entry.userId,
        scope: entry.scope,
        resetCache: entry.resetCache,
        resetMetrics: entry.resetMetrics,
        confirm: entry.confirm,
        outcome: entry.outcome,
        reason: entry.reason,
      };
      await this.repository.logDashboardCacheResetAudit(payload);
    };

    if (!env.DASHBOARD_CACHE_RESET_ENABLED) {
      await logResetAudit({
        at: new Date().toISOString(),
        userId: context?.userId,
        scope: {
          branchId: context?.scope?.branchId,
          agentId: context?.scope?.agentId,
        },
        resetCache,
        resetMetrics,
        confirm,
        outcome: 'blocked',
        reason: 'reset_disabled_by_env',
      });
      throw new HttpError(403, 'Dashboard cache reset is disabled by configuration.');
    }

    if (env.DASHBOARD_CACHE_RESET_REQUIRE_CONFIRM && !confirm) {
      await logResetAudit({
        at: new Date().toISOString(),
        userId: context?.userId,
        scope: {
          branchId: context?.scope?.branchId,
          agentId: context?.scope?.agentId,
        },
        resetCache,
        resetMetrics,
        confirm,
        outcome: 'blocked',
        reason: 'confirmation_required',
      });
      throw new HttpError(403, 'Dashboard cache reset requires explicit confirm=true.');
    }

    if (resetCache) {
      this.clearDashboardCache(false);
    }
    if (resetMetrics) {
      this.resetDashboardCacheMetrics();
    }

    await logResetAudit({
      at: new Date().toISOString(),
      userId: context?.userId,
      scope: {
        branchId: context?.scope?.branchId,
        agentId: context?.scope?.agentId,
      },
      resetCache,
      resetMetrics,
      confirm,
      outcome: 'success',
    });
    await this.persistDashboardCacheMetrics();

    return {
      resetCache,
      resetMetrics,
      confirm,
      before,
      after: await this.getDashboardCacheMetrics(),
    };
  }

  listReceiptVouchers(scope?: DataScope, filters?: { deliveryId?: string }) {
    return this.repository.listReceiptVouchers(scope, filters);
  }

  getReceiptVoucherById(id: string, scope?: DataScope) {
    return this.repository.getReceiptVoucherById(id, scope);
  }

  listPaymentVouchers(scope?: DataScope) {
    return this.repository.listPaymentVouchers(scope);
  }

  getPaymentVoucherById(id: string, scope?: DataScope) {
    return this.repository.getPaymentVoucherById(id, scope);
  }

  listCashboxTransactions(scope?: DataScope) {
    return this.repository.listCashboxTransactions(scope);
  }

  async syncCompanyCashboxes(companyId: string) {
    return this.repository.syncCompanyCashboxes(companyId);
  }

  async listCashboxes(scope?: DataScope, filters?: CashboxListFilters) {
    if (scope?.companyId) {
      await this.repository.syncCompanyCashboxes(scope.companyId);
    }
    return this.repository.listCashboxes(scope, filters);
  }

  getCashboxById(id: string, scope?: DataScope) {
    return this.repository.getCashboxById(id, scope);
  }

  async createCashbox(input: CashboxInput, scope?: DataScope) {
    if (scope?.companyId && input.companyId !== scope.companyId) {
      throw new HttpError(403, 'لا يمكن إنشاء صندوق خارج شركة المستخدم.');
    }
    if (input.openingBalance != null && input.openingBalance < 0) {
      throw new HttpError(400, 'الرصيد الافتتاحي لا يمكن أن يكون سالباً.');
    }
    if (input.type === 'AGENT' && !input.agentId) {
      throw new HttpError(400, 'صندوق الوكيل يتطلب تحديد الوكيل.');
    }
    if (input.type === 'BRANCH' && !input.branchId) {
      throw new HttpError(400, 'صندوق الفرع يتطلب تحديد الفرع.');
    }
    if (input.type === 'COMPANY' && (input.agentId || input.branchId)) {
      throw new HttpError(400, 'صندوق الشركة لا يُربط بفرع أو وكيل.');
    }

    let parentCashboxId: string | null | undefined = input.parentCashboxId;

    if (input.type === 'BRANCH') {
      const branchCode = await this.repository.resolveBranchCode(input.branchId!, input.companyId);
      if (branchCode !== 'BR-ALEPPO') {
        throw new HttpError(
          400,
          'يُسمح فقط بصندوق فرعي واحد مرتبط بفرع حلب الرئيسي (رمز الفرع BR-ALEPPO). باقي الفروع تستخدم صناديق الوكلاء والصندوق العام.',
        );
      }
      const existingBranchCb = await this.repository.findActiveBranchCashboxUsd(input.companyId);
      if (existingBranchCb && String(existingBranchCb.branch_id) !== String(input.branchId)) {
        throw new HttpError(409, 'يوجد صندوق فرعي USD نشط آخر. يُسمح بصندوق فرع حلب واحد فقط.');
      }
      if (parentCashboxId == null) {
        parentCashboxId = await this.ensureCompanyGeneralCashboxUsd(input.companyId);
      }
    } else if (input.type === 'AGENT') {
      if (parentCashboxId == null) {
        parentCashboxId = await this.ensureCompanyGeneralCashboxUsd(input.companyId);
      }
    } else {
      parentCashboxId = null;
    }

    return this.repository.createCashbox({
      ...input,
      parentCashboxId: parentCashboxId ?? null,
    });
  }

  /** إنشاء الصندوق العام USD إن لم يوجد — للشركات الجديدة وربط صناديق الوكلاء */
  async ensureCompanyGeneralCashboxUsd(companyId: string): Promise<string> {
    const found = await this.repository.findDefaultCompanyCashboxUsdId(companyId);
    if (found) return found;
    const row = await this.repository.createCashbox({
      companyId,
      code: 'CASH-GENERAL-USD',
      name: 'الصندوق العام',
      type: 'COMPANY',
      currencyCode: 'USD',
      parentCashboxId: null,
      notes: 'أُنشئ تلقائياً',
    });
    if (!row?.id) {
      throw new HttpError(500, 'تعذر إنشاء الصندوق العام.');
    }
    return String(row.id);
  }

  /** صندوق USD افتراضي لكل وكيل جديد — مرتبط بالصندوق العام */
  async ensureDefaultAgentCashbox(
    companyId: string,
    agent: { id: string; code: string; name: string; branch_id: string | null },
  ) {
    const existing = await this.repository.findAnyAgentCashbox(companyId, agent.id);
    if (existing) return existing;
    const safe = agent.code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40) || 'AGENT';
    const code = `CASH-AG-${safe}-USD`;
    return this.createCashbox(
      {
        companyId,
        branchId: agent.branch_id,
        agentId: agent.id,
        code,
        name: `صندوق ${agent.name}`,
        type: 'AGENT',
        currencyCode: 'USD',
        notes: 'أُنشئ تلقائياً مع الوكيل',
      },
      undefined,
    );
  }

  async updateCashbox(id: string, input: Partial<CashboxInput>, scope?: DataScope) {
    return this.repository.updateCashbox(id, input, scope);
  }

  listCashboxMovementsForCashbox(cashboxId: string, scope?: DataScope) {
    return this.repository.listCashboxMovementsForCashbox(cashboxId, scope);
  }

  getCashboxStatement(
    cashboxId: string,
    scope?: DataScope,
    filters?: { dateFrom?: string; dateTo?: string; transactionType?: 'inflow' | 'outflow' },
  ) {
    return this.repository.getCashboxStatement(cashboxId, scope, filters);
  }

  listPartyFinancialMovements(scope?: DataScope) {
    return this.repository.listPartyFinancialMovements(scope);
  }

  getPartyStatementSummary(scope?: DataScope, filters?: PartyStatementFilters) {
    return this.repository.getPartyStatementSummary(scope, filters);
  }

  listPartyStatementEntries(scope?: DataScope, filters?: PartyStatementFilters) {
    return this.repository.listPartyStatementEntries(scope, filters);
  }

  listPartyLedger(scope?: DataScope, filters?: PartyLedgerFilters) {
    return this.repository.listPartyLedger(scope, filters);
  }

  getPartyCurrencySummary(scope?: DataScope, filters?: PartyStatementFilters) {
    return this.repository.getPartyCurrencySummary(scope, filters);
  }

  getDebitCreditSummary(scope?: DataScope, filters?: DebitCreditSummaryFilters) {
    return this.repository.getDebitCreditSummary(scope, filters);
  }

  getDetailedAccountStatement(scope?: DataScope, filters?: AccountStatementFilters) {
    return this.repository.getDetailedAccountStatement(scope, filters);
  }

  getProfitLossReport(scope?: DataScope, filters?: ProfitLossReportFilters) {
    if (!filters?.fromAt || !filters?.toAt) {
      throw new HttpError(400, 'fromAt and toAt are required for profit and loss report.');
    }
    return this.profitLossReportService.buildReport(scope, filters);
  }

  getMonthlyInventoryReport(scope?: DataScope, filters?: MonthlyInventoryFilters) {
    if (!filters?.dateFrom || !filters?.dateTo) {
      throw new HttpError(400, 'dateFrom and dateTo are required for monthly inventory report.');
    }
    return this.monthlyInventoryReportService.buildReport(scope, filters);
  }

  getMonthlyInventoryPartyDetail(
    scope?: DataScope,
    filters?: MonthlyInventoryFilters & {
      partyId?: string | null;
      partyType?: 'agent' | 'unassigned';
      partyName?: string;
    },
  ) {
    if (!filters?.dateFrom || !filters?.dateTo) {
      throw new HttpError(400, 'dateFrom and dateTo are required for monthly inventory detail.');
    }
    if (!filters.partyType) {
      throw new HttpError(400, 'partyType is required for monthly inventory detail.');
    }
    return this.monthlyInventoryReportService.buildPartyDetail(scope, {
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      branchId: filters.branchId,
      partyId: filters.partyId,
      partyType: filters.partyType,
      partyName: filters.partyName,
    });
  }

  async getPartyStatementPackage(
    scope?: DataScope,
    filters?: PartyStatementFilters & { page?: number; pageSize?: number },
  ) {
    const [summary, currencySummary, ledger] = await Promise.all([
      this.repository.getPartyStatementSummary(scope, filters),
      this.repository.getPartyCurrencySummary(scope, filters),
      this.repository.listPartyLedger(scope, filters),
    ]);

    return {
      summary,
      currencySummary,
      ledger,
    };
  }

  async getPartyStatementComparison(
    scope?: DataScope,
    filters?: PartyStatementFilters & { fromAt?: string; toAt?: string },
  ) {
    if (!filters?.fromAt || !filters?.toAt) {
      throw new HttpError(400, 'fromAt and toAt are required for statement comparison.');
    }

    const currentFromMs = Date.parse(filters.fromAt);
    const currentToMs = Date.parse(filters.toAt);
    if (Number.isNaN(currentFromMs) || Number.isNaN(currentToMs) || currentToMs < currentFromMs) {
      throw new HttpError(400, 'Invalid comparison period range.');
    }

    const durationMs = currentToMs - currentFromMs;
    const previousToMs = currentFromMs - 1;
    const previousFromMs = previousToMs - durationMs;

    const previousFilters: PartyStatementFilters = {
      ...filters,
      fromAt: new Date(previousFromMs).toISOString(),
      toAt: new Date(previousToMs).toISOString(),
    };

    const [current, previous] = await Promise.all([
      this.repository.getPartyStatementSummary(scope, filters),
      this.repository.getPartyStatementSummary(scope, previousFilters),
    ]);

    const currentClosing = Number(current?.closing_balance_usd || 0);
    const previousClosing = Number(previous?.closing_balance_usd || 0);

    return {
      currentPeriod: {
        fromAt: filters.fromAt,
        toAt: filters.toAt,
        summary: current,
      },
      previousPeriod: {
        fromAt: previousFilters.fromAt,
        toAt: previousFilters.toAt,
        summary: previous,
      },
      delta: {
        closing_balance_usd: currentClosing - previousClosing,
        current_closing_balance_usd: currentClosing,
        previous_closing_balance_usd: previousClosing,
      },
    };
  }

  getPartyAnalyticsSnapshot(scope?: DataScope, filters?: PartyAnalyticsFilters) {
    return this.repository.getPartyAnalyticsSnapshot(scope, filters);
  }

  async getPartyDashboardPackage(
    scope?: DataScope,
    options?: (PartyStatementFilters & {
      page?: number;
      pageSize?: number;
      topN?: number;
      tabs?: Array<'statement' | 'comparison' | 'analytics'>;
      comparisonFromAt?: string;
      comparisonToAt?: string;
    }),
  ) {
    const cacheKey = this.buildDashboardCacheKey(scope, options);
    const cached = this.getDashboardCache(cacheKey);
    if (cached) {
      this.dashboardCacheMetrics.hits += 1;
      await this.persistDashboardCacheMetrics();
      return cached;
    }
    this.dashboardCacheMetrics.misses += 1;
    await this.persistDashboardCacheMetrics();

    const pending = this.dashboardPackageInFlight.get(cacheKey);
    if (pending) {
      this.dashboardCacheMetrics.inFlightHits += 1;
      await this.persistDashboardCacheMetrics();
      return pending;
    }

    const tabs = new Set(options?.tabs?.length ? options.tabs : ['statement', 'comparison', 'analytics']);
    const task = (async () => {
      const statementPromise = tabs.has('statement')
        ? this.getPartyStatementPackage(scope, options)
        : Promise.resolve(null);

      const analyticsPromise = tabs.has('analytics')
        ? this.getPartyAnalyticsSnapshot(scope, options)
        : Promise.resolve(null);

      const comparisonPromise = tabs.has('comparison')
        ? this.getPartyStatementComparison(scope, {
            ...options,
            fromAt: options?.comparisonFromAt,
            toAt: options?.comparisonToAt,
          })
        : Promise.resolve(null);

      const [statement, analytics, comparison] = await Promise.all([
        statementPromise,
        analyticsPromise,
        comparisonPromise,
      ]);

      return {
        tabs: {
          statement: tabs.has('statement'),
          analytics: tabs.has('analytics'),
          comparison: tabs.has('comparison'),
        },
        statement,
        analytics,
        comparison,
      };
    })();

    this.dashboardPackageInFlight.set(cacheKey, task);
    try {
      const result = await task;
      this.setDashboardCache(cacheKey, result);
      await this.persistDashboardCacheMetrics();
      return result;
    } finally {
      this.dashboardPackageInFlight.delete(cacheKey);
      await this.persistDashboardCacheMetrics();
    }
  }

  async createReceiptVoucher(
    input: ReceiptVoucherInput,
    scope?: DataScope,
    fxContext?: { companyId?: string; baseCurrency?: string; effectiveDate?: string },
  ) {
    if (scope?.branchId && input.branchId && input.branchId !== scope.branchId) {
      throw new HttpError(403, 'Cannot create receipt voucher outside scoped branch.');
    }
    if (scope?.agentId && input.agentId && input.agentId !== scope.agentId) {
      throw new HttpError(403, 'Cannot create receipt voucher outside scoped agent.');
    }
    await this.assertDateNotInClosedPeriod(input.companyId ?? fxContext?.companyId ?? scope?.companyId, input.createdAt, input.branchId ?? scope?.branchId);

    const exchangeRateToUsd = await this.resolveExchangeRateToUsd({
      originalCurrency: input.originalCurrency,
      exchangeRateToUsd: input.exchangeRateToUsd,
      companyId: fxContext?.companyId,
      effectiveDate: fxContext?.effectiveDate,
      baseCurrency: fxContext?.baseCurrency,
    });

    const payload = {
      ...input,
      status: input.status || 'draft',
      exchangeRateToUsd,
      baseAmountUsd: computeBaseAmountUsd(input.originalAmount, exchangeRateToUsd),
      companyId: input.companyId ?? fxContext?.companyId,
      branchId: input.branchId ?? scope?.branchId,
      agentId: input.agentId ?? scope?.agentId,
    };
    if (payload.status === 'confirmed') {
      const internalPayment = ['expense', 'salary_record', 'cashbox_transfer', 'manual_party', 'agent_remittance', 'agent_receipt_from_branch'].includes(String(payload.relatedEntityType ?? ''));
      if (!internalPayment && !payload.customerId && !payload.senderReceiverId && !payload.agentId) {
        throw new HttpError(400, 'يجب اختيار الجهة المعنية قبل تأكيد السند.');
      }
      await this.validateConfirmedCashbox(payload.cashboxId, payload.originalCurrency, fxContext?.companyId, scope);
    }
    const created = await this.repository.createReceiptVoucher(payload);
    this.invalidateDashboardCache();
    await this.persistDashboardCacheMetrics();
    return created;
  }

  async updateReceiptVoucher(
    id: string,
    payload: Partial<ReceiptVoucherInput>,
    scope?: DataScope,
    fxContext?: { companyId?: string; baseCurrency?: string; effectiveDate?: string },
  ) {
    const existing = await this.repository.getReceiptVoucherById(id, scope);
    if (!existing) return null;

    if (payload.createdAt && existing.status !== 'draft') {
      throw new HttpError(400, 'لا يمكن تغيير تاريخ سند مؤكد أو ملغى.');
    }

    const nextStatus = (payload.status ?? existing.status) as VoucherStatus;
    const nextCashboxId =
      existing.status === 'draft' && payload.cashboxId !== undefined ? payload.cashboxId : existing.cashbox_id;
    const nextCurrency = payload.originalCurrency ?? existing.original_currency;
    if (nextStatus === 'confirmed') {
      const nextCustomerId = payload.customerId ?? existing.customer_id;
      const nextSenderReceiverId = payload.senderReceiverId ?? existing.sender_receiver_id;
      const nextAgentId = payload.agentId ?? existing.agent_id;
      const internalPayment = ['expense', 'salary_record', 'cashbox_transfer', 'manual_party', 'agent_remittance', 'agent_receipt_from_branch'].includes(String(payload.relatedEntityType ?? existing.related_entity_type ?? ''));
      if (!internalPayment && !nextCustomerId && !nextSenderReceiverId && !nextAgentId) {
        throw new HttpError(400, 'يجب اختيار الجهة المعنية قبل تأكيد السند.');
      }
      await this.validateConfirmedCashbox(
        nextCashboxId as string | null | undefined,
        String(nextCurrency),
        fxContext?.companyId,
        scope,
      );
    }

    if (payload.status) {
      const current = existing.status as VoucherStatus;
      const next = payload.status;
      if (current !== next && !allowedVoucherTransitions[current]?.includes(next)) {
        throw new HttpError(400, `Invalid receipt voucher status transition: ${current} -> ${next}`);
      }
    }

    const updatePayload = { ...payload };
    if (
      typeof payload.originalAmount === 'number' ||
      typeof payload.exchangeRateToUsd === 'number' ||
      typeof payload.originalCurrency === 'string'
    ) {
      const originalAmount = typeof payload.originalAmount === 'number' ? payload.originalAmount : Number(existing.original_amount);
      const originalCurrency = typeof payload.originalCurrency === 'string' ? payload.originalCurrency : String(existing.original_currency);
      const exchangeRateToUsd = await this.resolveExchangeRateToUsd({
        originalCurrency,
        exchangeRateToUsd: typeof payload.exchangeRateToUsd === 'number' ? payload.exchangeRateToUsd : undefined,
        companyId: fxContext?.companyId,
        effectiveDate: fxContext?.effectiveDate,
        baseCurrency: fxContext?.baseCurrency,
      });
      updatePayload.exchangeRateToUsd = exchangeRateToUsd;
      updatePayload.baseAmountUsd = computeBaseAmountUsd(originalAmount, exchangeRateToUsd);
    }
    const updated = await this.repository.updateReceiptVoucher(id, updatePayload, scope);
    if (!updated && payload.expectedUpdatedAt) {
      const latest = await this.repository.getReceiptVoucherById(id, scope);
      if (latest) {
        throw new HttpError(409, 'Receipt voucher was modified by another operation. Reload and retry.');
      }
    }
    if (updated) this.invalidateDashboardCache();
    if (updated) await this.persistDashboardCacheMetrics();
    return updated;
  }

  async createPaymentVoucher(
    input: PaymentVoucherInput,
    scope?: DataScope,
    fxContext?: { companyId?: string; baseCurrency?: string; effectiveDate?: string },
  ) {
    if (scope?.branchId && input.branchId && input.branchId !== scope.branchId) {
      throw new HttpError(403, 'Cannot create payment voucher outside scoped branch.');
    }
    if (scope?.agentId && input.agentId && input.agentId !== scope.agentId) {
      throw new HttpError(403, 'Cannot create payment voucher outside scoped agent.');
    }
    await this.assertDateNotInClosedPeriod(input.companyId ?? fxContext?.companyId ?? scope?.companyId, input.createdAt, input.branchId ?? scope?.branchId);

    const exchangeRateToUsd = await this.resolveExchangeRateToUsd({
      originalCurrency: input.originalCurrency,
      exchangeRateToUsd: input.exchangeRateToUsd,
      companyId: fxContext?.companyId,
      effectiveDate: fxContext?.effectiveDate,
      baseCurrency: fxContext?.baseCurrency,
    });

    const payload = {
      ...input,
      status: input.status || 'draft',
      exchangeRateToUsd,
      baseAmountUsd: computeBaseAmountUsd(input.originalAmount, exchangeRateToUsd),
      companyId: input.companyId ?? fxContext?.companyId,
      branchId: input.branchId ?? scope?.branchId,
      agentId: input.agentId ?? scope?.agentId,
    };
    if (payload.status === 'confirmed') {
      const isInternalPayment =
        payload.relatedEntityType === 'expense' ||
        payload.relatedEntityType === 'salary_record' ||
        payload.relatedEntityType === 'cashbox_transfer' ||
        payload.relatedEntityType === 'manual_party' ||
        payload.relatedEntityType === 'agent_remittance' ||
        payload.relatedEntityType === 'agent_receipt_from_branch';
      if (!isInternalPayment && !payload.customerId && !payload.senderReceiverId && !payload.agentId) {
        throw new HttpError(400, 'يجب اختيار الجهة المعنية قبل تأكيد السند.');
      }
      await this.validateConfirmedCashbox(payload.cashboxId, payload.originalCurrency, fxContext?.companyId, scope);
    }
    const created = await this.repository.createPaymentVoucher(payload);
    this.invalidateDashboardCache();
    await this.persistDashboardCacheMetrics();
    return created;
  }

  async updatePaymentVoucher(
    id: string,
    payload: Partial<PaymentVoucherInput>,
    scope?: DataScope,
    fxContext?: { companyId?: string; baseCurrency?: string; effectiveDate?: string },
  ) {
    const existing = await this.repository.getPaymentVoucherById(id, scope);
    if (!existing) return null;

    if (payload.createdAt && existing.status !== 'draft') {
      throw new HttpError(400, 'لا يمكن تغيير تاريخ سند مؤكد أو ملغى.');
    }

    const nextStatus = (payload.status ?? existing.status) as VoucherStatus;
    const nextCashboxId =
      existing.status === 'draft' && payload.cashboxId !== undefined ? payload.cashboxId : existing.cashbox_id;
    const nextCurrency = payload.originalCurrency ?? existing.original_currency;
    if (nextStatus === 'confirmed') {
      const nextCustomerId = payload.customerId ?? existing.customer_id;
      const nextSenderReceiverId = payload.senderReceiverId ?? existing.sender_receiver_id;
      const nextAgentId = payload.agentId ?? existing.agent_id;
      const nextRelatedEntityType = payload.relatedEntityType ?? existing.related_entity_type;
      const isInternalPayment =
        nextRelatedEntityType === 'expense' ||
        nextRelatedEntityType === 'salary_record' ||
        nextRelatedEntityType === 'cashbox_transfer' ||
        nextRelatedEntityType === 'manual_party' ||
        nextRelatedEntityType === 'agent_remittance' ||
        nextRelatedEntityType === 'agent_receipt_from_branch';
      if (!isInternalPayment && !nextCustomerId && !nextSenderReceiverId && !nextAgentId) {
        throw new HttpError(400, 'يجب اختيار الجهة المعنية قبل تأكيد السند.');
      }
      await this.validateConfirmedCashbox(
        nextCashboxId as string | null | undefined,
        String(nextCurrency),
        fxContext?.companyId,
        scope,
      );
    }

    if (payload.status) {
      const current = existing.status as VoucherStatus;
      const next = payload.status;
      if (current !== next && !allowedVoucherTransitions[current]?.includes(next)) {
        throw new HttpError(400, `Invalid payment voucher status transition: ${current} -> ${next}`);
      }
    }

    const movingToConfirmed =
      existing.status === 'draft' && (payload.status ?? existing.status) === 'confirmed';
    if (
      movingToConfirmed &&
      this.agentPortalVoucherService.isAgentPortalSettlementType(existing.related_entity_type)
    ) {
      const updated = await this.agentPortalVoucherService.confirmDraftPaymentVoucher(id, scope, {
        companyId: fxContext?.companyId,
        baseCurrency: fxContext?.baseCurrency,
        actorUserId: undefined,
      });
      if (updated) {
        this.invalidateDashboardCache();
        await this.persistDashboardCacheMetrics();
      }
      return updated;
    }

    const updatePayload = { ...payload };
    if (
      typeof payload.originalAmount === 'number' ||
      typeof payload.exchangeRateToUsd === 'number' ||
      typeof payload.originalCurrency === 'string'
    ) {
      const originalAmount = typeof payload.originalAmount === 'number' ? payload.originalAmount : Number(existing.original_amount);
      const originalCurrency = typeof payload.originalCurrency === 'string' ? payload.originalCurrency : String(existing.original_currency);
      const exchangeRateToUsd = await this.resolveExchangeRateToUsd({
        originalCurrency,
        exchangeRateToUsd: typeof payload.exchangeRateToUsd === 'number' ? payload.exchangeRateToUsd : undefined,
        companyId: fxContext?.companyId,
        effectiveDate: fxContext?.effectiveDate,
        baseCurrency: fxContext?.baseCurrency,
      });
      updatePayload.exchangeRateToUsd = exchangeRateToUsd;
      updatePayload.baseAmountUsd = computeBaseAmountUsd(originalAmount, exchangeRateToUsd);
    }
    const updated = await this.repository.updatePaymentVoucher(id, updatePayload, scope);
    if (!updated && payload.expectedUpdatedAt) {
      const latest = await this.repository.getPaymentVoucherById(id, scope);
      if (latest) {
        throw new HttpError(409, 'Payment voucher was modified by another operation. Reload and retry.');
      }
    }
    if (updated) this.invalidateDashboardCache();
    if (updated) await this.persistDashboardCacheMetrics();
    return updated;
  }

  async autoGenerateReceiptFromDelivery(deliveryId: string, createdByUserId?: string, throwOnDuplicate = true) {
    const result = await this.repository.autoGenerateReceiptFromDelivery(deliveryId, createdByUserId, { throwOnDuplicate });
    this.invalidateDashboardCache();
    await this.persistDashboardCacheMetrics();
    return result;
  }

  getTrialBalanceReport(scope?: DataScope, filters?: AccountingReportFilters) {
    return this.accountingReportsService.getTrialBalance(scope, filters ?? {});
  }

  getBalanceSheetReport(scope?: DataScope, filters?: AccountingReportFilters) {
    return this.accountingReportsService.getBalanceSheet(scope, filters ?? {});
  }

  listAccountingPeriodClosures(scope?: DataScope, limit?: number) {
    return this.accountingReportsService.listPeriodClosures(scope, limit);
  }

  closeAccountingPeriod(
    scope: DataScope | undefined,
    input: {
      periodStart: string;
      periodEnd: string;
      branchId?: string | null;
      currencyCode?: string;
      notes?: string;
      closedByUserId?: string | null;
    },
  ) {
    return this.accountingReportsService.closePeriod(scope, input);
  }

  async isAccountingDateClosed(companyId: string, dateIso: string, branchId?: string | null) {
    return this.accountingReportsService.isDateInClosedPeriod(companyId, dateIso, branchId);
  }

  private async assertDateNotInClosedPeriod(
    companyId: string | undefined,
    dateIso: string | undefined,
    branchId?: string | null,
  ) {
    if (!companyId) return;
    const effectiveDate = (dateIso || new Date().toISOString()).slice(0, 10);
    const closed = await this.accountingReportsService.isDateInClosedPeriod(companyId, effectiveDate, branchId);
    if (closed) {
      throw new HttpError(409, `لا يمكن تنفيذ هذه الحركة لأن التاريخ (${effectiveDate}) يقع ضمن فترة محاسبية مغلقة.`);
    }
  }

  async getAgentSettlementPackage(companyId: string, agentId: string, options?: AccountingReportFilters & { currencyCode?: string }) {
    if (!this.agentRepository) throw new HttpError(500, 'Agent settlement is not configured.');
    const raw = await this.agentRepository.getAgentFinancialStatement(companyId, agentId, {
      currencyCode: options?.currencyCode,
      fromAt: options?.fromAt,
      toAt: options?.toAt,
    });
    if (!raw) return null;
    return enrichAgentSettlementSummary(raw);
  }

  async getHawalaReconciliationPackage(companyId: string, agentId: string, options?: AccountingReportFilters & { currencyCode?: string }) {
    if (!this.agentRepository) throw new HttpError(500, 'Hawala reconciliation is not configured.');
    const raw = await this.agentRepository.getAgentFinancialStatement(companyId, agentId, {
      currencyCode: options?.currencyCode,
      fromAt: options?.fromAt,
      toAt: options?.toAt,
    });
    if (!raw) return null;
    return buildHawalaReconciliationPackage(raw);
  }

  async getAgentBranchReconciliationPackage(
    companyId: string,
    agentId: string,
    options?: AccountingReportFilters & { currencyCode?: string },
  ) {
    if (!this.agentRepository) throw new HttpError(500, 'Agent branch reconciliation is not configured.');
    const raw = await this.agentRepository.getAgentFinancialStatement(companyId, agentId, {
      currencyCode: options?.currencyCode,
      fromAt: options?.fromAt,
      toAt: options?.toAt,
    });
    if (!raw) return null;
    return buildAgentMainBranchReconciliationPackage(raw);
  }

  private bilateralService() {
    if (!this.agentRepository) {
      throw new HttpError(500, 'Bilateral reconciliation is not configured.');
    }
    if (!this.bilateralReconciliationService) {
      this.bilateralReconciliationService = new BilateralReconciliationService(this.agentRepository);
    }
    return this.bilateralReconciliationService;
  }

  async getBilateralReconciliationPreview(
    companyId: string,
    agentId: string,
    options?: { fromAt?: string; toAt?: string; currencyCode?: string },
  ) {
    return this.bilateralService().getPreview(companyId, agentId, options);
  }

  async listBilateralReconciliations(companyId: string, agentId: string) {
    return this.bilateralService().list(companyId, agentId);
  }

  async getBilateralReconciliationById(companyId: string, id: string) {
    return this.bilateralService().getById(companyId, id);
  }

  async getBilateralDiscrepancyReport(companyId: string, agentId: string, currencyCode?: string) {
    return this.bilateralService().getDiscrepancyReport(companyId, agentId, currencyCode);
  }

  async getBilateralBalanceHistoryReport(companyId: string, agentId: string, currencyCode?: string) {
    return this.bilateralService().getBalanceHistoryReport(companyId, agentId, currencyCode);
  }

  async saveBilateralReconciliationDraft(
    companyId: string,
    input: Parameters<BilateralReconciliationService['saveDraft']>[1],
  ) {
    return this.bilateralService().saveDraft(companyId, input);
  }

  async approveBilateralReconciliation(
    companyId: string,
    input: Parameters<BilateralReconciliationService['approve']>[1],
  ) {
    return this.bilateralService().approve(companyId, input);
  }

  async sendBilateralReconciliationToAgent(
    companyId: string,
    id: string,
    agentNotes?: string,
  ) {
    return this.bilateralService().sendToAgent(companyId, id, agentNotes);
  }

  async disputeBilateralReconciliation(
    companyId: string,
    id: string,
    disputeNote: string,
  ) {
    return this.bilateralService().markDisputed(companyId, id, disputeNote);
  }

  // ── Accounting foundation: chart of accounts + manual journal entries ──

  listChartOfAccounts(scope?: DataScope) {
    return this.repository.listChartOfAccounts(scope);
  }

  createChartOfAccount(
    input: {
      accountCode: string;
      accountName: string;
      accountType: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
      normalBalance: 'debit' | 'credit';
      parentAccountId: string | null;
      isPostable: boolean;
      notes: string | null;
    },
    scope?: DataScope,
  ) {
    return this.repository.createChartOfAccount(input, scope);
  }

  updateChartOfAccount(
    id: string,
    companyId: string,
    input: { accountName: string; parentAccountId: string | null; isPostable?: boolean; notes: string | null },
  ) {
    return this.repository.updateChartOfAccount(id, companyId, input);
  }

  deactivateChartOfAccount(id: string) {
    return this.repository.deactivateChartOfAccount(id);
  }

  suggestNextAccountCode(parentId: string, companyId: string) {
    return this.repository.suggestNextAccountCode(parentId, companyId);
  }

  listJournalEntries(scope?: DataScope, filters?: { dateFrom?: string; dateTo?: string }) {
    return this.repository.listJournalEntries(scope, filters);
  }

  getJournalEntryLines(journalEntryId: string) {
    return this.repository.getJournalEntryLines(journalEntryId);
  }

  async createJournalEntry(
    input: {
      branchId?: string | null;
      entryDate?: string;
      description?: string;
      lines: Array<{
        accountId: string;
        debitAmount: number;
        creditAmount: number;
        partyType?: string | null;
        partyId?: string | null;
        notes?: string | null;
      }>;
    },
    scope: DataScope | undefined,
    createdByUserId?: string,
  ) {
    if (!scope?.companyId) {
      throw new HttpError(400, 'تعذر تحديد الشركة لإنشاء القيد.');
    }
    await this.assertDateNotInClosedPeriod(scope.companyId, input.entryDate, input.branchId ?? scope.branchId);
    return this.repository.createJournalEntry({
      companyId: scope.companyId,
      branchId: input.branchId ?? scope.branchId ?? null,
      entryDate: input.entryDate,
      description: input.description,
      createdByUserId,
      lines: input.lines,
    });
  }

  async reverseJournalEntry(id: string, scope: DataScope | undefined, createdByUserId?: string) {
    if (!scope?.companyId) {
      throw new HttpError(400, 'تعذر تحديد الشركة لعكس القيد.');
    }
    await this.assertDateNotInClosedPeriod(scope.companyId, new Date().toISOString().slice(0, 10), scope.branchId);
    return this.repository.reverseJournalEntry(id, scope.companyId, createdByUserId);
  }

  // ── Custody (عهدة) ──

  listCustodyShifts(scope?: DataScope, filters?: { status?: string }) {
    return this.repository.listCustodyShifts(scope, filters);
  }

  async openCustodyShift(
    input: {
      branchId?: string | null;
      holderType: 'data_entry_employee' | 'driver';
      holderUserId?: string | null;
      holderDriverId?: string | null;
      holderLabel?: string | null;
      openingBalances: Array<{ currencyCode: string; amount: number }>;
    },
    scope: DataScope | undefined,
    openedByUserId?: string,
  ) {
    if (!scope?.companyId) throw new HttpError(400, 'تعذر تحديد الشركة لفتح العهدة.');
    if (input.holderType === 'data_entry_employee' && !input.holderUserId) {
      throw new HttpError(400, 'يجب تحديد الموظف.');
    }
    if (input.holderType === 'driver' && !input.holderDriverId) {
      throw new HttpError(400, 'يجب تحديد السائق.');
    }
    return this.repository.openCustodyShift({
      companyId: scope.companyId,
      branchId: input.branchId ?? scope.branchId ?? null,
      holderType: input.holderType,
      holderUserId: input.holderUserId,
      holderDriverId: input.holderDriverId,
      holderLabel: input.holderLabel,
      openedByUserId,
      openingBalances: input.openingBalances,
    });
  }

  closeCustodyShift(id: string, scope?: DataScope) {
    if (!scope?.companyId) throw new HttpError(400, 'تعذر تحديد الشركة.');
    return this.repository.closeCustodyShift(id, scope.companyId);
  }

  confirmCustodyShift(id: string, scope: DataScope | undefined, confirmedByUserId?: string) {
    if (!scope?.companyId) throw new HttpError(400, 'تعذر تحديد الشركة.');
    return this.repository.confirmCustodyShift(id, scope.companyId, confirmedByUserId);
  }

  rejectCustodyShift(id: string, scope: DataScope | undefined, confirmedByUserId: string | undefined, reason: string) {
    if (!scope?.companyId) throw new HttpError(400, 'تعذر تحديد الشركة.');
    return this.repository.rejectCustodyShift(id, scope.companyId, confirmedByUserId ?? null, reason);
  }
}
