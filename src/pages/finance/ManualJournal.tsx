import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useToast } from '../../components/Toast';
import { useAuth } from '../../context/AuthProvider';
import { httpClient } from '../../lib/api/httpClient';
import { formatWesternNumber } from '../../lib/format/westernDigits';

interface AccountRow {
  id: string;
  account_code: string;
  account_name: string;
  parent_account_id: string | null;
  is_postable: boolean;
  is_active: boolean;
}

interface EntryRow {
  id: string;
  entry_no: string;
  entry_date: string;
  description: string | null;
  status: 'draft' | 'posted' | 'reversed';
  source_type: string;
  total_debit: string | number;
  total_credit: string | number;
}

interface EntryLine {
  id: string;
  line_no: number;
  account_code: string;
  account_name: string;
  debit_amount: string | number;
  credit_amount: string | number;
  notes: string | null;
}

interface DraftLine {
  key: number;
  accountId: string;
  debit: string;
  credit: string;
  notes: string;
}

const SOURCE_LABEL: Record<string, string> = {
  manual: 'يدوي', custody_shift: 'عهدة', auto_system: 'تلقائي', voucher_receipt: 'سند قبض', voucher_payment: 'سند دفع',
};
const STATUS_LABEL: Record<string, string> = { draft: 'مسودة', posted: 'مرحَّل', reversed: 'معكوس' };

const money = (n: unknown) => formatWesternNumber(Number(n ?? 0), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dayOnly = (v: string) => String(v ?? '').slice(0, 10);
const todayIso = () => new Date().toISOString().slice(0, 10);
const errMsg = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

const overlay: React.CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000,
  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
};
const card: React.CSSProperties = {
  background: '#fff', borderRadius: 12, padding: 20, width: '100%', maxHeight: '92vh', overflow: 'auto', direction: 'rtl',
};
const input: React.CSSProperties = { width: '100%', padding: '8px 9px', border: '1px solid #d1d5db', borderRadius: 8, fontSize: 14 };

let lineKey = 1;
const emptyLine = (): DraftLine => ({ key: lineKey++, accountId: '', debit: '', credit: '', notes: '' });

