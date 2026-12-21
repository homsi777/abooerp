import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';
import { HttpError } from '../utils/errors.js';
import type { DataScope } from '../utils/scope.js';
import { buildShipmentBreakdownMetadata, type ShipmentFinancialBreakdown } from '../utils/shipmentFinancialBreakdown.js';
import { computeNextAccountCode } from '../utils/chartOfAccountsNextCode.js';

export type VoucherStatus = 'draft' | 'confirmed' | 'cancelled';
export type CurrencyCode = string;

export interface ReceiptVoucherInput {
  voucherNo: string;
  branchId?: string;
  agentId?: string;
  shipmentId?: string;
  deliveryId?: string;
  customerId?: string;
  senderReceiverId?: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
  status: VoucherStatus;
  notes?: string;
  originalAmount: number;
  originalCurrency: CurrencyCode;
  exchangeRateToUsd?: number;
  baseAmountUsd?: number;
  createdByUserId?: string;
  createdAt?: string;
  expectedUpdatedAt?: string;
  companyId?: string;
  cashboxId?: string;
}

export interface PaymentVoucherInput extends ReceiptVoucherInput {
  expenseAccountId?: string | null;
}

export interface CashboxInput {
  companyId: string;
  code: string;
  name: string;
  type: 'COMPANY' | 'BRANCH' | 'AGENT';
  currencyCode: string;
  branchId?: string | null;
  agentId?: string | null;
  openingBalance?: number;
  currentBalance?: number;
  isActive?: boolean;
  notes?: string | null;
  createdByUserId?: string | null;
  parentCashboxId?: string | null;
}

export interface CashboxListFilters {
  search?: string;
  type?: 'COMPANY' | 'BRANCH' | 'AGENT';
  branchId?: string;
  agentId?: string;
  currencyCode?: string;
  isActive?: boolean;
}

interface AutoGenerateOptions {
  throwOnDuplicate?: boolean;
}

export interface PartyStatementFilters {
  partyType?: 'customer' | 'sender_receiver' | 'agent';
  partyId?: string;
  fromAt?: string;
  toAt?: string;
  includeReversals?: boolean;
}

export interface PartyLedgerFilters extends PartyStatementFilters {
  page?: number;
  pageSize?: number;
}

export interface PartyAnalyticsFilters extends PartyStatementFilters {
  topN?: number;
}

export interface DebitCreditSummaryFilters {
  partyType?: 'customer' | 'sender_receiver' | 'agent';
  partyId?: string;
  branchId?: string;
  currencyCode?: string;
  dateFrom?: string;
  dateTo?: string;
  balanceDirection?: 'debit' | 'credit' | 'balanced';
  search?: string;
  page?: number;
  pageSize?: number;
  /** When true, also shows sender_receiver operational parties. Default: false (financial parties only). */
  includeOperationalParties?: boolean;
}

export interface AccountStatementFilters extends DebitCreditSummaryFilters {
  referenceType?: 'shipment' | 'receipt' | 'payment' | 'expense' | 'settlement';
}

export type ShipmentComponentMovementType =
  | 'shipment_shipping_fee'
  | 'sender_collection_trust'
  | 'loading_dues'
  | 'shipment_hawala_trust'
  | 'shipment_transfer_service_fee'
  | 'general_collection';

export interface DashboardCacheMetricsSnapshot {
  ttlMs: number;
  resetControl: {
    enabled: boolean;
    requireConfirm: boolean;
  };
  cacheEntries: number;
  inFlightEntries: number;
  counters: {
    hits: number;
    misses: number;
    inFlightHits: number;
    sets: number;
    invalidations: number;
    evictions: number;
  };
}

export interface DashboardCacheResetAuditRecord {
  userId?: string;
  scope?: {
    branchId?: string;
    agentId?: string;
  };
  resetCache: boolean;
  resetMetrics: boolean;
  confirm: boolean;
  outcome: 'success' | 'blocked';
  reason?: string;
}

function buildScopeWhere(scope?: DataScope, startIndex = 1, alias = '', skipCompany = false) {
  const values: string[] = [];
  const conditions: string[] = [];
  const prefix = alias ? `${alias}.` : '';
  if (!skipCompany && scope?.companyId) {
    values.push(scope.companyId);
    conditions.push(`${prefix}company_id = $${startIndex + values.length - 1}`);
  }
  // Agent mini-ERP finance: bind strictly to voucher.agent_id (ignore branch header overlap).
  if (scope?.financeAgentScope) {
    if (scope.agentId) {
      values.push(scope.agentId);
      conditions.push(`${prefix}agent_id = $${startIndex + values.length - 1}`);
      return { values, conditions };
    }
    conditions.push('false');
    return { values, conditions };
  }
  if (scope?.branchId) {
    values.push(scope.branchId);
    conditions.push(`${prefix}branch_id = $${startIndex + values.length - 1}`);
  }
  if (scope?.agentId) {
    values.push(scope.agentId);
    conditions.push(`${prefix}agent_id = $${startIndex + values.length - 1}`);
  }
  return { values, conditions };
}

export class FinanceRepository {
  async getDashboardCacheMetricsState() {
    const result = await pool.query('select * from dashboard_cache_metrics_state where id = true limit 1');
    return result.rows[0] ?? null;
  }

  async saveDashboardCacheMetricsState(snapshot: DashboardCacheMetricsSnapshot) {
    await pool.query(
      `
      insert into dashboard_cache_metrics_state(
        id, ttl_ms, reset_enabled, reset_require_confirm, cache_entries, in_flight_entries,
        hits, misses, in_flight_hits, sets, invalidations, evictions, updated_at
      ) values(
        true, $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10, $11, now()
      )
      on conflict (id) do update
      set
        ttl_ms = excluded.ttl_ms,
        reset_enabled = excluded.reset_enabled,
        reset_require_confirm = excluded.reset_require_confirm,
        cache_entries = excluded.cache_entries,
        in_flight_entries = excluded.in_flight_entries,
        hits = excluded.hits,
        misses = excluded.misses,
        in_flight_hits = excluded.in_flight_hits,
        sets = excluded.sets,
        invalidations = excluded.invalidations,
        evictions = excluded.evictions,
        updated_at = now()
      `,
      [
        snapshot.ttlMs,
        snapshot.resetControl.enabled,
        snapshot.resetControl.requireConfirm,
        snapshot.cacheEntries,
        snapshot.inFlightEntries,
        snapshot.counters.hits,
        snapshot.counters.misses,
        snapshot.counters.inFlightHits,
        snapshot.counters.sets,
        snapshot.counters.invalidations,
        snapshot.counters.evictions,
      ],
    );
  }

  async logDashboardCacheResetAudit(entry: DashboardCacheResetAuditRecord) {
    await pool.query(
      `
      insert into dashboard_cache_reset_audit(
        user_id, branch_id, agent_id, reset_cache, reset_metrics, confirm, outcome, reason, at
      ) values($1, $2, $3, $4, $5, $6, $7, $8, now())
      `,
      [
        entry.userId ?? null,
        entry.scope?.branchId ?? null,
        entry.scope?.agentId ?? null,
        entry.resetCache,
        entry.resetMetrics,
        entry.confirm,
        entry.outcome,
        entry.reason ?? null,
      ],
    );
  }

  async listDashboardCacheResetAudit(limit: number) {
    const normalizedLimit = Math.min(100, Math.max(1, limit));
    const [entries, total] = await Promise.all([
      pool.query(
        `
        select
          at,
          user_id as "userId",
          branch_id as "branchId",
          agent_id as "agentId",
          reset_cache as "resetCache",
          reset_metrics as "resetMetrics",
          confirm,
          outcome,
          reason
        from dashboard_cache_reset_audit
        order by created_at desc
        limit $1
        `,
        [normalizedLimit],
      ),
      pool.query('select count(*)::int as total from dashboard_cache_reset_audit'),
    ]);

    return {
      total: total.rows[0]?.total ?? 0,
      entries: entries.rows.map((row) => ({
        at: row.at,
        userId: row.userId ?? undefined,
        scope: {
          branchId: row.branchId ?? undefined,
          agentId: row.agentId ?? undefined,
        },
        resetCache: row.resetCache,
        resetMetrics: row.resetMetrics,
        confirm: row.confirm,
        outcome: row.outcome,
        reason: row.reason ?? undefined,
      })),
    };
  }

  async listReceiptVouchers(scope?: DataScope, filters?: { deliveryId?: string }) {
    const scoped = buildScopeWhere(scope, 1, 'v');
    const values = [...scoped.values];
    const conditions = [...scoped.conditions];
    if (filters?.deliveryId) {
      values.push(filters.deliveryId);
      conditions.push(`v.delivery_id = $${values.length}`);
    }
    const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
    const result = await pool.query(
      `
      select
        v.*,
        case
          when v.sender_receiver_id is not null then sr.full_name
          when v.customer_id is not null then c.name
          when v.agent_id is not null then a.name
          else null
        end as party_display_name,
        cb.name as cashbox_name,
        cb.code as cashbox_code,
        u.username as created_by_username,
        u.full_name as created_by_full_name
      from receipt_vouchers v
      left join customers c on c.id = v.customer_id
      left join senders_receivers sr on sr.id = v.sender_receiver_id
      left join agents a on a.id = v.agent_id
      left join cashboxes cb on cb.id = v.cashbox_id
      left join users u on u.id = v.created_by_user_id
      ${whereClause}
      order by v.created_at desc
      `,
      values,
    );
    return result.rows;
  }

  async getReceiptVoucherById(id: string, scope?: DataScope) {
    const scoped = buildScopeWhere(scope, 2);
    const conditions = ['id = $1', ...scoped.conditions];
    const result = await pool.query(`select * from receipt_vouchers where ${conditions.join(' and ')}`, [id, ...scoped.values]);
    return result.rows[0] ?? null;
  }

  async listPaymentVouchers(scope?: DataScope) {
    const scoped = buildScopeWhere(scope, 1, 'v');
    const whereClause = scoped.conditions.length ? `where ${scoped.conditions.join(' and ')}` : '';
    const result = await pool.query(
      `
      select
        v.*,
        case
          when v.sender_receiver_id is not null then sr.full_name
          when v.customer_id is not null then c.name
          when v.agent_id is not null then a.name
          else null
        end as party_display_name,
        cb.name as cashbox_name,
        cb.code as cashbox_code,
        u.username as created_by_username,
        u.full_name as created_by_full_name
      from payment_vouchers v
      left join customers c on c.id = v.customer_id
      left join senders_receivers sr on sr.id = v.sender_receiver_id
      left join agents a on a.id = v.agent_id
      left join cashboxes cb on cb.id = v.cashbox_id
      left join users u on u.id = v.created_by_user_id
      ${whereClause}
      order by v.created_at desc
      `,
      scoped.values,
    );
    return result.rows;
  }

  async getPaymentVoucherById(id: string, scope?: DataScope) {
    const scoped = buildScopeWhere(scope, 2);
    const conditions = ['id = $1', ...scoped.conditions];
    const result = await pool.query(`select * from payment_vouchers where ${conditions.join(' and ')}`, [id, ...scoped.values]);
    return result.rows[0] ?? null;
  }

  async listCashboxTransactions(scope?: DataScope) {
    if (scope?.financeAgentScope) {
      if (!scope.companyId || !scope.agentId) {
        return [];
      }
      const result = await pool.query(
        `
        select ct.*
        from cashbox_transactions ct
        left join cashboxes cb on cb.id = ct.cashbox_id
        where ct.company_id = $1::uuid
          and (
            cb.agent_id = $2::uuid
            or (ct.cashbox_id is null and ct.agent_id = $2::uuid)
          )
        order by ct.created_at desc
        `,
        [scope.companyId, scope.agentId],
      );
      return result.rows;
    }
    const scoped = buildScopeWhere(scope, 1, 'ct');
    const whereClause = scoped.conditions.length ? `where ${scoped.conditions.join(' and ')}` : '';
    const result = await pool.query(
      `select ct.* from cashbox_transactions ct ${whereClause} order by ct.created_at desc`,
      scoped.values,
    );
    return result.rows;
  }

  async listCashboxes(scope?: DataScope, filters?: CashboxListFilters) {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (scope?.companyId) {
      values.push(scope.companyId);
      conditions.push(`c.company_id = $${values.length}::uuid`);
    }

    if (scope?.financeAgentScope) {
      if (!scope.agentId) {
        return [];
      }
      values.push(scope.agentId);
      conditions.push(`c.agent_id = $${values.length}::uuid`);
      conditions.push(`c.type = 'AGENT'`);
    } else {
      if (filters?.type) {
        values.push(filters.type);
        conditions.push(`c.type = $${values.length}`);
      }
      if (filters?.branchId) {
        values.push(filters.branchId);
        conditions.push(`c.branch_id = $${values.length}::uuid`);
      }
      if (filters?.agentId) {
        values.push(filters.agentId);
        conditions.push(`c.agent_id = $${values.length}::uuid`);
      }
      if (filters?.currencyCode) {
        values.push(filters.currencyCode.toUpperCase());
        conditions.push(`c.currency_code = $${values.length}`);
      }
      if (filters?.isActive === true || filters?.isActive === false) {
        values.push(filters.isActive);
        conditions.push(`c.is_active = $${values.length}`);
      }
    }

    if (filters?.search?.trim()) {
      const q = `%${filters.search.trim()}%`;
      values.push(q);
      const i = values.length;
      values.push(q);
      conditions.push(`(c.name ilike $${i} or c.code ilike $${i + 1})`);
    }

    const whereSql = conditions.length ? `where ${conditions.join(' and ')}` : '';
    const result = await pool.query(
      `
      select
        c.*,
        b.name as branch_name,
        a.name as agent_name,
        a.governorate as agent_governorate,
        u.username as created_by_username,
        pc.name as parent_cashbox_name,
        pc.code as parent_cashbox_code,
        coalesce((
          select count(*)::int
          from cashbox_transactions ct
          where ct.cashbox_id = c.id
        ), 0) as transaction_count,
        case
          when c.type = 'AGENT' and c.agent_id is not null then (
            select count(*)::int
            from shipments s
            where s.agent_id = c.agent_id and s.deleted_at is null
          )
          else null
        end as agent_shipment_count,
        case
          when c.type = 'AGENT' and c.agent_id is not null then (
            select
              coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)
              - coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)
            from party_financial_movements pfm
            where pfm.party_type = 'agent'
              and pfm.party_id::uuid = c.agent_id
              and pfm.is_reversal = false
          )
          else null
        end as agent_operational_net_usd
      from cashboxes c
      left join branches b on b.id = c.branch_id
      left join agents a on a.id = c.agent_id
      left join users u on u.id = c.created_by_user_id
      left join cashboxes pc on pc.id = c.parent_cashbox_id
      ${whereSql}
      order by c.code asc
      `,
      values,
    );
    return result.rows;
  }

