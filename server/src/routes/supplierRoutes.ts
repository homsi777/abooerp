import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../utils/http.js';
import { requirePermissions } from '../middleware/authorization.js';
import { requireIdempotencyKey } from '../middleware/idempotency.js';
import { HttpError } from '../utils/errors.js';
import { pool } from '../db/pool.js';
import { AuditService } from '../services/auditService.js';
import type { FinanceRepository } from '../repositories/financeRepository.js';

const READ = ['finance.read'];
const WRITE = ['finance.write'];

const SUPPLIER_CONTROL_CODE = '2100'; // ذمم الموردين
const DEFAULT_CASH_CODE = '1100'; // الصندوق الرئيسي

function ctx(req: unknown) {
  const c = (req as { requestUserContext?: { companyId?: string; userId?: string; branchId?: string } }).requestUserContext;
  if (!c?.companyId) throw new HttpError(400, 'Company context is required.');
  return { companyId: c.companyId, userId: c.userId ?? null };
}

const supplierBody = z.object({
  name: z.string().trim().min(1, 'اسم المورد مطلوب.').max(200),
  phone: z.string().trim().max(60).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});

const amountSchema = z.coerce.number().positive('المبلغ يجب أن يكون أكبر من صفر.').max(1_000_000_000);

const invoiceBody = z.object({
  amount: amountSchema,
  description: z.string().trim().max(500).optional(),
  // Required: the default 5100 is a group account in real charts, which cannot be posted to.
  expenseAccountId: z.string().uuid('اختاري حساب المصروف.'),
});
const paymentBody = z.object({
  amount: amountSchema,
  description: z.string().trim().max(500).optional(),
  cashAccountId: z.string().uuid().optional(),
});

async function requireSupplier(companyId: string, id: string) {
  const r = await pool.query('select * from suppliers where id = $1 and company_id = $2', [id, companyId]);
  if (!r.rows[0]) throw new HttpError(404, 'المورد غير موجود.');
  return r.rows[0] as { id: string; name: string; is_active: boolean };
}

async function accountIdByCode(companyId: string, code: string): Promise<string> {
  const r = await pool.query(
    'select id from chart_of_accounts where company_id = $1 and account_code = $2 and is_active',
    [companyId, code],
  );
  if (!r.rows[0]) throw new HttpError(409, `الحساب ${code} غير موجود في دليل الحسابات.`);
  return r.rows[0].id as string;
}

