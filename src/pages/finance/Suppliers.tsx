import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useToast } from '../../components/Toast';
import { useAuth } from '../../context/AuthProvider';
import { httpClient } from '../../lib/api/httpClient';
import { downloadCsv } from '../../lib/export/csvDownload';
import { formatWesternNumber } from '../../lib/format/westernDigits';

// ─── Types ────────────────────────────────────────────────────────────────────

interface Supplier {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  notes: string | null;
  is_active: boolean;
  balance_usd: number; // positive = we owe the supplier
}

interface AccountRow {
  id: string;
  account_code: string;
  account_name: string;
  account_type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  is_postable: boolean;
  is_active: boolean;
}

interface StatementRow {
  entry_no: string;
  entry_date: string;
  description: string | null;
  status: string;
  debit: number;
  credit: number;
  balance: number;
  account_name: string;
}

interface Statement {
  supplier: { id: string; name: string };
  openingBalance: number;
  closingBalance: number;
  rows: StatementRow[];
}

type Dialog =
  | { kind: 'edit'; supplier: Supplier | null }
  | { kind: 'invoice'; supplier: Supplier }
  | { kind: 'payment'; supplier: Supplier }
  | { kind: 'statement'; supplier: Supplier }
  | null;

// ─── Helpers ──────────────────────────────────────────────────────────────────

const money = (n: number) => formatWesternNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dayOnly = (v: string) => String(v ?? '').slice(0, 10);
const errMsg = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

const overlay: React.CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000,
  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
};
const card: React.CSSProperties = {
  background: '#fff', borderRadius: 12, padding: 20, width: '100%', maxWidth: 520,
  maxHeight: '90vh', overflow: 'auto', direction: 'rtl',
};
const input: React.CSSProperties = {
  width: '100%', padding: '9px 10px', border: '1px solid #d1d5db', borderRadius: 8, fontSize: 14,
};
const label: React.CSSProperties = { display: 'block', fontSize: 13, fontWeight: 700, margin: '10px 0 4px' };