  async getCashboxById(id: string, scope?: DataScope) {
    const result = await pool.query(
      `
      select
        c.*,
        b.name as branch_name,
        a.name as agent_name,
        u.username as created_by_username,
        pc.name as parent_cashbox_name,
        pc.code as parent_cashbox_code
      from cashboxes c
      left join branches b on b.id = c.branch_id
      left join agents a on a.id = c.agent_id
      left join users u on u.id = c.created_by_user_id
      left join cashboxes pc on pc.id = c.parent_cashbox_id
      where c.id = $1::uuid
      limit 1
      `,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    if (scope?.companyId && String(row.company_id) !== scope.companyId) {
      return null;
    }
    if (scope?.financeAgentScope) {
      if (!scope.agentId || String(row.agent_id) !== String(scope.agentId)) {
        return null;
      }
    }
    return row;
  }

  async resolveBranchCode(branchId: string, companyId: string): Promise<string | null> {
    const r = await pool.query<{ code: string }>(
      `select code from branches where id = $1::uuid and company_id = $2::uuid limit 1`,
      [branchId, companyId],
    );
    return r.rows[0]?.code ?? null;
  }

  async findDefaultCompanyCashboxUsdId(companyId: string): Promise<string | null> {
    const r = await pool.query<{ id: string }>(
      `
      select id
      from cashboxes
      where company_id = $1::uuid
        and type = 'COMPANY'
        and currency_code = 'USD'
        and is_active = true
      order by case when code = 'CASH-GENERAL-USD' then 0 else 1 end, created_at asc
      limit 1
      `,
      [companyId],
    );
    return r.rows[0]?.id ?? null;
  }

  async findActiveBranchCashboxUsd(companyId: string): Promise<{ id: string; branch_id: string } | null> {
    const r = await pool.query<{ id: string; branch_id: string }>(
      `
      select id, branch_id
      from cashboxes
      where company_id = $1::uuid
        and type = 'BRANCH'
        and currency_code = 'USD'
        and is_active = true
      limit 1
      `,
      [companyId],
    );
    return r.rows[0] ?? null;
  }

  async findAnyAgentCashbox(companyId: string, agentId: string): Promise<Record<string, unknown> | null> {
    const r = await pool.query(
      `
      select *
      from cashboxes
      where company_id = $1::uuid
        and agent_id = $2::uuid
        and type = 'AGENT'
      limit 1
      `,
      [companyId, agentId],
    );
    return r.rows[0] ?? null;
  }

  /** إنشاء صناديق USD لكل وكيل نشط بلا صندوق AGENT */
  async backfillMissingAgentCashboxes(companyId: string): Promise<number> {
    const r = await pool.query<{ count: number }>(
      `
      with general as (
        select distinct on (company_id)
          company_id,
          id as general_id
        from cashboxes
        where company_id = $1::uuid
          and type = 'COMPANY'
          and currency_code = 'USD'
          and is_active = true
        order by
          company_id,
          case when code = 'CASH-GENERAL-USD' then 0 else 1 end,
          created_at
      ),
      ranked as (
        select
          a.id,
          row_number() over (
            partition by coalesce(a.governorate, a.name)
            order by
              (select count(*) from shipments s where s.agent_id = a.id and s.deleted_at is null) desc,
              case when a.code like 'AGT-%' then 1 else 0 end,
              a.created_at asc
          ) as rn
        from agents a
        join branches b on b.id = a.branch_id
        where b.company_id = $1::uuid and a.is_active = true
      ),
      ins as (
        insert into cashboxes (
          company_id, branch_id, agent_id,
          code, name, type,
          currency_code, opening_balance, current_balance,
          is_active, notes, parent_cashbox_id, created_at, updated_at
        )
        select
          b.company_id,
          a.branch_id,
          a.id,
          'CASH-AG-' || upper(replace(replace(a.code, '-', ''), ' ', '')) || '-USD',
          'صندوق ' || a.name,
          'AGENT',
          'USD',
          0,
          0,
          true,
          'أُنشئ تلقائياً — مزامنة صناديق الوكلاء',
          g.general_id,
          now(),
          now()
        from agents a
        join branches b on b.id = a.branch_id
        join general g on g.company_id = b.company_id
        join ranked r on r.id = a.id and r.rn = 1
        where b.company_id = $1::uuid
          and a.is_active = true
          and a.branch_id is not null
          and not exists (
            select 1 from cashboxes x
            where x.agent_id = a.id and x.type = 'AGENT'
          )
        on conflict (company_id, code) do nothing
        returning 1
      )
      select count(*)::int as count from ins
      `,
      [companyId],
    );
    return r.rows[0]?.count ?? 0;
  }

  /**
   * عند وجود وكيل مكرر لنفس المحافظة: نقل الصندوق إلى الوكيل التشغيلي
   * (أكثر شحنات، وتفضيل الكود غير AGT-*).
   */
  async reassignAgentCashboxesToCanonical(companyId: string): Promise<number> {
    const r = await pool.query<{ count: number }>(
      `
      with ranked as (
        select
          a.id,
          coalesce(a.governorate, a.name) as gov_key,
          row_number() over (
            partition by coalesce(a.governorate, a.name)
            order by
              (select count(*) from shipments s where s.agent_id = a.id and s.deleted_at is null) desc,
              case when a.code like 'AGT-%' then 1 else 0 end,
              a.created_at asc
          ) as rn
        from agents a
        join branches b on b.id = a.branch_id
        where b.company_id = $1::uuid and a.is_active = true
      ),
      canonical as (
        select id, gov_key from ranked where rn = 1
      ),
      moved as (
        update cashboxes cb
        set
          agent_id = c.id,
          updated_at = now()
        from agents a
        join branches b on b.id = a.branch_id
        join canonical c on c.gov_key = coalesce(a.governorate, a.name)
        where b.company_id = $1::uuid
          and cb.type = 'AGENT'
          and cb.agent_id = a.id
          and a.id <> c.id
          and not exists (
            select 1 from cashboxes x
            where x.agent_id = c.id and x.type = 'AGENT' and x.id <> cb.id
          )
        returning 1
      )
      select count(*)::int as count from moved
      `,
      [companyId],
    );
    return r.rows[0]?.count ?? 0;
  }

  /** ربط صناديق الوكلاء وفرع حلب بالصندوق العام إن لم يكن الربط موجوداً */
  async linkChildCashboxesToGeneral(companyId: string): Promise<number> {
    const r = await pool.query<{ count: number }>(
      `
      with general as (
        select id
        from cashboxes
        where company_id = $1::uuid
          and type = 'COMPANY'
          and currency_code = 'USD'
          and is_active = true
        order by case when code = 'CASH-GENERAL-USD' then 0 else 1 end, created_at
        limit 1
      ),
      linked as (
        update cashboxes cb
        set parent_cashbox_id = g.id, updated_at = now()
        from general g
        where cb.company_id = $1::uuid
          and cb.parent_cashbox_id is null
          and (
            cb.type = 'AGENT'
            or (
              cb.type = 'BRANCH'
              and exists (
                select 1 from branches br
                where br.id = cb.branch_id and br.code = 'BR-ALEPPO'
              )
            )
          )
        returning 1
      )
      select count(*)::int as count from linked
      `,
      [companyId],
    );
    return r.rows[0]?.count ?? 0;
  }

  /** إعادة حساب current_balance من الحركات النقدية الفعلية */
  async reconcileCashboxBalances(companyId: string): Promise<number> {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `
        update cashboxes cb
        set current_balance = cb.opening_balance, updated_at = now()
        where cb.company_id = $1::uuid
          and not exists (select 1 from cashbox_transactions ct where ct.cashbox_id = cb.id)
        `,
        [companyId],
      );
      const r = await client.query<{ count: number }>(
        `
        with nets as (
          select
            ct.cashbox_id,
            sum(
              case when ct.transaction_type = 'inflow' then ct.original_amount else -ct.original_amount end
            )::numeric as net
          from cashbox_transactions ct
          join cashboxes cb on cb.id = ct.cashbox_id
          where cb.company_id = $1::uuid
          group by ct.cashbox_id
        ),
        updated as (
          update cashboxes cb
          set
            current_balance = cb.opening_balance + coalesce(n.net, 0),
            updated_at = now()
          from nets n
          where cb.id = n.cashbox_id
          returning 1
        )
        select count(*)::int as count from updated
        `,
        [companyId],
      );
      await client.query('commit');
      return r.rows[0]?.count ?? 0;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async syncCompanyCashboxes(companyId: string) {
    const created = await this.backfillMissingAgentCashboxes(companyId);
    const reassigned = await this.reassignAgentCashboxesToCanonical(companyId);
    const linked = await this.linkChildCashboxesToGeneral(companyId);
    const balancesReconciled = await this.reconcileCashboxBalances(companyId);
    return { created, reassigned, linked, balancesReconciled };
  }

  async createCashbox(input: CashboxInput) {
    const opening = input.openingBalance ?? 0;
    const current = input.currentBalance ?? opening;
    const result = await pool.query(
      `
      insert into cashboxes(
        company_id, branch_id, agent_id, code, name, type, currency_code,
        opening_balance, current_balance, is_active, notes, created_by_user_id, parent_cashbox_id, created_at, updated_at
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce($10,true),$11,$12,$13,now(),now())
      returning *
      `,
      [
        input.companyId,
        input.branchId ?? null,
        input.agentId ?? null,
        input.code.trim(),
        input.name.trim(),
        input.type,
        String(input.currencyCode).toUpperCase(),
        opening,
        current,
        input.isActive,
        input.notes ?? null,
        input.createdByUserId ?? null,
        input.parentCashboxId ?? null,
      ],
    );
    return result.rows[0] ?? null;
  }

  async updateCashbox(id: string, input: Partial<CashboxInput>, scope?: DataScope) {
    const existing = await this.getCashboxById(id, scope);
    if (!existing) return null;
    const result = await pool.query(
      `
      update cashboxes
      set
        code = coalesce($2, code),
        name = coalesce($3, name),
        branch_id = coalesce($4, branch_id),
        agent_id = coalesce($5, agent_id),
        currency_code = coalesce($6, currency_code),
        opening_balance = coalesce($7, opening_balance),
        is_active = coalesce($8, is_active),
        notes = coalesce($9, notes),
        updated_at = now()
      where id = $1::uuid
      returning *
      `,
      [
        id,
        input.code?.trim() ?? null,
        input.name?.trim() ?? null,
        input.branchId !== undefined ? input.branchId : null,
        input.agentId !== undefined ? input.agentId : null,
        input.currencyCode ? String(input.currencyCode).toUpperCase() : null,
        input.openingBalance ?? null,
        input.isActive ?? null,
        input.notes !== undefined ? input.notes : null,
      ],
    );
    return result.rows[0] ?? null;
  }

  async listCashboxMovementsForCashbox(cashboxId: string, scope?: DataScope) {
    const cb = await this.getCashboxById(cashboxId, scope);
    if (!cb) return [];

    const result = await pool.query(
      `
      select
        ct.*,
        u.username as created_by_username
      from cashbox_transactions ct
      left join users u on u.id = ct.created_by_user_id
      where ct.cashbox_id = $1::uuid
      order by ct.created_at asc
      `,
      [cashboxId],
    );
    return result.rows;
  }

  async getCashboxStatement(
    cashboxId: string,
    scope?: DataScope,
    filters?: { dateFrom?: string; dateTo?: string; transactionType?: 'inflow' | 'outflow' },
  ) {
    const cb = await this.getCashboxById(cashboxId, scope);
    if (!cb) return null;

    const values: unknown[] = [cashboxId];
    const periodConditions = ['ct.cashbox_id = $1::uuid'];
    const beforeConditions = ['ct.cashbox_id = $1::uuid'];

    if (filters?.dateFrom) {
      values.push(filters.dateFrom);
      const ref = `$${values.length}::timestamptz`;
      periodConditions.push(`ct.created_at >= ${ref}`);
      beforeConditions.push(`ct.created_at < ${ref}`);
    }
    if (filters?.dateTo) {
      values.push(filters.dateTo);
      periodConditions.push(`ct.created_at <= $${values.length}::timestamptz`);
    }
    if (filters?.transactionType) {
      values.push(filters.transactionType);
      periodConditions.push(`ct.transaction_type = $${values.length}`);
    }

    const beforeResult = await pool.query(
      `
      select coalesce(sum(case when transaction_type = 'inflow' then original_amount else -original_amount end), 0) as delta
      from cashbox_transactions ct
      where ${beforeConditions.join(' and ')}
      `,
      values.slice(0, filters?.dateFrom ? 2 : 1),
    );
    const openingBalance = Number(cb.opening_balance || 0) + Number(beforeResult.rows[0]?.delta || 0);

    const result = await pool.query(
      `
      select
        ct.*,
        coalesce(rv.voucher_no, pv.voucher_no, '-') as reference_no,
        coalesce(rv.status, pv.status, case when ct.is_reversal then 'reversal' else 'posted' end) as status,
        coalesce(rv.related_entity_type, pv.related_entity_type) as related_entity_type,
        case
          when coalesce(rv.related_entity_type, pv.related_entity_type) = 'cashbox_transfer' then 'cashbox_transfer'
          when ct.source_voucher_type = 'receipt' then 'receipt_voucher'
          when pv.related_entity_type = 'expense' then 'expense'
          when pv.related_entity_type = 'salary_record' then 'salary_record'
          when ct.source_voucher_type = 'payment' then 'payment_voucher'
          else ct.source_voucher_type
        end as source_label,
        case
          when pv.related_entity_type = 'salary_record' then emp.name
          when coalesce(rv.related_entity_type, pv.related_entity_type) = 'cashbox_transfer' then 'مناقلة بين الصناديق'
          when coalesce(rv.related_entity_type, pv.related_entity_type) = 'manual_party' then
            trim(split_part(regexp_replace(coalesce(rv.notes, pv.notes, ''), '^\\s*جهة:\\s*', ''), ' - ', 1))
          when rv.sender_receiver_id is not null then rv_sr.full_name
          when pv.sender_receiver_id is not null then pv_sr.full_name
          when rv.customer_id is not null then rv_c.name
          when pv.customer_id is not null then pv_c.name
          when rv.agent_id is not null then rv_a.name
          when pv.agent_id is not null then pv_a.name
          when pv.related_entity_type = 'expense' then 'مصروف داخلي'
          else null
        end as party_display_name,
        coalesce(u.username, u.full_name, '-') as created_by_username
      from cashbox_transactions ct
      left join receipt_vouchers rv on ct.source_voucher_type = 'receipt' and rv.id = ct.source_voucher_id
      left join payment_vouchers pv on ct.source_voucher_type = 'payment' and pv.id = ct.source_voucher_id
      left join customers rv_c on rv_c.id = rv.customer_id
      left join customers pv_c on pv_c.id = pv.customer_id
      left join senders_receivers rv_sr on rv_sr.id = rv.sender_receiver_id
      left join senders_receivers pv_sr on pv_sr.id = pv.sender_receiver_id
      left join agents rv_a on rv_a.id = rv.agent_id
      left join agents pv_a on pv_a.id = pv.agent_id
      left join salary_records sal on pv.related_entity_type = 'salary_record' and sal.id = pv.related_entity_id
      left join employees emp on emp.id = sal.employee_id
      left join users u on u.id = ct.created_by_user_id
      where ${periodConditions.join(' and ')}
      order by ct.created_at asc, ct.id asc
      `,
      values,
    );

    let running = openingBalance;
    let totalIncoming = 0;
    let totalOutgoing = 0;
    const rows = result.rows.map((row) => {
      const amount = Number(row.original_amount || 0);
      const incoming = row.transaction_type === 'inflow' ? amount : 0;
      const outgoing = row.transaction_type === 'outflow' ? amount : 0;
      totalIncoming += incoming;
      totalOutgoing += outgoing;
      running += incoming - outgoing;
      return {
        ...row,
        debit_in: incoming,
        credit_out: outgoing,
        running_balance: Number(running.toFixed(2)),
      };
    });

    return {
      cashbox: cb,
      summary: {
        openingBalance: Number(openingBalance.toFixed(2)),
        totalIncoming: Number(totalIncoming.toFixed(2)),
        totalOutgoing: Number(totalOutgoing.toFixed(2)),
        closingBalance: Number(running.toFixed(2)),
      },
      rows,
    };
  }

  async listPartyFinancialMovements(scope?: DataScope) {
    const scoped = buildScopeWhere(scope, 1, '', true);
    const whereClause = scoped.conditions.length ? `where ${scoped.conditions.join(' and ')}` : '';
    const result = await pool.query(`select * from party_financial_movements ${whereClause} order by created_at desc`, scoped.values);
    return result.rows;
  }

  async getDebitCreditSummary(scope?: DataScope, filters?: DebitCreditSummaryFilters) {
    const scoped = buildScopeWhere(scope, 1, 'pfm', true);
    const values: string[] = [...scoped.values];
    const conditions: string[] = [...scoped.conditions, 'pfm.is_reversal = false'];

    if (filters?.partyType) {
      // Explicit party type filter — honour exactly what was requested
      values.push(filters.partyType);
      conditions.push(`pfm.party_type = $${values.length}`);
    } else if (!filters?.includeOperationalParties) {
      // Default: financial parties only (agents and account customers).
      // sender_receiver are operational contacts, not ledger parties by default.
      conditions.push(`pfm.party_type in ('agent', 'customer')`);
    }
    if (filters?.partyId) {
      values.push(filters.partyId);
      conditions.push(`pfm.party_id = $${values.length}::uuid`);
    }
    if (filters?.branchId) {
      values.push(filters.branchId);
      conditions.push(`pfm.branch_id = $${values.length}::uuid`);
    }
    if (filters?.currencyCode) {
      values.push(filters.currencyCode.toUpperCase());
      conditions.push(`pfm.original_currency = $${values.length}`);
    }
    if (filters?.dateFrom) {
      values.push(filters.dateFrom);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) >= $${values.length}::timestamptz`);
    }
    if (filters?.dateTo) {
      values.push(filters.dateTo);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) <= $${values.length}::timestamptz`);
    }
    if (filters?.search?.trim()) {
      values.push(`%${filters.search.trim()}%`);
      conditions.push(`(
        coalesce(c.name, sr.full_name, ag.name, '') ilike $${values.length}
        or coalesce(c.code, sr.code, ag.code, '') ilike $${values.length}
      )`);
    }