function orderedPostable(rows: AccountRow[]): Array<AccountRow & { depth: number }> {
  const byParent = new Map<string | null, AccountRow[]>();
  for (const r of rows) {
    const key = r.parent_account_id && rows.some((x) => x.id === r.parent_account_id) ? r.parent_account_id : null;
    byParent.set(key, [...(byParent.get(key) ?? []), r]);
  }
  const out: Array<AccountRow & { depth: number }> = [];
  const walk = (parent: string | null, depth: number) => {
    for (const r of (byParent.get(parent) ?? []).sort((a, b) => a.account_code.localeCompare(b.account_code))) {
      if (r.is_postable) out.push({ ...r, depth });
      walk(r.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export default function ManualJournal() {
  const { showToast } = useToast();
  const { hasPermission } = useAuth();
  const canWrite = hasPermission('finance.write');

  const [entries, setEntries] = useState<EntryRow[]>([]);
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [onlyManual, setOnlyManual] = useState(false);
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<{ entry: EntryRow; lines: EntryLine[] } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (dateFrom) q.set('dateFrom', dateFrom);
      if (dateTo) q.set('dateTo', dateTo);
      setEntries(await httpClient.get<EntryRow[]>(`/journal-entries?${q.toString()}`));
    } catch (e) {
      showToast(errMsg(e, 'تعذر تحميل القيود'), 'error');
    } finally {
      setLoading(false);
    }
  }, [dateFrom, dateTo, showToast]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    httpClient.get<AccountRow[]>('/chart-of-accounts').then((r) => setAccounts(r.filter((a) => a.is_active))).catch(() => undefined);
  }, []);

  const postable = useMemo(() => orderedPostable(accounts), [accounts]);
  const shown = useMemo(() => (onlyManual ? entries.filter((e) => e.source_type === 'manual') : entries), [entries, onlyManual]);

  const open = async (entry: EntryRow) => {
    try {
      const lines = await httpClient.get<EntryLine[]>(`/journal-entries/${entry.id}/lines`);
      setViewing({ entry, lines });
    } catch (e) {
      showToast(errMsg(e, 'تعذر تحميل سطور القيد'), 'error');
    }
  };

  const reverse = async (entry: EntryRow) => {
    if (!window.confirm(`سيُنشأ قيد عكسي للقيد ${entry.entry_no}. متابعة؟`)) return;
    try {
      await httpClient.post(`/journal-entries/${entry.id}/reverse`, {});
      showToast('تم عكس القيد', 'success');
      setViewing(null);
      void load();
    } catch (e) {
      showToast(errMsg(e, 'تعذر عكس القيد'), 'error');
    }
  };

  const cell: React.CSSProperties = { padding: '6px 8px', whiteSpace: 'nowrap' };

  return (
    <div style={{ padding: 20, direction: 'rtl' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 800, margin: 0 }}>قيود اليومية</h1>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#4b5563' }}>
            القيد اليدوي (مدين / دائن) وسجل كل القيود. القيد لا يُحذف: يُصحَّح بقيد عكسي.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Link to="/finance" className="toolbar-btn" style={{ textDecoration: 'none' }}>→ الذمم والمالية</Link>
          {canWrite && <button type="button" className="toolbar-btn primary" onClick={() => setCreating(true)}>+ قيد جديد</button>}
        </div>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'end', margin: '14px 0' }}>
        <label style={{ fontSize: 13 }}>من تاريخ<br /><input type="date" className="form-input" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} /></label>
        <label style={{ fontSize: 13 }}>إلى تاريخ<br /><input type="date" className="form-input" value={dateTo} onChange={(e) => setDateTo(e.target.value)} /></label>
        <label style={{ fontSize: 13 }}><input type="checkbox" checked={onlyManual} onChange={(e) => setOnlyManual(e.target.checked)} /> القيود اليدوية فقط</label>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
          <thead>
            <tr style={{ background: '#f3f4f6', textAlign: 'right' }}>
              <th style={cell}>الرقم</th><th style={cell}>التاريخ</th><th style={cell}>البيان</th><th style={cell}>المصدر</th>
              <th style={cell}>المبلغ</th><th style={cell}>الحالة</th>
            </tr>
          </thead>
          <tbody>
            {loading && <tr><td colSpan={6} style={{ padding: 16, textAlign: 'center' }}>جاري التحميل…</td></tr>}
            {!loading && shown.length === 0 && <tr><td colSpan={6} style={{ padding: 16, textAlign: 'center', color: '#6b7280' }}>لا توجد قيود.</td></tr>}
            {shown.slice(0, 500).map((e) => (
              <tr key={e.id} onClick={() => void open(e)} style={{ borderTop: '1px solid #e5e7eb', cursor: 'pointer', opacity: e.status === 'reversed' ? 0.6 : 1 }}>
                <td style={cell}>{e.entry_no}</td>
                <td style={cell}>{dayOnly(e.entry_date)}</td>
                <td style={{ ...cell, whiteSpace: 'normal' }}>{e.description ?? ''}</td>
                <td style={cell}>{SOURCE_LABEL[e.source_type] ?? e.source_type}</td>
                <td style={cell}>{money(e.total_debit)}</td>
                <td style={cell}>{STATUS_LABEL[e.status] ?? e.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {shown.length > 500 && <p style={{ fontSize: 12, color: '#b45309' }}>عُرض أحدث 500 قيد. ضيّقي الفترة لرؤية الباقي.</p>}
      </div>

      {viewing && (
        <div style={overlay} onMouseDown={(e) => { if (e.target === e.currentTarget) setViewing(null); }}>
          <div style={{ ...card, maxWidth: 760 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>قيد {viewing.entry.entry_no} — {dayOnly(viewing.entry.entry_date)}</h3>
              <button type="button" className="toolbar-btn" onClick={() => setViewing(null)}>إغلاق</button>
            </div>
            <p style={{ fontSize: 13, color: '#4b5563' }}>{viewing.entry.description ?? ''}</p>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <thead><tr style={{ background: '#f3f4f6', textAlign: 'right' }}>
                <th style={cell}>الحساب</th><th style={cell}>مدين</th><th style={cell}>دائن</th><th style={cell}>ملاحظة</th>
              </tr></thead>
              <tbody>
                {viewing.lines.map((l) => (
                  <tr key={l.id} style={{ borderTop: '1px solid #e5e7eb' }}>
                    <td style={cell}>{l.account_code} — {l.account_name}</td>
                    <td style={cell}>{Number(l.debit_amount) ? money(l.debit_amount) : ''}</td>
                    <td style={cell}>{Number(l.credit_amount) ? money(l.credit_amount) : ''}</td>
                    <td style={{ ...cell, whiteSpace: 'normal' }}>{l.notes ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {canWrite && viewing.entry.status === 'posted' && viewing.entry.source_type === 'manual' && (
              <div style={{ marginTop: 14 }}>
                <button type="button" className="toolbar-btn" onClick={() => void reverse(viewing.entry)}>عكس القيد</button>
              </div>
            )}
          </div>
        </div>
      )}

      {creating && (
        <NewEntryDialog
          accounts={postable}
          onClose={() => setCreating(false)}
          onDone={() => { setCreating(false); showToast('تم ترحيل القيد', 'success'); void load(); }}
        />
      )}
    </div>
  );
}

function NewEntryDialog({
  accounts, onClose, onDone,
}: { accounts: Array<AccountRow & { depth: number }>; onClose: () => void; onDone: () => void }) {
  const [entryDate, setEntryDate] = useState(todayIso());
  const [description, setDescription] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([emptyLine(), emptyLine()]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const num = (s: string) => (s.trim() === '' ? 0 : Number(s));
  const totals = useMemo(() => {
    const debit = lines.reduce((s, l) => s + (Number.isFinite(num(l.debit)) ? num(l.debit) : 0), 0);
    const credit = lines.reduce((s, l) => s + (Number.isFinite(num(l.credit)) ? num(l.credit) : 0), 0);
    return { debit: Math.round(debit * 100) / 100, credit: Math.round(credit * 100) / 100 };
  }, [lines]);

  const update = (key: number, patch: Partial<DraftLine>) =>
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const problem = (() => {
    if (!description.trim()) return 'اكتبي بيان القيد.';
    for (const l of lines) {
      const d = num(l.debit); const c = num(l.credit);
      if (!Number.isFinite(d) || !Number.isFinite(c) || d < 0 || c < 0) return 'مبلغ غير صحيح.';
      if (!l.accountId && (d || c)) return 'اختاري الحساب لكل سطر فيه مبلغ.';
      if (l.accountId && !d && !c) return 'كل سطر محدد الحساب يحتاج مبلغاً مديناً أو دائناً.';
      if (d && c) return 'السطر الواحد إما مدين أو دائن، وليس الاثنين.';
    }
    const filled = lines.filter((l) => l.accountId);
    if (filled.length < 2) return 'القيد يحتاج سطرين على الأقل.';
    if (totals.debit <= 0) return 'أدخلي المبالغ.';
    if (totals.debit !== totals.credit) return `القيد غير متوازن: الفرق ${money(Math.abs(totals.debit - totals.credit))}.`;
    return '';
  })();

  const save = async () => {
    if (problem) { setError(problem); return; }
    setSaving(true);
    setError('');
    try {
      await httpClient.post('/journal-entries', {
        entryDate,
        description: description.trim(),
        lines: lines.filter((l) => l.accountId).map((l) => ({
          accountId: l.accountId,
          debitAmount: num(l.debit),
          creditAmount: num(l.credit),
          notes: l.notes.trim() || undefined,
        })),
      });
      onDone();
    } catch (e) {
      setError(errMsg(e, 'تعذر ترحيل القيد'));
      setSaving(false);
    }
  };

  return (
    <div style={overlay} onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div style={{ ...card, maxWidth: 900 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>قيد يدوي جديد</h3>
          <button type="button" className="toolbar-btn" onClick={onClose} disabled={saving}>إغلاق</button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '160px 1fr', gap: 10, marginTop: 10 }}>
          <label style={{ fontSize: 13 }}>التاريخ<br />
            <input type="date" style={input} value={entryDate} max={todayIso()} onChange={(e) => setEntryDate(e.target.value)} />
          </label>
          <label style={{ fontSize: 13 }}>البيان<br />
            <input style={input} value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
        </div>

        <div style={{ overflowX: 'auto', marginTop: 12 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
            <thead><tr style={{ background: '#f3f4f6', textAlign: 'right' }}>
              <th style={{ padding: 6 }}>الحساب</th><th style={{ padding: 6, width: 130 }}>مدين</th>
              <th style={{ padding: 6, width: 130 }}>دائن</th><th style={{ padding: 6 }}>ملاحظة</th><th style={{ width: 36 }} />
            </tr></thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.key} style={{ borderTop: '1px solid #e5e7eb' }}>
                  <td style={{ padding: 4, minWidth: 240 }}>
                    <select style={input} value={l.accountId} onChange={(e) => update(l.key, { accountId: e.target.value })}>
                      <option value="">— اختاري الحساب —</option>
                      {accounts.map((a) => (
                        <option key={a.id} value={a.id}>{'\u00A0\u00A0'.repeat(a.depth)}{a.account_code} — {a.account_name}</option>
                      ))}
                    </select>
                  </td>
                  <td style={{ padding: 4 }}>
                    <input style={input} inputMode="decimal" value={l.debit}
                      onChange={(e) => update(l.key, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} />
                  </td>
                  <td style={{ padding: 4 }}>
                    <input style={input} inputMode="decimal" value={l.credit}
                      onChange={(e) => update(l.key, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} />
                  </td>
                  <td style={{ padding: 4 }}><input style={input} value={l.notes} onChange={(e) => update(l.key, { notes: e.target.value })} /></td>
                  <td style={{ padding: 4 }}>
                    {lines.length > 2 && (
                      <button type="button" className="toolbar-btn" onClick={() => setLines((p) => p.filter((x) => x.key !== l.key))}>✕</button>
                    )}
                  </td>
                </tr>
              ))}
              <tr style={{ background: '#f3f4f6', fontWeight: 800 }}>
                <td style={{ padding: 6 }}>الإجمالي</td>
                <td style={{ padding: 6 }}>{money(totals.debit)}</td>
                <td style={{ padding: 6 }}>{money(totals.credit)}</td>
                <td colSpan={2} style={{ padding: 6, color: totals.debit === totals.credit && totals.debit > 0 ? '#15803d' : '#b91c1c' }}>
                  {totals.debit === totals.credit && totals.debit > 0 ? 'متوازن' : 'غير متوازن'}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <button type="button" className="toolbar-btn" style={{ marginTop: 8 }} onClick={() => setLines((p) => [...p, emptyLine()])}>+ سطر</button>

        <p style={{ fontSize: 12, color: '#6b7280' }}>المبالغ بالدولار. الحسابات المعروضة حركية فقط (الحسابات التجميعية لا يُرحَّل عليها).</p>
        {(error || problem) && <p style={{ color: '#b91c1c', fontSize: 13 }}>{error || problem}</p>}
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <button type="button" className="toolbar-btn primary" disabled={saving || Boolean(problem)} onClick={() => void save()}>
            {saving ? 'جاري الترحيل…' : 'ترحيل القيد'}
          </button>
          <button type="button" className="toolbar-btn" onClick={onClose} disabled={saving}>إلغاء</button>
        </div>
      </div>
    </div>
  );
}
