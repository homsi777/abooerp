import { Router } from 'express';
import { asyncHandler } from '../utils/http.js';
import { requireAnyPermissions } from '../middleware/authorization.js';
import { HttpError } from '../utils/errors.js';
import { pool } from '../db/pool.js';

/**
 * Account-based reports over the chart of accounts + journal (read-only):
 *  - GET /balances            : every account with opening / debit / credit / closing,
 *                               group accounts roll up all their descendants.
 *  - GET /ledger/:accountId   : ledger of one account (a group includes its descendants)
 *                               with opening balance and running balance.
 * Drafts are excluded; a reversed entry and its reversal both appear and cancel out.
 */

const READ = ['finance.read', 'finance.view'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function companyIdOf(req: unknown): string {
  const id = (req as { requestUserContext?: { companyId?: string } }).requestUserContext?.companyId;
  if (!id) throw new HttpError(400, 'Company context is required.');
  return id;
}

function dateParam(req: { query: Record<string, unknown> }, name: string): string | null {
  const v = req.query[name];
  if (typeof v !== 'string' || !v) return null;
  if (!ISO_DATE.test(v)) throw new HttpError(400, `صيغة التاريخ غير صحيحة (${name}) — المطلوب YYYY-MM-DD.`);
  return v;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Signed balance on the account's own normal side (positive = on its normal side). */
const signed = (normal: string, netDebit: number) => r2(normal === 'debit' ? netDebit : -netDebit);

export function createAccountReportRouter() {
  const router = Router();

  router.get(
    '/balances',
    requireAnyPermissions(READ),
    asyncHandler(async (req, res) => {
      const companyId = companyIdOf(req);
      const dateFrom = dateParam(req, 'dateFrom');
      const dateTo = dateParam(req, 'dateTo');
      const includeZero = req.query.includeZero === 'true';

      const accounts = await pool.query(
        `select id, account_code, account_name, account_type, normal_balance, parent_account_id,
                is_postable, is_control_account
         from chart_of_accounts where company_id = $1 and is_active order by account_code`,
        [companyId],
      );
      const agg = await pool.query(
        `select jel.account_id,
                coalesce(sum(case when $2::date is not null and je.entry_date < $2::date
                                  then jel.debit_amount - jel.credit_amount else 0 end), 0)::float8 as opening_net,
                coalesce(sum(case when ($2::date is null or je.entry_date >= $2::date)
                                   and ($3::date is null or je.entry_date <= $3::date)
                                  then jel.debit_amount else 0 end), 0)::float8 as debit,
                coalesce(sum(case when ($2::date is null or je.entry_date >= $2::date)
                                   and ($3::date is null or je.entry_date <= $3::date)
                                  then jel.credit_amount else 0 end), 0)::float8 as credit
         from journal_entry_lines jel
         join journal_entries je on je.id = jel.journal_entry_id
         where je.company_id = $1 and je.status <> 'draft'
         group by jel.account_id`,
        [companyId, dateFrom, dateTo],
      );

      type Acc = { opening: number; debit: number; credit: number };
      const own = new Map<string, Acc>();
      for (const a of agg.rows) own.set(a.account_id, { opening: a.opening_net, debit: a.debit, credit: a.credit });

      const byId = new Map<string, any>(accounts.rows.map((a: any) => [a.id, a]));
      const total = new Map<string, Acc>();
      for (const a of accounts.rows) total.set(a.id, { opening: 0, debit: 0, credit: 0 });

      // Add each account's own movement to itself and every ancestor.
      for (const [accountId, m] of own) {
        let cur: string | null | undefined = accountId;
        const seen = new Set<string>();
        while (cur && byId.has(cur) && !seen.has(cur)) {
          seen.add(cur);
          const t = total.get(cur)!;
          t.opening += m.opening;
          t.debit += m.debit;
          t.credit += m.credit;
          cur = byId.get(cur).parent_account_id;
        }
      }

      const rows = accounts.rows
        .map((a: any) => {
          const t = total.get(a.id)!;
          const closingNet = t.opening + t.debit - t.credit;
          return {
            id: a.id,
            account_code: a.account_code,
            account_name: a.account_name,
            account_type: a.account_type,
            normal_balance: a.normal_balance,
            parent_account_id: a.parent_account_id,
            is_postable: a.is_postable,
            opening: signed(a.normal_balance, t.opening),
            debit: r2(t.debit),
            credit: r2(t.credit),
            closing: signed(a.normal_balance, closingNet),
            _active: t.opening !== 0 || t.debit !== 0 || t.credit !== 0,
          };
        })
        .filter((r: any) => includeZero || r._active)
        .map(({ _active, ...r }: any) => r);

      // Totals over posting (leaf) accounts only, so groups are not double-counted.
      const leaves = rows.filter((r: any) => r.is_postable);
      const totals = {
        debit: r2(leaves.reduce((s: number, r: any) => s + r.debit, 0)),
        credit: r2(leaves.reduce((s: number, r: any) => s + r.credit, 0)),
      };
      res.json({ success: true, data: { dateFrom, dateTo, rows, totals } });
    }),
  );

  router.get(
    '/ledger/:accountId',
    requireAnyPermissions(READ),
    asyncHandler(async (req, res) => {
      const companyId = companyIdOf(req);
      const accountId = String(req.params.accountId);
      const dateFrom = dateParam(req, 'dateFrom');
      const dateTo = dateParam(req, 'dateTo');

      const acc = await pool.query(
        `select id, account_code, account_name, account_type, normal_balance, is_postable
         from chart_of_accounts where id = $1 and company_id = $2`,
        [accountId, companyId],
      );
      const account = acc.rows[0];
      if (!account) throw new HttpError(404, 'الحساب غير موجود.');

      const treeCte = `
        with recursive tree as (
          select id from chart_of_accounts where id = $1 and company_id = $2
          union all
          select c.id from chart_of_accounts c join tree t on c.parent_account_id = t.id where c.company_id = $2
        )`;

      const opening = dateFrom
        ? await pool.query(
            `${treeCte}
             select coalesce(sum(jel.debit_amount - jel.credit_amount), 0)::float8 as net
             from journal_entry_lines jel join journal_entries je on je.id = jel.journal_entry_id
             where jel.account_id in (select id from tree) and je.company_id = $2
               and je.status <> 'draft' and je.entry_date < $3::date`,
            [accountId, companyId, dateFrom],
          )
        : null;

      const lines = await pool.query(
        `${treeCte}
         select je.id as entry_id, je.entry_no, to_char(je.entry_date, 'YYYY-MM-DD') as entry_date, je.description, je.status, je.source_type,
                coa.account_code, coa.account_name,
                jel.debit_amount::float8 as debit, jel.credit_amount::float8 as credit,
                jel.party_type, jel.notes
         from journal_entry_lines jel
         join journal_entries je on je.id = jel.journal_entry_id
         join chart_of_accounts coa on coa.id = jel.account_id
         where jel.account_id in (select id from tree) and je.company_id = $2
           and je.status <> 'draft'
           and ($3::date is null or je.entry_date >= $3::date)
           and ($4::date is null or je.entry_date <= $4::date)
         order by je.entry_date, je.created_at, je.entry_no, jel.line_no
         limit 5001`,
        [accountId, companyId, dateFrom, dateTo],
      );
      const truncated = lines.rows.length > 5000;
      const rowsRaw = truncated ? lines.rows.slice(0, 5000) : lines.rows;

      const openingNet = opening ? Number(opening.rows[0].net) : 0;
      let runningNet = openingNet;
      let sumDebit = 0;
      let sumCredit = 0;
      const rows = rowsRaw.map((l: any) => {
        runningNet += l.debit - l.credit;
        sumDebit += l.debit;
        sumCredit += l.credit;
        return { ...l, balance: signed(account.normal_balance, runningNet) };
      });

      res.json({
        success: true,
        data: {
          account,
          dateFrom,
          dateTo,
          includesDescendants: !account.is_postable,
          truncated,
          opening: signed(account.normal_balance, openingNet),
          totalDebit: r2(sumDebit),
          totalCredit: r2(sumCredit),
          closing: signed(account.normal_balance, runningNet),
          rows,
        },
      });
    }),
  );

  return router;
}