    const page = Math.max(1, Number(filters?.page ?? 1));
    const pageSize = Math.min(500, Math.max(1, Number(filters?.pageSize ?? 100)));
    const offset = (page - 1) * pageSize;

    values.push(String(pageSize));
    const limitRef = `$${values.length}`;
    values.push(String(offset));
    const offsetRef = `$${values.length}`;

    const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
    const debitExpr = `case when pfm.direction in ('debit', 'inflow') then coalesce(nullif(pfm.debit_amount, 0), pfm.original_amount) else 0 end`;
    const creditExpr = `case when pfm.direction in ('credit', 'outflow') then coalesce(nullif(pfm.credit_amount, 0), pfm.original_amount) else 0 end`;
    const directionHaving =
      filters?.balanceDirection === 'debit'
        ? `having sum(${debitExpr}) > sum(${creditExpr})`
        : filters?.balanceDirection === 'credit'
          ? `having sum(${creditExpr}) > sum(${debitExpr})`
          : filters?.balanceDirection === 'balanced'
            ? `having sum(${debitExpr}) = sum(${creditExpr})`
            : '';

    const result = await pool.query(
      `
      select
        pfm.party_type,
        pfm.party_id,
        coalesce(c.code, sr.code, ag.code, '-') as party_code,
        coalesce(c.name, sr.full_name, ag.name, '-') as party_name,
        b.name as branch_name,
        pfm.original_currency as currency_code,
        coalesce(sum(${debitExpr}), 0)::numeric as total_debit,
        coalesce(sum(${creditExpr}), 0)::numeric as total_credit,
        (
          coalesce(sum(${debitExpr}), 0)
          - coalesce(sum(${creditExpr}), 0)
        )::numeric as balance,
        max(coalesce(pfm.posted_at, pfm.created_at)) as last_movement_at,
        count(*)::int as movement_count,
        count(*) over()::int as total_count
      from party_financial_movements pfm
      left join customers c on pfm.party_type = 'customer' and c.id = pfm.party_id
      left join senders_receivers sr on pfm.party_type = 'sender_receiver' and sr.id = pfm.party_id
      left join agents ag on pfm.party_type = 'agent' and ag.id = pfm.party_id
      left join branches b on b.id = pfm.branch_id
      ${whereClause}
      group by pfm.party_type, pfm.party_id, party_code, party_name, b.name, pfm.original_currency
      ${directionHaving}
      order by max(coalesce(pfm.posted_at, pfm.created_at)) desc, party_name asc
      limit ${limitRef}
      offset ${offsetRef}
      `,
      values,
    );

    const total = result.rows.length ? Number(result.rows[0].total_count ?? 0) : 0;
    const rows = result.rows.map((row) => {
      const { total_count, ...rest } = row;
      return rest;
    });