function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div style={overlay} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ ...card, maxWidth: wide ? 900 : 520 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <h3 style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>{title}</h3>
          <button type="button" className="toolbar-btn" onClick={onClose}>إغلاق</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function Suppliers() {
  const { showToast } = useToast();
  const { hasPermission } = useAuth();
  const canWrite = hasPermission('finance.write');

  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (search.trim()) q.set('search', search.trim());
      if (showInactive) q.set('includeInactive', 'true');
      const rows = await httpClient.get<Supplier[]>(`/finance/suppliers?${q.toString()}`);
      setSuppliers(rows);
    } catch (e) {
      showToast(errMsg(e, 'تعذر تحميل الموردين'), 'error');
    } finally {
      setLoading(false);
    }
  }, [search, showInactive, showToast]);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), 250);
    return () => window.clearTimeout(t);
  }, [load]);

  useEffect(() => {
    httpClient.get<AccountRow[]>('/chart-of-accounts').then(setAccounts).catch(() => undefined);
  }, []);

  const expenseAccounts = useMemo(
    () => accounts.filter((a) => a.is_active && a.is_postable && a.account_type === 'expense'),
    [accounts],
  );
  const cashAccounts = useMemo(
    () => accounts.filter((a) => a.is_active && a.is_postable && a.account_type === 'asset'),
    [accounts],
  );

  const totalOwed = suppliers.filter((s) => s.is_active).reduce((sum, s) => sum + s.balance_usd, 0);

  const done = (msg: string) => {
    setDialog(null);
    showToast(msg, 'success');
    void load();
  };

  return (
    <div style={{ padding: 20, direction: 'rtl' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 800, margin: 0 }}>الموردون</h1>
          <p style={{ margin: '4px 0 0', color: '#4b5563', fontSize: 13 }}>
            المستحق للموردين (دولار): <strong>{money(totalOwed)}</strong>
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Link to="/finance" className="toolbar-btn" style={{ textDecoration: 'none' }}>→ الذمم والمالية</Link>
          {canWrite && (
            <button type="button" className="toolbar-btn primary" onClick={() => setDialog({ kind: 'edit', supplier: null })}>
              + مورد جديد
            </button>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', gap: 10, margin: '14px 0', flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          style={{ ...input, maxWidth: 320 }}
          placeholder="بحث بالاسم أو الهاتف"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <label style={{ fontSize: 13 }}>
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} /> إظهار غير المفعّلين
        </label>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
          <thead>
            <tr style={{ background: '#f3f4f6', textAlign: 'right' }}>
              <th style={{ padding: 8 }}>المورد</th>
              <th style={{ padding: 8 }}>الهاتف</th>
              <th style={{ padding: 8 }}>الرصيد (له)</th>
              <th style={{ padding: 8 }}>الحالة</th>
              <th style={{ padding: 8 }}>إجراءات</th>
            </tr>
          </thead>
          <tbody>
            {loading && <tr><td colSpan={5} style={{ padding: 16, textAlign: 'center' }}>جاري التحميل…</td></tr>}
            {!loading && suppliers.length === 0 && (
              <tr><td colSpan={5} style={{ padding: 16, textAlign: 'center', color: '#6b7280' }}>لا يوجد موردون.</td></tr>
            )}
            {suppliers.map((s) => (
              <tr key={s.id} style={{ borderTop: '1px solid #e5e7eb', opacity: s.is_active ? 1 : 0.55 }}>
                <td style={{ padding: 8, fontWeight: 700 }}>{s.name}</td>
                <td style={{ padding: 8 }}>{s.phone ?? '—'}</td>
                <td style={{ padding: 8, color: s.balance_usd > 0 ? '#b91c1c' : s.balance_usd < 0 ? '#15803d' : undefined }}>
                  {money(s.balance_usd)}
                </td>
                <td style={{ padding: 8 }}>{s.is_active ? 'مفعّل' : 'غير مفعّل'}</td>
                <td style={{ padding: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button type="button" className="toolbar-btn" onClick={() => setDialog({ kind: 'statement', supplier: s })}>كشف حساب</button>
                  {canWrite && s.is_active && (
                    <>
                      <button type="button" className="toolbar-btn" onClick={() => setDialog({ kind: 'invoice', supplier: s })}>فاتورة</button>
                      <button type="button" className="toolbar-btn" onClick={() => setDialog({ kind: 'payment', supplier: s })}>دفعة</button>
                    </>
                  )}
                  {canWrite && (
                    <button type="button" className="toolbar-btn" onClick={() => setDialog({ kind: 'edit', supplier: s })}>تعديل</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p style={{ fontSize: 12, color: '#6b7280', marginTop: 10 }}>
        الرصيد الموجب = مبلغ مستحق للمورد علينا. يُحسب من قيود اليومية على حساب «ذمم الموردين».
      </p>

      {dialog?.kind === 'edit' && (
        <EditDialog supplier={dialog.supplier} onClose={() => setDialog(null)} onDone={done} />
      )}
      {dialog?.kind === 'invoice' && (
        <PostDialog
          mode="invoice" supplier={dialog.supplier} accounts={expenseAccounts}
          onClose={() => setDialog(null)} onDone={done}
        />
      )}
      {dialog?.kind === 'payment' && (
        <PostDialog
          mode="payment" supplier={dialog.supplier} accounts={cashAccounts}
          onClose={() => setDialog(null)} onDone={done}
        />
      )}
      {dialog?.kind === 'statement' && <StatementDialog supplier={dialog.supplier} onClose={() => setDialog(null)} />}
    </div>
  );
}

// ─── Dialogs ──────────────────────────────────────────────────────────────────

function EditDialog({ supplier, onClose, onDone }: { supplier: Supplier | null; onClose: () => void; onDone: (m: string) => void }) {
  const [name, setName] = useState(supplier?.name ?? '');
  const [phone, setPhone] = useState(supplier?.phone ?? '');
  const [address, setAddress] = useState(supplier?.address ?? '');
  const [notes, setNotes] = useState(supplier?.notes ?? '');
  const [isActive, setIsActive] = useState(supplier?.is_active ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    if (!name.trim()) { setError('اسم المورد مطلوب.'); return; }
    setSaving(true);
    setError('');
    try {
      const body = { name: name.trim(), phone: phone.trim() || null, address: address.trim() || null, notes: notes.trim() || null };
      if (supplier) await httpClient.put(`/finance/suppliers/${supplier.id}`, { ...body, isActive });
      else await httpClient.post('/finance/suppliers', body);
      onDone(supplier ? 'تم تحديث المورد' : 'تمت إضافة المورد');
    } catch (e) {
      setError(errMsg(e, 'تعذر الحفظ'));
      setSaving(false);
    }
  };

  return (
    <Modal title={supplier ? 'تعديل مورد' : 'مورد جديد'} onClose={onClose}>
      <label style={label}>الاسم</label>
      <input style={input} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      <label style={label}>الهاتف</label>
      <input style={input} value={phone} onChange={(e) => setPhone(e.target.value)} />
      <label style={label}>العنوان</label>
      <input style={input} value={address} onChange={(e) => setAddress(e.target.value)} />
      <label style={label}>ملاحظات</label>
      <textarea style={{ ...input, minHeight: 60 }} value={notes} onChange={(e) => setNotes(e.target.value)} />
      {supplier && (
        <label style={{ ...label, fontWeight: 400 }}>
          <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} /> مفعّل
        </label>
      )}
      {error && <p style={{ color: '#b91c1c', fontSize: 13 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
        <button type="button" className="toolbar-btn primary" disabled={saving} onClick={save}>{saving ? 'جاري الحفظ…' : 'حفظ'}</button>
        <button type="button" className="toolbar-btn" onClick={onClose}>إلغاء</button>
      </div>
    </Modal>
  );
}

function PostDialog({
  mode, supplier, accounts, onClose, onDone,
}: {
  mode: 'invoice' | 'payment';
  supplier: Supplier;
  accounts: AccountRow[];
  onClose: () => void;
  onDone: (m: string) => void;
}) {
  const isInvoice = mode === 'invoice';
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [accountId, setAccountId] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) { setError('أدخلي مبلغاً أكبر من صفر.'); return; }
    if (isInvoice && !accountId) { setError('اختاري حساب المصروف.'); return; }
    setSaving(true);
    setError('');
    try {
      const body: Record<string, unknown> = { amount: value, description: description.trim() || undefined };
      if (isInvoice) body.expenseAccountId = accountId;
      else if (accountId) body.cashAccountId = accountId;
      await httpClient.post(`/finance/suppliers/${supplier.id}/${mode}`, body);
      onDone(isInvoice ? 'تم تسجيل فاتورة المورد' : 'تم تسجيل الدفعة');
    } catch (e) {
      setError(errMsg(e, 'تعذر التسجيل'));
      setSaving(false);
    }
  };

  return (
    <Modal title={`${isInvoice ? 'فاتورة مورد' : 'دفعة لمورد'} — ${supplier.name}`} onClose={onClose}>
      <p style={{ fontSize: 13, color: '#4b5563' }}>
        {isInvoice
          ? 'القيد: مدين حساب المصروف / دائن ذمم الموردين.'
          : 'القيد: مدين ذمم الموردين / دائن الصندوق (أو الحساب المختار).'}
        {' '}المبلغ بالدولار.
      </p>
      <label style={label}>المبلغ (USD)</label>
      <input style={input} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
      <label style={label}>{isInvoice ? 'حساب المصروف' : 'حساب الدفع (اختياري — الافتراضي الصندوق الرئيسي)'}</label>
      <select style={input} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
        <option value="">{isInvoice ? '— اختاري —' : 'الصندوق الرئيسي (افتراضي)'}</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>
        ))}
      </select>
      <label style={label}>البيان</label>
      <input style={input} value={description} onChange={(e) => setDescription(e.target.value)} />
      {error && <p style={{ color: '#b91c1c', fontSize: 13 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
        <button type="button" className="toolbar-btn primary" disabled={saving} onClick={save}>{saving ? 'جاري التسجيل…' : 'تسجيل'}</button>
        <button type="button" className="toolbar-btn" onClick={onClose}>إلغاء</button>
      </div>
    </Modal>
  );
}

function StatementDialog({ supplier, onClose }: { supplier: Supplier; onClose: () => void }) {
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [data, setData] = useState<Statement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const q = new URLSearchParams();
    if (dateFrom) q.set('dateFrom', dateFrom);
    if (dateTo) q.set('dateTo', dateTo);
    httpClient
      .get<Statement>(`/finance/suppliers/${supplier.id}/statement?${q.toString()}`)
      .then((d) => { if (alive) { setData(d); setError(''); } })
      .catch((e) => { if (alive) setError(errMsg(e, 'تعذر تحميل الكشف')); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [supplier.id, dateFrom, dateTo]);

  const exportCsv = () => {
    if (!data) return;
    downloadCsv(
      `supplier-statement-${supplier.name}`,
      ['التاريخ', 'رقم القيد', 'البيان', 'مدين', 'دائن', 'الرصيد'],
      [
        ['', '', 'رصيد افتتاحي', '', '', data.openingBalance],
        ...data.rows.map((r) => [dayOnly(r.entry_date), r.entry_no, r.description ?? '', r.debit, r.credit, r.balance]),
      ],
    );
  };

  return (
    <Modal title={`كشف حساب — ${supplier.name}`} onClose={onClose} wide>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'end' }}>
        <div>
          <label style={label}>من تاريخ</label>
          <input type="date" style={input} value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
        </div>
        <div>
          <label style={label}>إلى تاريخ</label>
          <input type="date" style={input} value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
        </div>
        <button type="button" className="toolbar-btn" disabled={!data} onClick={exportCsv}>تصدير CSV</button>
        <button type="button" className="toolbar-btn" onClick={() => window.print()}>طباعة</button>
      </div>
      {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
      {loading && <p>جاري التحميل…</p>}
      {data && !loading && (
        <div style={{ overflowX: 'auto', marginTop: 12 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ background: '#f3f4f6', textAlign: 'right' }}>
                <th style={{ padding: 6 }}>التاريخ</th><th style={{ padding: 6 }}>القيد</th><th style={{ padding: 6 }}>البيان</th>
                <th style={{ padding: 6 }}>مدين</th><th style={{ padding: 6 }}>دائن</th><th style={{ padding: 6 }}>الرصيد</th>
              </tr>
            </thead>
            <tbody>
              <tr style={{ background: '#fafafa' }}>
                <td colSpan={5} style={{ padding: 6 }}>رصيد افتتاحي</td>
                <td style={{ padding: 6 }}>{money(data.openingBalance)}</td>
              </tr>
              {data.rows.map((r, i) => (
                <tr key={`${r.entry_no}-${i}`} style={{ borderTop: '1px solid #e5e7eb' }}>
                  <td style={{ padding: 6 }}>{dayOnly(r.entry_date)}</td>
                  <td style={{ padding: 6 }}>{r.entry_no}</td>
                  <td style={{ padding: 6 }}>{r.description ?? ''}</td>
                  <td style={{ padding: 6 }}>{r.debit ? money(r.debit) : ''}</td>
                  <td style={{ padding: 6 }}>{r.credit ? money(r.credit) : ''}</td>
                  <td style={{ padding: 6 }}>{money(r.balance)}</td>
                </tr>
              ))}
              {data.rows.length === 0 && (
                <tr><td colSpan={6} style={{ padding: 12, textAlign: 'center', color: '#6b7280' }}>لا توجد حركات في هذه الفترة.</td></tr>
              )}
              <tr style={{ background: '#f3f4f6', fontWeight: 800 }}>
                <td colSpan={5} style={{ padding: 6 }}>الرصيد الختامي (له)</td>
                <td style={{ padding: 6 }}>{money(data.closingBalance)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