export function createSupplierRouter(financeRepository: FinanceRepository) {
  const router = Router();
  const audit = new AuditService();

  // Balance = credits − debits on the supplier party lines (what we owe them).
  router.get(
    '/',
    requirePermissions(READ),
    asyncHandler(async (req, res) => {
      const { companyId } = ctx(req);
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const includeInactive = req.query.includeInactive === 'true';
      const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      const r = await pool.query(
        `select s.id, s.name, s.phone, s.address, s.notes, s.is_active, s.created_at,
                coalesce(b.balance, 0)::float8 as balance_usd
         from suppliers s
         left join (
           select jel.party_id,
                  sum(jel.credit_amount - jel.debit_amount) as balance
           from journal_entry_lines jel
           join journal_entries je on je.id = jel.journal_entry_id
           where jel.party_type = 'supplier' and je.company_id = $1 and je.status <> 'draft'
           group by jel.party_id
         ) b on b.party_id = s.id
         where s.company_id = $1
           and ($2::boolean or s.is_active)
           and ($3 = '' or s.name ilike $4 or s.phone ilike $4)
         order by s.is_active desc, s.name`,
        [companyId, includeInactive, search, like],
      );
      res.json({ success: true, data: r.rows });
    }),
  );

  router.post(
    '/',
    requirePermissions(WRITE),
    asyncHandler(async (req, res) => {
      const { companyId, userId } = ctx(req);
      const body = supplierBody.parse(req.body);
      try {
        const r = await pool.query(
          `insert into suppliers (company_id, name, phone, address, notes, created_by_user_id)
           values ($1, $2, $3, $4, $5, $6) returning *`,
          [companyId, body.name, body.phone ?? null, body.address ?? null, body.notes ?? null, userId],
        );
        audit.logAsync({ req, action: 'SUPPLIER_CREATED', entityType: 'supplier', entityId: r.rows[0].id, metadata: { name: body.name } });
        res.status(201).json({ success: true, data: r.rows[0] });
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new HttpError(409, 'يوجد مورد بهذا الاسم مسبقاً.');
        throw e;
      }
    }),
  );

  router.put(
    '/:id',
    requirePermissions(WRITE),
    asyncHandler(async (req, res) => {
      const { companyId } = ctx(req);
      const body = supplierBody.extend({ isActive: z.boolean().optional() }).parse(req.body);
      await requireSupplier(companyId, String(req.params.id));
      try {
        const r = await pool.query(
          `update suppliers
              set name = $3, phone = $4, address = $5, notes = $6,
                  is_active = coalesce($7, is_active), updated_at = now()
            where id = $1 and company_id = $2 returning *`,
          [String(req.params.id), companyId, body.name, body.phone ?? null, body.address ?? null, body.notes ?? null, body.isActive ?? null],
        );
        audit.logAsync({ req, action: 'SUPPLIER_UPDATED', entityType: 'supplier', entityId: String(req.params.id), metadata: { name: body.name, isActive: body.isActive } });
        res.json({ success: true, data: r.rows[0] });
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new HttpError(409, 'يوجد مورد بهذا الاسم مسبقاً.');
        throw e;
      }
    }),
  );

  // Statement: opening balance before dateFrom + movements with running balance.
  router.get(
    '/:id/statement',
    requirePermissions(READ),
    asyncHandler(async (req, res) => {
      const { companyId } = ctx(req);
      const supplier = await requireSupplier(companyId, String(req.params.id));
      const dateFrom = typeof req.query.dateFrom === 'string' && req.query.dateFrom ? req.query.dateFrom : null;
      const dateTo = typeof req.query.dateTo === 'string' && req.query.dateTo ? req.query.dateTo : null;

      const opening = dateFrom
        ? await pool.query(
            `select coalesce(sum(jel.credit_amount - jel.debit_amount), 0)::float8 as v
             from journal_entry_lines jel join journal_entries je on je.id = jel.journal_entry_id
             where jel.party_type = 'supplier' and jel.party_id = $1 and je.company_id = $2
               and je.status <> 'draft' and je.entry_date < $3::date`,
            [supplier.id, companyId, dateFrom],
          )
        : null;

      const lines = await pool.query(
        `select je.id as entry_id, je.entry_no, to_char(je.entry_date, 'YYYY-MM-DD') as entry_date, je.description, je.status,
                jel.debit_amount::float8 as debit, jel.credit_amount::float8 as credit, jel.notes,
                coa.account_code, coa.account_name
         from journal_entry_lines jel
         join journal_entries je on je.id = jel.journal_entry_id
         join chart_of_accounts coa on coa.id = jel.account_id
         where jel.party_type = 'supplier' and jel.party_id = $1 and je.company_id = $2
           and je.status <> 'draft'
           and ($3::date is null or je.entry_date >= $3::date)
           and ($4::date is null or je.entry_date <= $4::date)
         order by je.entry_date, je.created_at, jel.line_no`,
        [supplier.id, companyId, dateFrom, dateTo],
      );

      const openingBalance = opening ? Number(opening.rows[0].v) : 0;
      let running = openingBalance;
      const rows = lines.rows.map((l: { debit: number; credit: number }) => {
        running = Math.round((running + l.credit - l.debit) * 100) / 100;
        return { ...l, balance: running };
      });
      res.json({
        success: true,
        data: { supplier, openingBalance, closingBalance: running, rows },
      });
    }),
  );

  // Purchase / invoice from supplier: Dr expense (default 5100) / Cr 2100 [supplier].
  router.post(
    '/:id/invoice',
    requirePermissions(WRITE),
    requireIdempotencyKey('finance.supplier.invoice'),
    asyncHandler(async (req, res) => {
      const { companyId, userId } = ctx(req);
      const supplier = await requireSupplier(companyId, String(req.params.id));
      if (!supplier.is_active) throw new HttpError(409, 'المورد غير مفعّل.');
      const body = invoiceBody.parse(req.body);
      const controlId = await accountIdByCode(companyId, SUPPLIER_CONTROL_CODE);
      const expenseId = body.expenseAccountId;
      const note = body.description || `فاتورة مورد — ${supplier.name}`;
      const entry = await financeRepository.createJournalEntry({
        companyId,
        description: note,
        createdByUserId: userId,
        lines: [
          { accountId: expenseId, debitAmount: body.amount, creditAmount: 0, notes: note },
          { accountId: controlId, debitAmount: 0, creditAmount: body.amount, partyType: 'supplier', partyId: supplier.id, notes: note },
        ],
      });
      audit.logAsync({ req, action: 'SUPPLIER_INVOICE_POSTED', entityType: 'supplier', entityId: supplier.id, metadata: { entryNo: entry.entry_no, amount: body.amount } });
      res.status(201).json({ success: true, data: entry });
    }),
  );

  // Payment to supplier: Dr 2100 [supplier] / Cr cash (default 1100).
  router.post(
    '/:id/payment',
    requirePermissions(WRITE),
    requireIdempotencyKey('finance.supplier.payment'),
    asyncHandler(async (req, res) => {
      const { companyId, userId } = ctx(req);
      const supplier = await requireSupplier(companyId, String(req.params.id));
      if (!supplier.is_active) throw new HttpError(409, 'المورد غير مفعّل.');
      const body = paymentBody.parse(req.body);
      const controlId = await accountIdByCode(companyId, SUPPLIER_CONTROL_CODE);
      const cashId = body.cashAccountId ?? (await accountIdByCode(companyId, DEFAULT_CASH_CODE));
      const note = body.description || `دفعة لمورد — ${supplier.name}`;
      const entry = await financeRepository.createJournalEntry({
        companyId,
        description: note,
        createdByUserId: userId,
        lines: [
          { accountId: controlId, debitAmount: body.amount, creditAmount: 0, partyType: 'supplier', partyId: supplier.id, notes: note },
          { accountId: cashId, debitAmount: 0, creditAmount: body.amount, notes: note },
        ],
      });
      audit.logAsync({ req, action: 'SUPPLIER_PAYMENT_POSTED', entityType: 'supplier', entityId: supplier.id, metadata: { entryNo: entry.entry_no, amount: body.amount } });
      res.status(201).json({ success: true, data: entry });
    }),
  );

  return router;
}