    return { page, pageSize, total, rows };
  }

  async getDetailedAccountStatement(scope?: DataScope, filters?: AccountStatementFilters) {
    const scoped = buildScopeWhere(scope, 1, 'pfm', true);
    const values: string[] = [...scoped.values];
    const conditions: string[] = [...scoped.conditions, 'pfm.is_reversal = false'];

    if (filters?.partyType) {
      // Explicit party type requested — honour it
      values.push(filters.partyType);
      conditions.push(`pfm.party_type = $${values.length}`);
    } else if (!filters?.includeOperationalParties) {
      // Default: exclude operational sender_receiver contacts from financial statements
      conditions.push(`pfm.party_type in ('agent', 'customer')`);
    }
    if (filters?.partyId) {
      values.push(filters.partyId);
      conditions.push(`pfm.party_id = $${values.length}::uuid`);
    }
    if (filters?.branchId) {
      values.push(filters.branchId);
      conditions.push(`pfm.branch_id = $${values.length}::uuid`);
    }
    if (filters?.currencyCode) {
      values.push(filters.currencyCode.toUpperCase());
      conditions.push(`pfm.original_currency = $${values.length}`);
    }
    if (filters?.dateFrom) {
      values.push(filters.dateFrom);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) >= $${values.length}::timestamptz`);
    }
    if (filters?.dateTo) {
      values.push(filters.dateTo);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) <= $${values.length}::timestamptz`);
    }
    if (filters?.referenceType) {
      if (filters.referenceType === 'shipment') {
        conditions.push(`(pfm.shipment_id is not null or pfm.movement_type in ('shipment_charge', 'shipment_shipping_fee', 'sender_collection_trust', 'loading_dues', 'general_collection'))`);
      }
      if (filters.referenceType === 'receipt') conditions.push(`pfm.voucher_type = 'receipt'`);
      if (filters.referenceType === 'payment') conditions.push(`pfm.voucher_type = 'payment'`);
      if (filters.referenceType === 'expense') conditions.push(`1=0`);
      if (filters.referenceType === 'settlement') conditions.push(`1=0`);
    }
    if (filters?.search?.trim()) {
      values.push(`%${filters.search.trim()}%`);
      conditions.push(`(
        coalesce(c.name, sr.full_name, ag.name, '') ilike $${values.length}
        or coalesce(c.code, sr.code, ag.code, '') ilike $${values.length}
        or coalesce(rv.voucher_no, pv.voucher_no, sh.shipment_no, '') ilike $${values.length}
        or coalesce(pfm.notes, rv.notes, pv.notes, '') ilike $${values.length}
      )`);
    }

    const page = Math.max(1, Number(filters?.page ?? 1));
    const pageSize = Math.min(1000, Math.max(1, Number(filters?.pageSize ?? 200)));
    const offset = (page - 1) * pageSize;
    values.push(String(pageSize));
    const limitRef = `$${values.length}`;
    values.push(String(offset));
    const offsetRef = `$${values.length}`;

    const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';

    const result = await pool.query(
      `
      select
        pfm.id,
        coalesce(pfm.posted_at, pfm.created_at) as date,
        pfm.party_type,
        pfm.party_id,
        coalesce(c.name, sr.full_name, ag.name, '-') as party_name,
        case
          when pfm.movement_type in ('shipment_charge', 'shipment_shipping_fee', 'sender_collection_trust', 'loading_dues', 'general_collection') then 'shipment'
          when pfm.voucher_type = 'receipt' then 'receipt'
          when pfm.voucher_type = 'payment' then 'payment'
          when pfm.shipment_id is not null then 'shipment'
          else coalesce(pfm.reference_type, pfm.movement_type::text, 'movement')
        end as reference_type,
        coalesce(rv.voucher_no, pv.voucher_no, case when pfm.movement_type in ('shipment_charge', 'shipment_shipping_fee', 'sender_collection_trust', 'loading_dues', 'general_collection') then sh.shipment_no end, '-') as reference_no,
        sh.shipment_no,
        coalesce(
          nullif(trim(pfm.notes), ''),
          case
            when pfm.movement_type = 'shipment_charge' and coalesce(sh.shipment_no, '') <> ''
              then 'أجرة شحن على الشحنة رقم ' || sh.shipment_no
          end,
          rv.notes,
          pv.notes,
          ''
        ) as description,
        case when pfm.direction in ('debit', 'inflow') then coalesce(nullif(pfm.debit_amount, 0), pfm.original_amount) else 0 end::numeric as debit,
        case when pfm.direction in ('credit', 'outflow') then coalesce(nullif(pfm.credit_amount, 0), pfm.original_amount) else 0 end::numeric as credit,
        pfm.original_currency as currency_code,
        case when pfm.voucher_type = 'receipt' then 'cash' when pfm.voucher_type = 'payment' then 'cash' else null end as payment_method,
        b.name as branch_name,
        coalesce(u.username, u.full_name, '-') as username,
        pfm.notes,
        count(*) over()::int as total_count
      from party_financial_movements pfm
      left join receipt_vouchers rv on pfm.voucher_type = 'receipt' and rv.id = pfm.voucher_id
      left join payment_vouchers pv on pfm.voucher_type = 'payment' and pv.id = pfm.voucher_id
      left join shipments sh on sh.id = pfm.shipment_id
      left join branches b on b.id = pfm.branch_id
      left join users u on u.id = pfm.created_by_user_id
      left join customers c on pfm.party_type = 'customer' and c.id = pfm.party_id
      left join senders_receivers sr on pfm.party_type = 'sender_receiver' and sr.id = pfm.party_id
      left join agents ag on pfm.party_type = 'agent' and ag.id = pfm.party_id
      ${whereClause}
      order by coalesce(pfm.posted_at, pfm.created_at) asc, pfm.id asc
      limit ${limitRef}
      offset ${offsetRef}
      `,
      values,
    );

    const total = result.rows.length ? Number(result.rows[0].total_count ?? 0) : 0;
    const rows = result.rows.map((row) => {
      const { total_count, ...rest } = row;
      return rest;
    });

    return { page, pageSize, total, rows };
  }

  async listPartyStatementEntries(scope?: DataScope, filters?: PartyStatementFilters) {
    const scoped = buildScopeWhere(scope, 1, 'pfm', true);
    const values = [...scoped.values];
    const conditions = [...scoped.conditions];

    if (filters?.partyType) {
      values.push(filters.partyType);
      conditions.push(`pfm.party_type = $${values.length}`);
    }
    if (filters?.partyId) {
      values.push(filters.partyId);
      conditions.push(`pfm.party_id = $${values.length}`);
    }
    if (filters?.fromAt) {
      values.push(filters.fromAt);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) >= $${values.length}::timestamptz`);
    }
    if (filters?.toAt) {
      values.push(filters.toAt);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) <= $${values.length}::timestamptz`);
    }
    if (filters?.includeReversals === false) {
      conditions.push('pfm.is_reversal = false');
    }

    const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
    const result = await pool.query(
      `
      select
        pfm.*,
        coalesce(pfm.posted_at, pfm.created_at) as effective_at,
        case
          when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd
          when pfm.direction in ('outflow', 'credit') then -pfm.base_amount_usd
          else 0
        end as signed_base_amount_usd
      from party_financial_movements pfm
      ${whereClause}
      order by coalesce(pfm.posted_at, pfm.created_at) asc, pfm.id asc
      `,
      values,
    );
    return result.rows;
  }

  async getPartyStatementSummary(scope?: DataScope, filters?: PartyStatementFilters) {
    const scoped = buildScopeWhere(scope, 1, 'pfm', true);
    const values = [...scoped.values];
    const baseConditions = [...scoped.conditions];

    if (filters?.partyType) {
      values.push(filters.partyType);
      baseConditions.push(`pfm.party_type = $${values.length}`);
    }
    if (filters?.partyId) {
      values.push(filters.partyId);
      baseConditions.push(`pfm.party_id = $${values.length}`);
    }
    if (filters?.includeReversals === false) {
      baseConditions.push('pfm.is_reversal = false');
    }

    const openingConditions = [...baseConditions];
    const periodConditions = [...baseConditions];

    if (filters?.fromAt) {
      values.push(filters.fromAt);
      const fromRef = `$${values.length}::timestamptz`;
      openingConditions.push(`coalesce(pfm.posted_at, pfm.created_at) < ${fromRef}`);
      periodConditions.push(`coalesce(pfm.posted_at, pfm.created_at) >= ${fromRef}`);
    }
    if (filters?.toAt) {
      values.push(filters.toAt);
      periodConditions.push(`coalesce(pfm.posted_at, pfm.created_at) <= $${values.length}::timestamptz`);
    }

    const openingWhere = openingConditions.length ? `where ${openingConditions.join(' and ')}` : '';
    const periodWhere = periodConditions.length ? `where ${periodConditions.join(' and ')}` : '';

    const result = await pool.query(
      `
      with opening as (
        select coalesce(sum(
          case
            when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd
            when pfm.direction in ('outflow', 'credit') then -pfm.base_amount_usd
            else 0
          end
        ), 0)::numeric as opening_balance_usd
        from party_financial_movements pfm
        ${openingWhere}
      ),
      period as (
        select
          coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)::numeric as period_inflow_usd,
          coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)::numeric as period_outflow_usd
        from party_financial_movements pfm
        ${periodWhere}
      )
      select
        opening.opening_balance_usd,
        period.period_inflow_usd,
        period.period_outflow_usd,
        (opening.opening_balance_usd + period.period_inflow_usd - period.period_outflow_usd)::numeric as closing_balance_usd
      from opening, period
      `,
      values,
    );

    return result.rows[0];
  }

  async listPartyLedger(scope?: DataScope, filters?: PartyLedgerFilters) {
    const scoped = buildScopeWhere(scope, 1, 'pfm', true);
    const values = [...scoped.values];
    const conditions = [...scoped.conditions];

    if (filters?.partyType) {
      values.push(filters.partyType);
      conditions.push(`pfm.party_type = $${values.length}`);
    }
    if (filters?.partyId) {
      values.push(filters.partyId);
      conditions.push(`pfm.party_id = $${values.length}`);
    }
    if (filters?.fromAt) {
      values.push(filters.fromAt);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) >= $${values.length}::timestamptz`);
    }
    if (filters?.toAt) {
      values.push(filters.toAt);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) <= $${values.length}::timestamptz`);
    }
    if (filters?.includeReversals === false) {
      conditions.push('pfm.is_reversal = false');
    }

    const page = Math.max(1, filters?.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, filters?.pageSize ?? 25));
    const offset = (page - 1) * pageSize;

    values.push(String(pageSize));
    const limitRef = `$${values.length}`;
    values.push(String(offset));
    const offsetRef = `$${values.length}`;

    const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';

    const rowsResult = await pool.query(
      `
      select
        pfm.*,
        coalesce(pfm.posted_at, pfm.created_at) as effective_at,
        case
          when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd
          when pfm.direction in ('outflow', 'credit') then -pfm.base_amount_usd
          else 0
        end as signed_base_amount_usd,
        count(*) over()::int as total_count
      from party_financial_movements pfm
      ${whereClause}
      order by coalesce(pfm.posted_at, pfm.created_at) desc, pfm.id desc
      limit ${limitRef}
      offset ${offsetRef}
      `,
      values,
    );

    const total = rowsResult.rows.length ? Number(rowsResult.rows[0].total_count) : 0;
    const rows = rowsResult.rows.map((row) => {
      const { total_count, ...rest } = row;
      return rest;
    });

    return {
      page,
      pageSize,
      total,
      rows,
    };
  }

  async getPartyCurrencySummary(scope?: DataScope, filters?: PartyStatementFilters) {
    const scoped = buildScopeWhere(scope, 1, 'pfm', true);
    const values = [...scoped.values];
    const conditions = [...scoped.conditions];

    if (filters?.partyType) {
      values.push(filters.partyType);
      conditions.push(`pfm.party_type = $${values.length}`);
    }
    if (filters?.partyId) {
      values.push(filters.partyId);
      conditions.push(`pfm.party_id = $${values.length}`);
    }
    if (filters?.fromAt) {
      values.push(filters.fromAt);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) >= $${values.length}::timestamptz`);
    }
    if (filters?.toAt) {
      values.push(filters.toAt);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) <= $${values.length}::timestamptz`);
    }
    if (filters?.includeReversals === false) {
      conditions.push('pfm.is_reversal = false');
    }

    const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
    const result = await pool.query(
      `
      select
        pfm.original_currency,
        count(*)::int as entries_count,
        coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.original_amount else 0 end), 0)::numeric as inflow_original_amount,
        coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.original_amount else 0 end), 0)::numeric as outflow_original_amount,
        (
          coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.original_amount else 0 end), 0)
          - coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.original_amount else 0 end), 0)
        )::numeric as net_original_amount,
        coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)::numeric as inflow_base_usd,
        coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)::numeric as outflow_base_usd,
        (
          coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)
          - coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)
        )::numeric as net_base_usd
      from party_financial_movements pfm
      ${whereClause}
      group by pfm.original_currency
      order by pfm.original_currency asc
      `,
      values,
    );
    return result.rows;
  }

  async getPartyAnalyticsSnapshot(scope?: DataScope, filters?: PartyAnalyticsFilters) {
    const scoped = buildScopeWhere(scope, 1, 'pfm', true);
    const values = [...scoped.values];
    const conditions = [...scoped.conditions];

    if (filters?.partyType) {
      values.push(filters.partyType);
      conditions.push(`pfm.party_type = $${values.length}`);
    }
    if (filters?.partyId) {
      values.push(filters.partyId);
      conditions.push(`pfm.party_id = $${values.length}`);
    }
    if (filters?.fromAt) {
      values.push(filters.fromAt);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) >= $${values.length}::timestamptz`);
    }
    if (filters?.toAt) {
      values.push(filters.toAt);
      conditions.push(`coalesce(pfm.posted_at, pfm.created_at) <= $${values.length}::timestamptz`);
    }
    if (filters?.includeReversals === false) {
      conditions.push('pfm.is_reversal = false');
    }

    const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
    const topN = Math.min(20, Math.max(1, filters?.topN ?? 5));

    values.push(String(topN));
    const topNRef = `$${values.length}`;

    const [kpis, topParties, trend] = await Promise.all([
      pool.query(
        `
        select
          count(*)::int as entries_count,
          count(distinct concat(pfm.party_type, ':', pfm.party_id))::int as parties_count,
          coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)::numeric as inflow_base_usd,
          coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)::numeric as outflow_base_usd,
          (
            coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)
            - coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)
          )::numeric as net_base_usd
        from party_financial_movements pfm
        ${whereClause}
        `,
        values.slice(0, -1),
      ),
      pool.query(
        `
        select
          t.party_type,
          t.party_id,
          t.entries_count,
          t.inflow_base_usd,
          t.outflow_base_usd,
          t.net_base_usd,
          case
            when t.party_type = 'customer' then c.name
            when t.party_type = 'sender_receiver' then sr.full_name
            when t.party_type = 'agent' then a.name
            else null
          end as party_name
        from (
          select
            pfm.party_type,
            pfm.party_id,
            count(*)::int as entries_count,
            coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)::numeric as inflow_base_usd,
            coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)::numeric as outflow_base_usd,
            (
              coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)
              - coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)
            )::numeric as net_base_usd
          from party_financial_movements pfm
          ${whereClause}
          group by pfm.party_type, pfm.party_id
        ) t
        left join customers c on t.party_type = 'customer' and c.id = t.party_id::uuid
        left join senders_receivers sr on t.party_type = 'sender_receiver' and sr.id = t.party_id::uuid
        left join agents a on t.party_type = 'agent' and a.id = t.party_id::uuid
        where
          abs(t.net_base_usd) > 0.0001
          or t.inflow_base_usd > 0.0001
          or t.outflow_base_usd > 0.0001
        order by abs(t.net_base_usd) desc, t.party_type asc, t.party_id asc
        limit ${topNRef}
        `,
        values,
      ),
      pool.query(
        `
        select
          date_trunc('day', coalesce(pfm.posted_at, pfm.created_at)) as day,
          coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)::numeric as inflow_base_usd,
          coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)::numeric as outflow_base_usd,
          (
            coalesce(sum(case when pfm.direction in ('inflow', 'debit') then pfm.base_amount_usd else 0 end), 0)
            - coalesce(sum(case when pfm.direction in ('outflow', 'credit') then pfm.base_amount_usd else 0 end), 0)
          )::numeric as net_base_usd
        from party_financial_movements pfm
        ${whereClause}
        group by date_trunc('day', coalesce(pfm.posted_at, pfm.created_at))
        order by day asc
        `,
        values.slice(0, -1),
      ),
    ]);

    return {
      kpis: kpis.rows[0] ?? {
        entries_count: 0,
        parties_count: 0,
        inflow_base_usd: 0,
        outflow_base_usd: 0,
        net_base_usd: 0,
      },
      topParties: topParties.rows,
      trend: trend.rows,
    };
  }

  private async applyCashboxBalanceDelta(client: any, cashboxId: string | null | undefined, currency: string, delta: number) {
    if (!cashboxId) return;
    const cur = String(currency || '').toUpperCase();
    const result = await client.query(
      `
      update cashboxes
      set current_balance = current_balance + $2::numeric, updated_at = now()
      where id = $1::uuid and currency_code = $3
      returning id
      `,
      [cashboxId, delta, cur],
    );
    if (!result.rowCount) {
      throw new HttpError(400, 'صندوق غير موجود أو العملة لا تطابق عملة الصندوق.');
    }
  }

  /** Resolve cashbox for auto-generated delivery receipts: agent box → company HQ same currency. */
  async resolveDefaultCashboxForAutoReceipt(
    client: any,
    companyId: string,
    agentId: string | null | undefined,
    currency: string,
  ): Promise<string | null> {
    const cur = String(currency || '').toUpperCase();
    if (agentId) {
      const agentBox = await client.query(
        `
        select id from cashboxes
        where company_id = $1::uuid and agent_id = $2::uuid and is_active = true and currency_code = $3
        order by created_at asc
        limit 1
        `,
        [companyId, agentId, cur],
      );
      if (agentBox.rows[0]?.id) return agentBox.rows[0].id as string;
    }
    const hq = await client.query(
      `
      select id from cashboxes
      where company_id = $1::uuid and type = 'COMPANY' and is_active = true and currency_code = $2
      order by created_at asc
      limit 1
      `,
      [companyId, cur],
    );
    return (hq.rows[0]?.id as string) ?? null;
  }

  async insertCashboxAndMovementForReceipt(client: any, voucher: any) {
    await client.query(
      `
      insert into cashbox_transactions(
        transaction_type, source_voucher_type, source_voucher_id, branch_id, agent_id, shipment_id, delivery_id,
        notes, original_amount, original_currency, exchange_rate_to_usd, base_amount_usd, created_by_user_id,
        company_id, cashbox_id, created_at
      ) values(
        'inflow', 'receipt', $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10, $11,
        coalesce($12, (select id from companies where is_active = true order by created_at limit 1)),
        $13, coalesce($14::timestamptz, now())
      )
      on conflict do nothing
      `,
      [
        voucher.id,
        voucher.branch_id,
        voucher.agent_id,
        voucher.shipment_id,
        voucher.delivery_id,
        voucher.notes ?? 'Receipt voucher cash impact',
        voucher.original_amount,
        voucher.original_currency,
        voucher.exchange_rate_to_usd,
        voucher.base_amount_usd,
        voucher.created_by_user_id,
        voucher.company_id ?? null,
        voucher.cashbox_id ?? null,
        voucher.created_at ?? null,
      ],
    );

    if (voucher.cashbox_id) {
      await this.applyCashboxBalanceDelta(client, voucher.cashbox_id, voucher.original_currency, Number(voucher.original_amount));
    }

    const partyType = voucher.customer_id ? 'customer' : voucher.sender_receiver_id ? 'sender_receiver' : voucher.agent_id ? 'agent' : null;
    const partyId = voucher.customer_id || voucher.sender_receiver_id || voucher.agent_id;

    if (partyType && partyId) {
      await client.query(
        `
        insert into party_financial_movements(
          party_type, party_id, movement_type, voucher_type, voucher_id, shipment_id, delivery_id,
          branch_id, agent_id, direction, notes, original_amount, original_currency, exchange_rate_to_usd,
          base_amount_usd, created_by_user_id,
          reference_type, reference_id, reference_no, debit_amount, credit_amount,
          currency_code, exchange_rate, cashbox_id, payment_method, posted_at
        ) values(
          $1, $2, 'voucher_receipt', 'receipt', $3, $4, $5,
          $6, $7, 'credit', $8, $9, $10, $11,
          $12, $13,
          case when $4::uuid is not null then 'SHIPMENT' else 'RECEIPT' end,
          coalesce($4::uuid, $3::uuid), $14, 0, $9,
          $10, $11, $15, 'cash', now()
        )
        on conflict do nothing
        `,
        [
          partyType,
          partyId,
          voucher.id,
          voucher.shipment_id,
          voucher.delivery_id,
          voucher.branch_id,
          voucher.agent_id,
          voucher.notes ?? 'Receipt movement',
          voucher.original_amount,
          voucher.original_currency,
          voucher.exchange_rate_to_usd,
          voucher.base_amount_usd,
          voucher.created_by_user_id,
          voucher.voucher_no,
          voucher.cashbox_id ?? null,
        ],
      );
    }
  }

  async insertCashboxAndMovementForPayment(client: any, voucher: any) {
    await client.query(
      `
      insert into cashbox_transactions(
        transaction_type, source_voucher_type, source_voucher_id, branch_id, agent_id, shipment_id, delivery_id,
        notes, original_amount, original_currency, exchange_rate_to_usd, base_amount_usd, created_by_user_id,
        company_id, cashbox_id, created_at
      ) values(
        'outflow', 'payment', $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10, $11,
        coalesce($12, (select id from companies where is_active = true order by created_at limit 1)),
        $13, coalesce($14::timestamptz, now())
      )
      on conflict do nothing
      `,
      [
        voucher.id,
        voucher.branch_id,
        voucher.agent_id,
        voucher.shipment_id,
        voucher.delivery_id,
        voucher.notes ?? 'Payment voucher cash impact',
        voucher.original_amount,
        voucher.original_currency,
        voucher.exchange_rate_to_usd,
        voucher.base_amount_usd,
        voucher.created_by_user_id,
        voucher.company_id ?? null,
        voucher.cashbox_id ?? null,
        voucher.created_at ?? null,
      ],
    );

    if (voucher.cashbox_id) {
      await this.applyCashboxBalanceDelta(
        client,
        voucher.cashbox_id,
        voucher.original_currency,
        -Number(voucher.original_amount),
      );
    }

    const partyType = voucher.customer_id ? 'customer' : voucher.sender_receiver_id ? 'sender_receiver' : voucher.agent_id ? 'agent' : null;
    const partyId = voucher.customer_id || voucher.sender_receiver_id || voucher.agent_id;

    if (partyType && partyId) {
      await client.query(
        `
        insert into party_financial_movements(
          party_type, party_id, movement_type, voucher_type, voucher_id, shipment_id, delivery_id,
          branch_id, agent_id, direction, notes, original_amount, original_currency, exchange_rate_to_usd,
          base_amount_usd, created_by_user_id
        ) values(
          $1, $2, 'voucher_payment', 'payment', $3, $4, $5,
          $6, $7, 'debit', $8, $9, $10, $11,
          $12, $13
        )
        on conflict do nothing
        `,
        [
          partyType,
          partyId,
          voucher.id,
          voucher.shipment_id,
          voucher.delivery_id,
          voucher.branch_id,
          voucher.agent_id,
          voucher.notes ?? 'Payment movement',
          voucher.original_amount,
          voucher.original_currency,
          voucher.exchange_rate_to_usd,
          voucher.base_amount_usd,
          voucher.created_by_user_id,
        ],
      );
    }
  }

  private reverseDirection(direction: 'debit' | 'credit' | 'inflow' | 'outflow') {
    if (direction === 'inflow') return 'outflow';
    if (direction === 'outflow') return 'inflow';
    if (direction === 'debit') return 'credit';
    return 'debit';
  }

  private reverseCashboxType(transactionType: 'inflow' | 'outflow') {
    return transactionType === 'inflow' ? 'outflow' : 'inflow';
  }

  private async createVoucherReversalEntries(client: any, voucherType: 'receipt' | 'payment', voucher: any, reason: string) {
    const cashboxOriginals = await client.query(
      `
      select *
      from cashbox_transactions
      where source_voucher_type = $1
        and source_voucher_id = $2
        and is_reversal = false
      `,
      [voucherType, voucher.id],
    );

    for (const row of cashboxOriginals.rows) {
      await client.query(
        `
        insert into cashbox_transactions(
          transaction_type, source_voucher_type, source_voucher_id, branch_id, agent_id, shipment_id, delivery_id,
          notes, original_amount, original_currency, exchange_rate_to_usd, base_amount_usd, created_by_user_id,
          is_reversal, reversal_of_cashbox_transaction_id, company_id, cashbox_id
        )
        values(
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          true, $14,
          coalesce($15, (select id from companies where is_active = true order by created_at limit 1)),
          $16
        )
        on conflict do nothing
        `,
        [
          this.reverseCashboxType(row.transaction_type),
          row.source_voucher_type,
          row.source_voucher_id,
          row.branch_id,
          row.agent_id,
          row.shipment_id,
          row.delivery_id,
          `Reversal: ${reason}`,
          row.original_amount,
          row.original_currency,
          row.exchange_rate_to_usd,
          row.base_amount_usd,
          voucher.created_by_user_id,
          row.id,
          row.company_id ?? null,
          row.cashbox_id ?? null,
        ],
      );

      if (row.cashbox_id) {
        const amt = Number(row.original_amount);
        const balDelta = row.transaction_type === 'inflow' ? -amt : amt;
        await this.applyCashboxBalanceDelta(client, row.cashbox_id, row.original_currency, balDelta);
      }
    }

    const partyOriginals = await client.query(
      `
      select *
      from party_financial_movements
      where voucher_type = $1
        and voucher_id = $2
        and is_reversal = false
      `,
      [voucherType, voucher.id],
    );

    for (const row of partyOriginals.rows) {
      await client.query(
        `
        insert into party_financial_movements(
          party_type, party_id, movement_type, voucher_type, voucher_id, shipment_id, delivery_id,
          branch_id, agent_id, direction, notes, original_amount, original_currency, exchange_rate_to_usd,
          base_amount_usd, created_by_user_id, is_reversal, reversal_of_movement_id
        )
        values(
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13, $14,
          $15, $16, true, $17
        )
        on conflict do nothing
        `,
        [
          row.party_type,
          row.party_id,
          row.movement_type,
          row.voucher_type,
          row.voucher_id,
          row.shipment_id,
          row.delivery_id,
          row.branch_id,
          row.agent_id,
          this.reverseDirection(row.direction),
          `Reversal: ${reason}`,
          row.original_amount,
          row.original_currency,
          row.exchange_rate_to_usd,
          row.base_amount_usd,
          voucher.created_by_user_id,
          row.id,
        ],
      );
    }
  }

  async createReceiptVoucherWithClient(client: PoolClient, input: ReceiptVoucherInput) {
    const effectiveRate = input.exchangeRateToUsd ?? 1;
    const created = await client.query(
      `
      insert into receipt_vouchers(
        voucher_no, branch_id, agent_id, shipment_id, delivery_id, customer_id, sender_receiver_id,
        related_entity_type, related_entity_id, status, notes, original_amount, original_currency,
        exchange_rate_to_usd, base_amount_usd, created_by_user_id, company_id, cashbox_id, created_at, updated_at
      ) values(
        $1,$2,$3,$4,$5,$6,$7,
        $8,$9,$10,$11,$12,$13,
        $14,$15,$16,
        coalesce($17::uuid, (select id from companies where is_active = true order by created_at asc limit 1)),
        $18, coalesce($19::timestamptz, now()), now()
      )
      returning *
      `,
      [
        input.voucherNo,
        input.branchId ?? null,
        input.agentId ?? null,
        input.shipmentId ?? null,
        input.deliveryId ?? null,
        input.customerId ?? null,
        input.senderReceiverId ?? null,
        input.relatedEntityType ?? null,
        input.relatedEntityId ?? null,
        input.status,
        input.notes ?? null,
        input.originalAmount,
        input.originalCurrency,
        effectiveRate,
        input.baseAmountUsd ?? Number((input.originalAmount * effectiveRate).toFixed(2)),
        input.createdByUserId ?? null,
        input.companyId ?? null,
        input.cashboxId ?? null,
        input.createdAt ?? null,
      ],
    );
    const voucher = created.rows[0];
    if (voucher.status === 'confirmed') {
      await this.insertCashboxAndMovementForReceipt(client, voucher);
    }
    return voucher;
  }

  async createReceiptVoucher(input: ReceiptVoucherInput) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const voucher = await this.createReceiptVoucherWithClient(client, input);
      await client.query('commit');
      return voucher;
    } catch (error: any) {
      await client.query('rollback');
      if (error?.code === '23505' && String(error?.detail || '').includes('delivery_id')) {
        throw new HttpError(409, 'Receipt voucher already generated for this delivery.');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async insertShipmentChargeMovement(
    client: PoolClient,
    input: {
      partyType: 'customer' | 'sender_receiver' | 'agent';
      partyId: string;
      shipmentId: string;
      branchId: string | null;
      agentId: string | null;
      amount: number;
      currency: string;
      exchangeRateToUsd: number;
      baseAmountUsd: number;
      notes: string;
      createdByUserId: string | null;
      shipmentNo: string;
    },
  ) {
    await client.query(
      `
      insert into party_financial_movements(
        party_type, party_id, movement_type, voucher_type, voucher_id, shipment_id,
        branch_id, agent_id, direction, notes, original_amount, original_currency,
        exchange_rate_to_usd, base_amount_usd, created_by_user_id,
        reference_type, reference_id, reference_no,
        debit_amount, credit_amount, currency_code, exchange_rate, posted_at
      ) values (
        $1, $2, 'shipment_charge', null, null, $3,
        $4, $5, 'debit', $6, $7, $8,
        $9, $10, $11,
        'SHIPMENT', $3, $12,
        $7, 0, $8, $9, now()
      )
      `,
      [
        input.partyType,
        input.partyId,
        input.shipmentId,
        input.branchId,
        input.agentId,
        input.notes,
        input.amount,
        input.currency,
        input.exchangeRateToUsd,
        input.baseAmountUsd,
        input.createdByUserId,
        input.shipmentNo,
      ],
    );
  }

  async insertShipmentBreakdownMovements(
    client: PoolClient,
    input: {
      partyType: 'customer' | 'sender_receiver' | 'agent';
      partyId: string;
      shipmentId: string;
      branchId: string | null;
      agentId: string | null;
      currency: string;
      exchangeRateToUsd: number;
      createdByUserId: string | null;
      shipmentNo: string;
      senderName?: string | null;
      breakdown: ShipmentFinancialBreakdown;
      effectiveDate?: string;
    },
  ) {
    const metadata = buildShipmentBreakdownMetadata(input.breakdown);
    const skipPrepaidShippingFeeOnAgent =
      input.partyType === 'agent' &&
      input.breakdown.prepaidAmount > 0 &&
      input.breakdown.companyShippingFee > 0 &&
      input.breakdown.prepaidAmount >= input.breakdown.companyShippingFee - 0.0001;
    const agentShippingFee = skipPrepaidShippingFeeOnAgent ? 0 : input.breakdown.companyShippingFee;
    const components = [
      {
        movementType: 'shipment_shipping_fee' as ShipmentComponentMovementType,
        amount: agentShippingFee,
        notes: `أجور شحن للشركة — الشحنة رقم ${input.shipmentNo}`,
      },
      {
        movementType: 'sender_collection_trust' as ShipmentComponentMovementType,
        amount: input.breakdown.senderCollectionAmount,
        notes: `تحصيل لصالح المرسل${input.senderName ? ` ${input.senderName}` : ''} — الشحنة رقم ${input.shipmentNo}`,
      },
      {
        movementType: 'loading_dues' as ShipmentComponentMovementType,
        amount: input.breakdown.loadingDuesAmount,
        notes: `مستحقات تحميل / إضافي — الشحنة رقم ${input.shipmentNo}`,
      },
      {
        movementType: 'shipment_hawala_trust' as ShipmentComponentMovementType,
        amount: input.breakdown.hawalaAmount,
        notes: `أصل حوالة بعهدة الوكيل — الشحنة رقم ${input.shipmentNo}`,
      },
      {
        movementType: 'shipment_transfer_service_fee' as ShipmentComponentMovementType,
        amount: input.breakdown.transferServiceFeeAmount,
        notes: `أجرة خدمة حوالة مرتبطة بالشحنة — الشحنة رقم ${input.shipmentNo}`,
      },
      {
        movementType: 'general_collection' as ShipmentComponentMovementType,
        amount: input.breakdown.generalCollectionAmount,
        notes: `تحصيل إضافي — الشحنة رقم ${input.shipmentNo}`,
      },
    ].filter((component) => component.amount > 0);

    for (const component of components) {
      const baseAmountUsd = Number((component.amount * input.exchangeRateToUsd).toFixed(2));
      await client.query(
        `
        insert into party_financial_movements(
          party_type, party_id, movement_type, voucher_type, voucher_id, shipment_id,
          branch_id, agent_id, direction, notes, original_amount, original_currency,
          exchange_rate_to_usd, base_amount_usd, created_by_user_id,
          reference_type, reference_id, reference_no,
          debit_amount, credit_amount, currency_code, exchange_rate, posted_at, metadata
        ) values (
          $1, $2, $3, null, null, $4,
          $5, $6, 'debit', $7, $8, $9,
          $10, $11, $12,
          'SHIPMENT', $4, $13,
          $8, 0, $9, $10, coalesce($15::timestamptz, now()), $14::jsonb
        )
        on conflict do nothing
        `,
        [
          input.partyType,
          input.partyId,
          component.movementType,
          input.shipmentId,
          input.branchId,
          input.agentId,
          component.notes,
          component.amount,
          input.currency,
          input.exchangeRateToUsd,
          baseAmountUsd,
          input.createdByUserId,
          input.shipmentNo,
          JSON.stringify({ ...metadata, component: component.movementType }),
          input.effectiveDate ?? null,
        ],
      );
    }
  }

  /** صافي المدين على الوكيل لهذه الشحنة بالدولار (موجب = مطلوب منه، بعد خصم أي حسومات سابقة). */
  async getShipmentAgentNetUsd(shipmentId: string): Promise<number> {
    const result = await pool.query(
      `
      select coalesce(sum(
        case
          when direction in ('inflow', 'debit') then base_amount_usd
          when direction in ('outflow', 'credit') then -base_amount_usd
          else 0
        end
      ), 0)::numeric as net_usd
      from party_financial_movements
      where shipment_id = $1 and party_type = 'agent'
      `,
      [shipmentId],
    );
    return Number(result.rows[0]?.net_usd ?? 0);
  }

  async insertShipmentDiscountMovement(
    client: PoolClient,
    input: {
      shipmentId: string;
      shipmentNo: string;
      agentId: string;
      branchId: string | null;
      notes: string | null;
      amountUsd: number;
      createdByUserId: string | null;
    },
  ): Promise<string> {
    const result = await client.query(
      `
      insert into party_financial_movements(
        party_type, party_id, movement_type, voucher_type, voucher_id, shipment_id,
        branch_id, agent_id, direction, notes, original_amount, original_currency,
        exchange_rate_to_usd, base_amount_usd, created_by_user_id,
        reference_type, reference_id, reference_no,
        debit_amount, credit_amount, currency_code, exchange_rate, posted_at
      ) values (
        'agent', $1, 'shipment_discount', null, null, $2,
        $3, $1, 'credit', $4, $5, 'USD',
        1, $5, $6,
        'SHIPMENT', $2, $7,
        0, $5, 'USD', 1, now()
      )
      returning id
      `,
      [input.agentId, input.shipmentId, input.branchId, input.notes, input.amountUsd, input.createdByUserId, input.shipmentNo],
    );
    return result.rows[0].id as string;
  }

  async insertShipmentDiscountReversalMovement(
    client: PoolClient,
    input: {
      shipmentId: string;
      shipmentNo: string;
      agentId: string;
      branchId: string | null;
      notes: string | null;
      amountUsd: number;
      createdByUserId: string | null;
    },
  ): Promise<string> {
    const result = await client.query(
      `
      insert into party_financial_movements(
        party_type, party_id, movement_type, voucher_type, voucher_id, shipment_id,
        branch_id, agent_id, direction, notes, original_amount, original_currency,
        exchange_rate_to_usd, base_amount_usd, created_by_user_id,
        reference_type, reference_id, reference_no,
        debit_amount, credit_amount, currency_code, exchange_rate, posted_at, is_reversal
      ) values (
        'agent', $1, 'shipment_discount', null, null, $2,
        $3, $1, 'debit', $4, $5, 'USD',
        1, $5, $6,
        'SHIPMENT', $2, $7,
        $5, 0, 'USD', 1, now(), true
      )
      returning id
      `,
      [input.agentId, input.shipmentId, input.branchId, input.notes, input.amountUsd, input.createdByUserId, input.shipmentNo],
    );
    return result.rows[0].id as string;
  }

  async listPartyMovementsForShipment(shipmentId: string, scope?: DataScope) {
    const scoped = buildScopeWhere(scope, 2, 'pfm', true);
    const values: unknown[] = [shipmentId, ...scoped.values];
    const conditions: string[] = ['pfm.shipment_id = $1', ...scoped.conditions];
    const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
    const result = await pool.query(
      `
      select pfm.*, coalesce(pfm.posted_at, pfm.created_at) as effective_at from party_financial_movements pfm
      ${whereClause}
      order by coalesce(pfm.posted_at, pfm.created_at) asc, pfm.id asc
      `,
      values,
    );
    return result.rows;
  }

  async updateReceiptVoucher(id: string, payload: Partial<ReceiptVoucherInput>, scope?: DataScope) {
    const existing = await this.getReceiptVoucherById(id, scope);
    if (!existing) return null;

    let nextCashboxId = existing.cashbox_id as string | null | undefined;
    if (existing.status === 'draft' && payload.cashboxId !== undefined) {
      nextCashboxId = payload.cashboxId ?? null;
    }

    const client = await pool.connect();
    try {
      await client.query('begin');
      const expectsUpdatedAt = Boolean(payload.expectedUpdatedAt);
      const updated = await client.query(
        `
        update receipt_vouchers
        set
          status = coalesce($2, status),
          notes = coalesce($3, notes),
          original_amount = coalesce($4, original_amount),
          original_currency = coalesce($5, original_currency),
          exchange_rate_to_usd = coalesce($6, exchange_rate_to_usd),
          base_amount_usd = coalesce($7, base_amount_usd),
          cashbox_id = $10,
          created_at = coalesce($11::timestamptz, created_at),
          updated_at = now()
        where id = $1
          and (
            $8::boolean = false
            or date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $9::timestamptz)
          )
        returning *
        `,
        [
          id,
          payload.status ?? null,
          payload.notes ?? null,
          payload.originalAmount ?? null,
          payload.originalCurrency ?? null,
          payload.exchangeRateToUsd ?? null,
          payload.baseAmountUsd ?? null,
          expectsUpdatedAt,
          payload.expectedUpdatedAt ?? null,
          nextCashboxId ?? null,
          payload.createdAt ?? null,
        ],
      );
      const voucher = updated.rows[0];
      const movedToConfirmed = existing.status !== 'confirmed' && voucher.status === 'confirmed';
      const movedToCancelled = existing.status === 'confirmed' && voucher.status === 'cancelled';
      if (movedToConfirmed) {
        await this.insertCashboxAndMovementForReceipt(client, voucher);
      }
      if (movedToCancelled) {
        await this.createVoucherReversalEntries(client, 'receipt', voucher, `Receipt voucher ${voucher.voucher_no} cancelled`);
      }
      await client.query('commit');
      return voucher;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateReceiptVoucherWithClient(client: PoolClient, id: string, payload: Partial<ReceiptVoucherInput>) {
    const existingResult = await client.query(
      `
      select * from receipt_vouchers
      where id = $1
      for update
      `,
      [id],
    );
    const existing = existingResult.rows[0];
    if (!existing) return null;

    let nextCashboxId = existing.cashbox_id as string | null | undefined;
    if (existing.status === 'draft' && payload.cashboxId !== undefined) {
      nextCashboxId = payload.cashboxId ?? null;
    }

    const expectsUpdatedAt = Boolean(payload.expectedUpdatedAt);
    const updated = await client.query(
      `
      update receipt_vouchers
      set
        status = coalesce($2, status),
        notes = coalesce($3, notes),
        original_amount = coalesce($4, original_amount),
        original_currency = coalesce($5, original_currency),
        exchange_rate_to_usd = coalesce($6, exchange_rate_to_usd),
        base_amount_usd = coalesce($7, base_amount_usd),
        cashbox_id = $10,
        created_at = coalesce($11::timestamptz, created_at),
        updated_at = now()
      where id = $1
        and (
          $8::boolean = false
          or date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $9::timestamptz)
        )
      returning *
      `,
      [
        id,
        payload.status ?? null,
        payload.notes ?? null,
        payload.originalAmount ?? null,
        payload.originalCurrency ?? null,
        payload.exchangeRateToUsd ?? null,
        payload.baseAmountUsd ?? null,
        expectsUpdatedAt,
        payload.expectedUpdatedAt ?? null,
        nextCashboxId ?? null,
        payload.createdAt ?? null,
      ],
    );
    const voucher = updated.rows[0];
    const movedToConfirmed = existing.status !== 'confirmed' && voucher.status === 'confirmed';
    const movedToCancelled = existing.status === 'confirmed' && voucher.status === 'cancelled';
    if (movedToConfirmed) {
      await this.insertCashboxAndMovementForReceipt(client, voucher);
    }
    if (movedToCancelled) {
      await this.createVoucherReversalEntries(client, 'receipt', voucher, `Receipt voucher ${voucher.voucher_no} cancelled`);
    }
    return voucher;
  }

  async createPaymentVoucherWithClient(client: PoolClient, input: PaymentVoucherInput) {
    const effectiveRate = input.exchangeRateToUsd ?? 1;
    const created = await client.query(
      `
      insert into payment_vouchers(
        voucher_no, branch_id, agent_id, shipment_id, delivery_id, customer_id, sender_receiver_id,
        related_entity_type, related_entity_id, status, notes, original_amount, original_currency,
        exchange_rate_to_usd, base_amount_usd, created_by_user_id, company_id, cashbox_id, created_at, expense_account_id
      ) values(
        $1,$2,$3,$4,$5,$6,$7,
        $8,$9,$10,$11,$12,$13,
        $14,$15,$16,
        coalesce($17, (select id from companies where is_active = true order by created_at limit 1)),
        $18, coalesce($19::timestamptz, now()), $20
      )
      returning *
      `,
      [
        input.voucherNo,
        input.branchId ?? null,
        input.agentId ?? null,
        input.shipmentId ?? null,
        input.deliveryId ?? null,
        input.customerId ?? null,
        input.senderReceiverId ?? null,
        input.relatedEntityType ?? null,
        input.relatedEntityId ?? null,
        input.status,
        input.notes ?? null,
        input.originalAmount,
        input.originalCurrency,
        effectiveRate,
        input.baseAmountUsd ?? Number((input.originalAmount * effectiveRate).toFixed(2)),
        input.createdByUserId ?? null,
        input.companyId ?? null,
        input.cashboxId ?? null,
        input.createdAt ?? null,
        input.expenseAccountId ?? null,
      ],
    );
    const voucher = created.rows[0];
    if (voucher.status === 'confirmed') {
      await this.insertCashboxAndMovementForPayment(client, voucher);
    }
    return voucher;
  }

  async createPaymentVoucher(input: PaymentVoucherInput) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const voucher = await this.createPaymentVoucherWithClient(client, input);
      await client.query('commit');
      return voucher;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async updatePaymentVoucher(id: string, payload: Partial<PaymentVoucherInput>, scope?: DataScope) {
    const existing = await this.getPaymentVoucherById(id, scope);
    if (!existing) return null;

    let nextCashboxId = existing.cashbox_id as string | null | undefined;
    if (existing.status === 'draft' && payload.cashboxId !== undefined) {
      nextCashboxId = payload.cashboxId ?? null;
    }

    const client = await pool.connect();
    try {
      await client.query('begin');
      const expectsUpdatedAt = Boolean(payload.expectedUpdatedAt);
      const updated = await client.query(
        `
        update payment_vouchers
        set
          status = coalesce($2, status),
          notes = coalesce($3, notes),
          original_amount = coalesce($4, original_amount),
          original_currency = coalesce($5, original_currency),
          exchange_rate_to_usd = coalesce($6, exchange_rate_to_usd),
          base_amount_usd = coalesce($7, base_amount_usd),
          cashbox_id = $10,
          created_at = coalesce($11::timestamptz, created_at),
          updated_at = now()
        where id = $1
          and (
            $8::boolean = false
            or date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $9::timestamptz)
          )
        returning *
        `,
        [
          id,
          payload.status ?? null,
          payload.notes ?? null,
          payload.originalAmount ?? null,
          payload.originalCurrency ?? null,
          payload.exchangeRateToUsd ?? null,
          payload.baseAmountUsd ?? null,
          expectsUpdatedAt,
          payload.expectedUpdatedAt ?? null,
          nextCashboxId ?? null,
          payload.createdAt ?? null,
        ],
      );
      const voucher = updated.rows[0];
      const movedToConfirmed = existing.status !== 'confirmed' && voucher.status === 'confirmed';
      const movedToCancelled = existing.status === 'confirmed' && voucher.status === 'cancelled';
      if (movedToConfirmed) {
        await this.insertCashboxAndMovementForPayment(client, voucher);
      }
      if (movedToCancelled) {
        await this.createVoucherReversalEntries(client, 'payment', voucher, `Payment voucher ${voucher.voucher_no} cancelled`);
      }
      await client.query('commit');
      return voucher;
    } finally {
      client.release();
    }
  }

  async updatePaymentVoucherWithClient(client: PoolClient, id: string, payload: Partial<PaymentVoucherInput>) {
    const existingResult = await client.query(`select * from payment_vouchers where id = $1 for update`, [id]);
    const existing = existingResult.rows[0];
    if (!existing) return null;

    let nextCashboxId = existing.cashbox_id as string | null | undefined;
    if (existing.status === 'draft' && payload.cashboxId !== undefined) {
      nextCashboxId = payload.cashboxId ?? null;
    }
    const updated = await client.query(
      `
      update payment_vouchers
      set status = coalesce($2, status),
          notes = coalesce($3, notes),
          original_amount = coalesce($4, original_amount),
          original_currency = coalesce($5, original_currency),
          exchange_rate_to_usd = coalesce($6, exchange_rate_to_usd),
          base_amount_usd = coalesce($7, base_amount_usd),
          cashbox_id = $8,
          created_at = coalesce($9::timestamptz, created_at),
          updated_at = now()
      where id = $1
      returning *
      `,
      [
        id,
        payload.status ?? null,
        payload.notes ?? null,
        payload.originalAmount ?? null,
        payload.originalCurrency ?? null,
        payload.exchangeRateToUsd ?? null,
        payload.baseAmountUsd ?? null,
        nextCashboxId ?? null,
        payload.createdAt ?? null,
      ],
    );
    const voucher = updated.rows[0];
    if (existing.status !== 'confirmed' && voucher.status === 'confirmed') {
      await this.insertCashboxAndMovementForPayment(client, voucher);
    }
    if (existing.status === 'confirmed' && voucher.status === 'cancelled') {
      await this.createVoucherReversalEntries(client, 'payment', voucher, `Payment voucher ${voucher.voucher_no} cancelled`);
    }
    return voucher;
  }

  async autoGenerateReceiptFromDelivery(deliveryId: string, createdByUserId?: string, options?: AutoGenerateOptions) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const deliveryResult = await client.query(
        `
        select d.*, s.sender_id, s.receiver_id
        from deliveries d
        join shipments s on s.id = d.shipment_id
        where d.id = $1
        for update
        `,
        [deliveryId],
      );
      if (!deliveryResult.rowCount) {
        throw new HttpError(404, 'Delivery not found for auto-generation.');
      }
      const delivery = deliveryResult.rows[0];

      if (delivery.status !== 'delivered') {
        throw new HttpError(400, 'Delivery must be delivered before receipt auto-generation.');
      }

      const existing = await client.query(
        `select * from receipt_vouchers where delivery_id = $1 and status <> 'cancelled'`,
        [deliveryId],
      );
      if (existing.rowCount) {
        if (options?.throwOnDuplicate) {
          throw new HttpError(409, 'Receipt voucher already exists for this delivery.');
        }
        await client.query('commit');
        return { created: false, voucher: existing.rows[0] };
      }

      const voucherNo = `RV-AUTO-${new Date().getFullYear()}-${String(Date.now()).slice(-7)}`;
      const companyIdForBox =
        delivery.company_id ??
        (await client.query(`select id from companies where is_active = true order by created_at asc limit 1`)).rows[0]?.id;
      const resolvedCashboxId = await this.resolveDefaultCashboxForAutoReceipt(
        client,
        companyIdForBox,
        delivery.agent_id,
        delivery.original_currency,
      );
      const inserted = await client.query(
        `
        insert into receipt_vouchers(
          voucher_no, branch_id, agent_id, shipment_id, delivery_id, sender_receiver_id,
          related_entity_type, related_entity_id, status, notes, original_amount, original_currency,
          exchange_rate_to_usd, base_amount_usd, created_by_user_id, company_id, cashbox_id
        ) values(
          $1,$2,$3,$4,$5,$6,
          'delivery',$5,'confirmed',$7,$8,$9,
          $10,$11,$12,
          coalesce($13::uuid, (select id from companies where is_active = true order by created_at asc limit 1)),
          $14
        )
        returning *
        `,
        [
          voucherNo,
          delivery.branch_id,
          delivery.agent_id,
          delivery.shipment_id,
          delivery.id,
          delivery.receiver_id,
          `Auto-generated from delivery ${delivery.delivery_no}`,
          delivery.original_amount,
          delivery.original_currency,
          delivery.exchange_rate_to_usd,
          delivery.base_amount_usd,
          createdByUserId ?? delivery.operator_user_id ?? null,
          delivery.company_id ?? null,
          resolvedCashboxId,
        ],
      );
      const voucher = inserted.rows[0];
      await this.insertCashboxAndMovementForReceipt(client, voucher);

      await client.query('commit');
      return { created: true, voucher };
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  // ── Accounting foundation: chart of accounts + manual journal entries ──

  private static readonly CHART_OF_ACCOUNT_COLUMNS =
    'id, account_code, account_name, account_type, normal_balance, parent_account_id, is_control_account, control_party_type, is_postable, is_active, notes';

  async listChartOfAccounts(scope?: DataScope) {
    const result = await pool.query(
      `
      select coa.id, coa.account_code, coa.account_name, coa.account_type, coa.normal_balance,
             coa.parent_account_id, coa.is_control_account, coa.control_party_type, coa.is_postable,
             coa.is_active, coa.notes,
             count(child.id)::int as children_count
      from chart_of_accounts coa
      left join chart_of_accounts child on child.parent_account_id = coa.id and child.is_active = true
      where coa.is_active = true
        and ($1::uuid is null or coa.company_id = $1)
      group by coa.id
      order by coa.account_code
      `,
      [scope?.companyId ?? null],
    );
    return result.rows;
  }

  /** عمق الحساب في الشجرة — 1 لحساب رئيسي (بلا أب)، وإلا عمق الأب + 1. يُستخدَم
   *  للتحقق من الحد الأقصى (6 مستويات) قبل إنشاء حساب فرعي جديد. */
  private async getAccountDepth(client: PoolClient, accountId: string, companyId: string): Promise<number> {
    const result = await client.query(
      `
      with recursive up as (
        select id, parent_account_id from chart_of_accounts where id = $1::uuid and company_id = $2::uuid
        union all
        select p.id, p.parent_account_id
        from chart_of_accounts p
        join up on p.id = up.parent_account_id
        where p.company_id = $2::uuid
      )
      select count(*)::int as depth from up
      `,
      [accountId, companyId],
    );
    return Number(result.rows[0]?.depth ?? 0);
  }

  /** true لو كان newParentId أحد فروع accountId (أو نفسه) — يمنع تحويل حساب ليصبح تابعاً لأحد أبنائه. */
  private async wouldCreateCycle(client: PoolClient, accountId: string, newParentId: string, companyId: string): Promise<boolean> {
    if (accountId === newParentId) return true;
    const result = await client.query(
      `
      with recursive descendants as (
        select id from chart_of_accounts where id = $1::uuid and company_id = $2::uuid
        union all
        select c.id from chart_of_accounts c
        join descendants d on c.parent_account_id = d.id
        where c.company_id = $2::uuid
      )
      select 1 from descendants where id = $3::uuid
      `,
      [accountId, companyId, newParentId],
    );
    return Boolean(result.rows[0]);
  }

  private async hasJournalLines(client: PoolClient, accountId: string): Promise<boolean> {
    const result = await client.query(`select 1 from journal_entry_lines where account_id = $1::uuid limit 1`, [accountId]);
    return Boolean(result.rows[0]);
  }

  private async hasActiveChildren(client: PoolClient, accountId: string): Promise<boolean> {
    const result = await client.query(
      `select 1 from chart_of_accounts where parent_account_id = $1::uuid and is_active = true limit 1`,
      [accountId],
    );
    return Boolean(result.rows[0]);
  }

  async createChartOfAccount(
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
    const client = await pool.connect();
    try {
      await client.query('begin');
      const companyResult = scope?.companyId
        ? { rows: [{ id: scope.companyId }] }
        : await client.query(`select id from companies where is_active = true order by created_at asc limit 1`);
      const companyId = companyResult.rows[0]?.id;
      if (!companyId) throw new HttpError(400, 'تعذّر تحديد الشركة.');

      let accountType = input.accountType;
      let normalBalance = input.normalBalance;

      if (input.parentAccountId) {
        const parentResult = await client.query(
          `select id, account_type, normal_balance, is_active, is_control_account, is_postable
           from chart_of_accounts where id = $1::uuid and company_id = $2::uuid for update`,
          [input.parentAccountId, companyId],
        );
        const parent = parentResult.rows[0];
        if (!parent) throw new HttpError(404, 'الحساب الأب غير موجود.');
        if (!parent.is_active) throw new HttpError(400, 'الحساب الأب غير نشط.');
        if (parent.is_control_account) throw new HttpError(409, 'لا يمكن إضافة حساب فرعي تحت حساب تحكّم.');

        // الحساب الفرعي يرث نوع الحساب وطبيعته من الأب دائماً — تُتجاهَل أي قيمة
        // مختلفة يرسلها العميل بدل رفضها، لأن حقلي النوع/الطبيعة في الواجهة
        // معطَّلان (موروثان) أساساً عند اختيار أب، فلا قيمة فعلية "مختلفة" تُرسَل
        // في التدفّق الطبيعي.
        accountType = parent.account_type;
        normalBalance = parent.normal_balance;

        const depth = await this.getAccountDepth(client, parent.id, companyId);
        if (depth >= 6) throw new HttpError(400, 'الحد الأقصى لعمق شجرة الحسابات هو 6 مستويات.');

        if (parent.is_postable) {
          if (await this.hasJournalLines(client, parent.id)) {
            throw new HttpError(409, 'لا يمكن إضافة حساب فرعي تحت حساب عليه قيود.');
          }
          await client.query(`update chart_of_accounts set is_postable = false, updated_at = now() where id = $1::uuid`, [parent.id]);
        }
      }

      const result = await client.query(
        `
        insert into chart_of_accounts (
          company_id, account_code, account_name, account_type, normal_balance, parent_account_id, is_postable, notes
        ) values ($1::uuid, $2, $3, $4, $5, $6::uuid, $7, $8)
        returning ${FinanceRepository.CHART_OF_ACCOUNT_COLUMNS}
        `,
        [
          companyId,
          input.accountCode.trim(),
          input.accountName.trim(),
          accountType,
          normalBalance,
          input.parentAccountId,
          input.isPostable,
          input.notes,
        ],
      );
      await client.query('commit');
      return result.rows[0];
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateChartOfAccount(
    id: string,
    companyId: string,
    input: { accountName: string; parentAccountId: string | null; isPostable?: boolean; notes: string | null },
  ) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const currentResult = await client.query(
        `select id, account_type, parent_account_id, is_control_account, is_postable
         from chart_of_accounts where id = $1::uuid and company_id = $2::uuid and is_active = true for update`,
        [id, companyId],
      );
      const current = currentResult.rows[0];
      if (!current) {
        await client.query('rollback');
        return null;
      }

      // isPostable غير مُرسَل = لا تغيير على التصنيف (تعديل اسم/ملاحظات فقط).
      const nextIsPostable: boolean = input.isPostable ?? current.is_postable;

      if (current.is_control_account && nextIsPostable !== current.is_postable) {
        throw new HttpError(409, 'لا يمكن تغيير تصنيف حساب تحكّم.');
      }

      const parentChanged = (input.parentAccountId ?? null) !== (current.parent_account_id ?? null);
      if (parentChanged && input.parentAccountId) {
        const newParentResult = await client.query(
          `select id, account_type, is_active, is_control_account, is_postable
           from chart_of_accounts where id = $1::uuid and company_id = $2::uuid for update`,
          [input.parentAccountId, companyId],
        );
        const newParent = newParentResult.rows[0];
        if (!newParent) throw new HttpError(404, 'الحساب الأب غير موجود.');
        if (!newParent.is_active) throw new HttpError(400, 'الحساب الأب غير نشط.');
        if (newParent.is_control_account) throw new HttpError(409, 'لا يمكن جعل الحساب تابعاً لحساب تحكّم.');
        if (newParent.account_type !== current.account_type) {
          throw new HttpError(409, 'لا يمكن نقل الحساب تحت أب من نوع محاسبي مختلف.');
        }
        if (await this.wouldCreateCycle(client, id, input.parentAccountId, companyId)) {
          throw new HttpError(409, 'لا يمكن جعل الحساب تابعاً لأحد فروعه.');
        }
        const depth = await this.getAccountDepth(client, newParent.id, companyId);
        if (depth >= 6) throw new HttpError(400, 'الحد الأقصى لعمق شجرة الحسابات هو 6 مستويات.');

        if (newParent.is_postable) {
          if (await this.hasJournalLines(client, newParent.id)) {
            throw new HttpError(409, 'لا يمكن إضافة حساب فرعي تحت حساب عليه قيود.');
          }
          await client.query(`update chart_of_accounts set is_postable = false, updated_at = now() where id = $1::uuid`, [newParent.id]);
        }
      }

      if (nextIsPostable !== current.is_postable) {
        if (!nextIsPostable && (await this.hasJournalLines(client, id))) {
          throw new HttpError(409, 'لا يمكن تحويل حساب عليه قيود إلى حساب تجميعي.');
        }
        if (nextIsPostable && (await this.hasActiveChildren(client, id))) {
          throw new HttpError(409, 'لا يمكن تحويل حساب له فروع نشطة إلى حساب حركي.');
        }
      }

      const result = await client.query(
        `
        update chart_of_accounts
        set account_name = $3, parent_account_id = $4::uuid, is_postable = $5, notes = $6, updated_at = now()
        where id = $1::uuid and company_id = $2::uuid
        returning ${FinanceRepository.CHART_OF_ACCOUNT_COLUMNS}
        `,
        [id, companyId, input.accountName.trim(), input.parentAccountId, nextIsPostable, input.notes],
      );
      await client.query('commit');
      return result.rows[0] ?? null;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  /** إلغاء تفعيل بدل حذف فعلي — يحافظ على أي قيود تاريخية مرحَّلة على الحساب. */
  async deactivateChartOfAccount(id: string): Promise<boolean> {
    const hasChildren = await pool.query(
      `select 1 from chart_of_accounts where parent_account_id = $1 and is_active = true limit 1`,
      [id],
    );
    if (hasChildren.rows[0]) {
      throw new HttpError(400, 'يحتوي هذا الحساب على حسابات فرعية — ألغي تفعيلها أولاً.');
    }
    const result = await pool.query(
      `update chart_of_accounts set is_active = false, updated_at = now() where id = $1 returning id`,
      [id],
    );
    return Boolean(result.rows[0]);
  }

  /** اقتراح رمز الحساب الفرعي التالي تحت حساب أب محدَّد (معادلة القسم 4.4). */
  async suggestNextAccountCode(parentId: string, companyId: string): Promise<string> {
    const parentResult = await pool.query(
      `select account_code from chart_of_accounts where id = $1::uuid and company_id = $2::uuid`,
      [parentId, companyId],
    );
    const parentCode = parentResult.rows[0]?.account_code;
    if (!parentCode || !/^\d+$/.test(parentCode)) {
      throw new HttpError(404, 'الحساب الأب غير موجود.');
    }
    const childrenResult = await pool.query(
      `select account_code from chart_of_accounts where parent_account_id = $1::uuid and company_id = $2::uuid`,
      [parentId, companyId],
    );
    const childCodes = childrenResult.rows
      .map((r: { account_code: string }) => r.account_code)
      .filter((c: string) => /^\d+$/.test(c))
      .map(Number);

    const existingResult = await pool.query(
      `select account_code from chart_of_accounts where company_id = $1::uuid`,
      [companyId],
    );
    const existingCodes = new Set<string>(existingResult.rows.map((r: { account_code: string }) => r.account_code));

    return computeNextAccountCode(Number(parentCode), childCodes, existingCodes);
  }

  async listJournalEntries(scope?: DataScope, filters?: { dateFrom?: string; dateTo?: string }) {
    const result = await pool.query(
      `select je.id, je.entry_no, to_char(je.entry_date, 'YYYY-MM-DD') as entry_date, je.description, je.status, je.source_type,
              je.created_at,
              coalesce(sum(jel.debit_amount), 0) as total_debit,
              coalesce(sum(jel.credit_amount), 0) as total_credit
       from journal_entries je
       left join journal_entry_lines jel on jel.journal_entry_id = je.id
       where ($1::uuid is null or je.company_id = $1)
         and ($2::date is null or je.entry_date >= $2)
         and ($3::date is null or je.entry_date <= $3)
       group by je.id
       order by je.entry_date desc, je.created_at desc`,
      [scope?.companyId ?? null, filters?.dateFrom ?? null, filters?.dateTo ?? null],
    );
    return result.rows;
  }

  async getJournalEntryLines(journalEntryId: string) {
    const result = await pool.query(
      `select jel.id, jel.line_no, jel.account_id, coa.account_code, coa.account_name,
              jel.debit_amount, jel.credit_amount, jel.party_type, jel.party_id, jel.notes
       from journal_entry_lines jel
       join chart_of_accounts coa on coa.id = jel.account_id
       where jel.journal_entry_id = $1
       order by jel.line_no`,
      [journalEntryId],
    );
    return result.rows;
  }

  async createJournalEntry(input: {
    companyId: string;
    branchId?: string | null;
    entryDate?: string;
    description?: string;
    createdByUserId?: string | null;
    lines: Array<{
      accountId: string;
      debitAmount: number;
      creditAmount: number;
      partyType?: string | null;
      partyId?: string | null;
      notes?: string | null;
    }>;
  }) {
    const totalDebit = input.lines.reduce((sum, l) => sum + l.debitAmount, 0);
    const totalCredit = input.lines.reduce((sum, l) => sum + l.creditAmount, 0);
    if (input.lines.length < 2) {
      throw new HttpError(400, 'القيد يحتاج سطرين على الأقل.');
    }
    if (input.entryDate) {
      const day = Date.parse(`${input.entryDate}T00:00:00Z`);
      if (!Number.isFinite(day)) throw new HttpError(400, 'تاريخ القيد غير صحيح.');
      if (day > Date.now() + 36 * 3600 * 1000) throw new HttpError(400, 'لا يمكن إدخال قيد بتاريخ مستقبلي.');
    }
    if (Math.round(totalDebit * 100) !== Math.round(totalCredit * 100)) {
      throw new HttpError(400, `القيد غير متوازن: مدين ${totalDebit} ≠ دائن ${totalCredit}`);
    }

    const client = await pool.connect();
    try {
      await client.query('begin');
      const countResult = await client.query(
        'select count(*)::int as n from journal_entries where company_id = $1',
        [input.companyId],
      );
      const entryNo = `JE-${String(countResult.rows[0].n + 1).padStart(6, '0')}`;

      const entryResult = await client.query(
        `insert into journal_entries (company_id, branch_id, entry_no, entry_date, description, source_type, created_by_user_id)
         values ($1, $2, $3, coalesce($6::date, current_date), $4, 'manual', $5)
         returning *`,
        [input.companyId, input.branchId ?? null, entryNo, input.description ?? null, input.createdByUserId ?? null, input.entryDate ?? null],
      );
      const entry = entryResult.rows[0];

      let lineNo = 1;
      for (const line of input.lines) {
        await client.query(
          `insert into journal_entry_lines (
             journal_entry_id, line_no, account_id, debit_amount, credit_amount,
             base_amount_usd, party_type, party_id, notes
           ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            entry.id, lineNo, line.accountId, line.debitAmount, line.creditAmount,
            line.debitAmount || line.creditAmount, line.partyType ?? null, line.partyId ?? null, line.notes ?? null,
          ],
        );
        lineNo += 1;
      }

      // The deferred balance-check trigger fires here, at COMMIT — the
      // database is the final authority, not the totals check above.
      await client.query('commit');
      return entry;
    } catch (error) {
      await client.query('rollback');
      throw this.translateChartOfAccountsTriggerError(error);
    } finally {
      client.release();
    }
  }

  /** يحوّل استثناء trg_journal_entry_lines_postable (PL/pgSQL RAISE، code P0001)
   *  إلى HttpError 409 برسالة عربية بدل تسريب خطأ Postgres الخام كـ 500. */
  private translateChartOfAccountsTriggerError(error: unknown): unknown {
    const pgError = error as { code?: string; message?: string } | undefined;
    if (pgError?.code === 'P0001' && pgError.message?.includes('is a group account')) {
      return new HttpError(409, 'لا يمكن ترحيل قيد على حساب تجميعي — اختاري حساباً حركياً.');
    }
    return error;
  }

  async reverseJournalEntry(entryId: string, companyId: string, createdByUserId?: string | null) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const originalResult = await client.query(
        `select * from journal_entries where id = $1 and company_id = $2 for update`,
        [entryId, companyId],
      );
      const original = originalResult.rows[0];
      if (!original) throw new HttpError(404, 'القيد غير موجود.');
      if (original.status !== 'posted') {
        throw new HttpError(400, 'يمكن عكس القيود المرحَّلة فقط.');
      }

      const linesResult = await client.query(
        `select account_id, debit_amount, credit_amount, original_currency,
                exchange_rate_to_usd, base_amount_usd, party_type, party_id, notes
         from journal_entry_lines where journal_entry_id = $1 order by line_no`,
        [entryId],
      );

      const countResult = await client.query(
        'select count(*)::int as n from journal_entries where company_id = $1',
        [companyId],
      );
      const entryNo = `JE-${String(countResult.rows[0].n + 1).padStart(6, '0')}`;

      const reversalResult = await client.query(
        `insert into journal_entries (company_id, branch_id, entry_no, description, source_type, reversal_of_entry_id, created_by_user_id)
         values ($1, $2, $3, $4, 'manual', $5, $6)
         returning *`,
        [companyId, original.branch_id, entryNo, `عكس القيد ${original.entry_no}`, original.id, createdByUserId ?? null],
      );
      const reversal = reversalResult.rows[0];

      let lineNo = 1;
      for (const line of linesResult.rows) {
        await client.query(
          `insert into journal_entry_lines (
             journal_entry_id, line_no, account_id, debit_amount, credit_amount,
             original_currency, exchange_rate_to_usd, base_amount_usd, party_type, party_id, notes
           ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            reversal.id, lineNo, line.account_id,
            line.credit_amount, line.debit_amount, // swapped — mirror entry
            line.original_currency, line.exchange_rate_to_usd, line.base_amount_usd,
            line.party_type, line.party_id, line.notes,
          ],
        );
        lineNo += 1;
      }

      await client.query(`update journal_entries set status = 'reversed' where id = $1`, [entryId]);

      await client.query('commit');
      return reversal;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  // ── Custody (عهدة) — unified shift/advance holder, employee or driver ──

  private async getAccountIdByCode(client: PoolClient, companyId: string, code: string): Promise<string> {
    const result = await client.query(
      'select id from chart_of_accounts where company_id = $1 and account_code = $2',
      [companyId, code],
    );
    if (!result.rows[0]) throw new HttpError(500, `حساب ${code} غير موجود في دليل الحسابات.`);
    return result.rows[0].id;
  }

  async listCustodyShifts(scope: DataScope | undefined, filters?: { status?: string }) {
    const result = await pool.query(
      `select cs.*,
              coalesce(u.username, d.full_name) as holder_name,
              b.name as branch_name,
              coalesce(
                (select json_agg(json_build_object('currencyCode', csb.currency_code, 'openingAmount', csb.opening_amount, 'currentAmount', csb.current_amount))
                 from custody_shift_balances csb where csb.custody_shift_id = cs.id),
                '[]'::json
              ) as balances
       from custody_shifts cs
       left join users u on u.id = cs.holder_user_id
       left join drivers d on d.id = cs.holder_driver_id
       left join branches b on b.id = cs.branch_id
       where ($1::uuid is null or cs.company_id = $1)
         and ($2::text is null or cs.status = $2)
       order by cs.opened_at desc`,
      [scope?.companyId ?? null, filters?.status ?? null],
    );
    return result.rows;
  }

  async openCustodyShift(input: {
    companyId: string;
    branchId?: string | null;
    holderType: 'data_entry_employee' | 'driver';
    holderUserId?: string | null;
    holderDriverId?: string | null;
    holderLabel?: string | null;
    openedByUserId?: string | null;
    openingBalances: Array<{ currencyCode: string; amount: number }>;
  }) {
    const client = await pool.connect();
    try {
      await client.query('begin');

      const usdOpening = input.openingBalances.find((b) => b.currencyCode === 'USD')?.amount ?? 0;
      const nonUsdOpening = input.openingBalances.filter((b) => b.currencyCode !== 'USD' && b.amount > 0);
      const notes = nonUsdOpening.length
        ? `مبالغ افتتاحية بعملات أخرى (سجل نصي فقط، لا قيد محاسبي): ${nonUsdOpening.map((b) => `${b.amount} ${b.currencyCode}`).join('، ')}`
        : null;

      let openingJournalEntryId: string | null = null;
      if (usdOpening > 0) {
        const custodyAccountId = await this.getAccountIdByCode(client, input.companyId, '1300');
        const cashAccountId = await this.getAccountIdByCode(client, input.companyId, '1100');
        const countResult = await client.query('select count(*)::int as n from journal_entries where company_id = $1', [input.companyId]);
        const entryNo = `JE-${String(countResult.rows[0].n + 1).padStart(6, '0')}`;
        const entryResult = await client.query(
          `insert into journal_entries (company_id, branch_id, entry_no, description, source_type, created_by_user_id)
           values ($1,$2,$3,$4,'custody_shift',$5) returning id`,
          [input.companyId, input.branchId ?? null, entryNo, `فتح عهدة — ${input.holderLabel ?? ''}`, input.openedByUserId ?? null],
        );
        openingJournalEntryId = entryResult.rows[0].id;
        await client.query(
          `insert into journal_entry_lines (journal_entry_id, line_no, account_id, debit_amount, credit_amount, base_amount_usd)
           values ($1,1,$2,$3,0,$3)`,
          [openingJournalEntryId, custodyAccountId, usdOpening],
        );
        await client.query(
          `insert into journal_entry_lines (journal_entry_id, line_no, account_id, debit_amount, credit_amount, base_amount_usd)
           values ($1,2,$2,0,$3,$3)`,
          [openingJournalEntryId, cashAccountId, usdOpening],
        );
      }

      const shiftResult = await client.query(
        `insert into custody_shifts (
           company_id, branch_id, holder_type, holder_user_id, holder_driver_id, holder_label,
           opened_by_user_id, opening_journal_entry_id, notes
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         returning *`,
        [
          input.companyId, input.branchId ?? null, input.holderType,
          input.holderType === 'data_entry_employee' ? input.holderUserId : null,
          input.holderType === 'driver' ? input.holderDriverId : null,
          input.holderLabel ?? null, input.openedByUserId ?? null, openingJournalEntryId, notes,
        ],
      );
      const shift = shiftResult.rows[0];

      for (const balance of input.openingBalances) {
        await client.query(
          `insert into custody_shift_balances (custody_shift_id, currency_code, opening_amount, current_amount)
           values ($1,$2,$3,$3)`,
          [shift.id, balance.currencyCode, balance.amount],
        );
      }

      await client.query('commit');
      return shift;
    } catch (error: any) {
      await client.query('rollback');
      if (error?.code === '23505') {
        throw new HttpError(409, 'هذا الحامل لديه عهدة مفتوحة أو بانتظار تأكيد المحاسب بالفعل — لا يمكن فتح عهدة جديدة.');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async closeCustodyShift(id: string, companyId: string) {
    const result = await pool.query(
      `update custody_shifts set status = 'pending_confirmation', closed_at = now(), updated_at = now()
       where id = $1 and company_id = $2 and status = 'open'
       returning *`,
      [id, companyId],
    );
    if (!result.rows[0]) throw new HttpError(400, 'لا يمكن إغلاق هذه العهدة (ربما أُغلقت بالفعل).');
    return result.rows[0];
  }

  async confirmCustodyShift(id: string, companyId: string, confirmedByUserId?: string | null) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const shiftResult = await client.query(
        `select * from custody_shifts where id = $1 and company_id = $2 and status = 'pending_confirmation' for update`,
        [id, companyId],
      );
      const shift = shiftResult.rows[0];
      if (!shift) throw new HttpError(400, 'العهدة غير موجودة أو ليست بانتظار تأكيد.');

      const balanceResult = await client.query(
        `select currency_code, current_amount from custody_shift_balances where custody_shift_id = $1 and currency_code = 'USD'`,
        [id],
      );
      const usdAmount = Number(balanceResult.rows[0]?.current_amount ?? 0);

      let closingJournalEntryId: string | null = null;
      if (usdAmount > 0) {
        const custodyAccountId = await this.getAccountIdByCode(client, companyId, '1300');
        const cashAccountId = await this.getAccountIdByCode(client, companyId, '1100');
        const countResult = await client.query('select count(*)::int as n from journal_entries where company_id = $1', [companyId]);
        const entryNo = `JE-${String(countResult.rows[0].n + 1).padStart(6, '0')}`;
        const entryResult = await client.query(
          `insert into journal_entries (company_id, branch_id, entry_no, description, source_type, created_by_user_id)
           values ($1,$2,$3,'تصفية عهدة','custody_shift',$4) returning id`,
          [companyId, shift.branch_id, entryNo, confirmedByUserId ?? null],
        );
        closingJournalEntryId = entryResult.rows[0].id;
        await client.query(
          `insert into journal_entry_lines (journal_entry_id, line_no, account_id, debit_amount, credit_amount, base_amount_usd)
           values ($1,1,$2,$3,0,$3)`,
          [closingJournalEntryId, cashAccountId, usdAmount],
        );
        await client.query(
          `insert into journal_entry_lines (journal_entry_id, line_no, account_id, debit_amount, credit_amount, base_amount_usd)
           values ($1,2,$2,0,$3,$3)`,
          [closingJournalEntryId, custodyAccountId, usdAmount],
        );
      }

      const updateResult = await client.query(
        `update custody_shifts
         set status = 'confirmed', confirmed_by_user_id = $2, confirmed_at = now(),
             closing_journal_entry_id = $3, updated_at = now()
         where id = $1
         returning *`,
        [id, confirmedByUserId ?? null, closingJournalEntryId],
      );

      await client.query('commit');
      return updateResult.rows[0];
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async rejectCustodyShift(id: string, companyId: string, confirmedByUserId: string | null, reason: string) {
    const result = await pool.query(
      `update custody_shifts
       set status = 'rejected', confirmed_by_user_id = $2, confirmed_at = now(), rejection_reason = $3, updated_at = now()
       where id = $1 and company_id = $4 and status = 'pending_confirmation'
       returning *`,
      [id, confirmedByUserId, reason, companyId],
    );
    if (!result.rows[0]) throw new HttpError(400, 'العهدة غير موجودة أو ليست بانتظار تأكيد.');
    return result.rows[0];
  }
}
