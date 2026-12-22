import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useToast } from '../../components/Toast';
import { httpClient } from '../../lib/api/httpClient';
import { downloadCsv } from '../../lib/export/csvDownload';
import { formatWesternNumber } from '../../lib/format/westernDigits';

interface AccountRow {
  id: string;
  account_code: string;
  account_name: string;
  parent_account_id: string | null;
  is_postable: boolean;
  is_active: boolean;
}

interface LedgerLine {
  entry_no: string;
  entry_date: string;
  description: string | null;
  status: string;
  account_code: string;
  account_name: string;
  debit: number;
  credit: number;
  balance: number;
  notes: string | null;
}

interface LedgerPayload {
  account: { id: string; account_code: string; account_name: string; normal_balance: 'debit' | 'credit' };
  includesDescendants: boolean;
  truncated: boolean;
  opening: number;
  totalDebit: number;
  totalCredit: number;
  closing: number;
  rows: LedgerLine[];
}

const money = (n: number) => formatWesternNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dayOnly = (v: string) => String(v ?? '').slice(0, 10);

/** Tree order with depth, so the picker shows the hierarchy. */
function orderedAccounts(rows: AccountRow[]): Array<AccountRow & { depth: number }> {
  const byParent = new Map<string | null, AccountRow[]>();
  for (const r of rows) {
    const key = r.parent_account_id && rows.some((x) => x.id === r.parent_account_id) ? r.parent_account_id : null;
    byParent.set(key, [...(byParent.get(key) ?? []), r]);
  }
  const out: Array<AccountRow & { depth: number }> = [];
  const walk = (parent: string | null, depth: number) => {
    const list = (byParent.get(parent) ?? []).sort((a, b) => a.account_code.localeCompare(b.account_code));
    for (const r of list) { out.push({ ...r, depth }); walk(r.id, depth + 1); }
  };
  walk(null, 0);
  return out;
}

export default function AccountLedger() {
  const { showToast } = useToast();
  const [params, setParams] = useSearchParams();
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [accountId, setAccountId] = useState(params.get('accountId') ?? '');
  const [dateFrom, setDateFrom] = useState(params.get('dateFrom') ?? '');
  const [dateTo, setDateTo] = useState(params.get('dateTo') ?? new Date().toISOString().slice(0, 10));
  const [data, setData] = useState<LedgerPayload | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    httpClient.get<AccountRow[]>('/chart-of-accounts')
      .then((rows) => setAccounts(rows.filter((r) => r.is_active)))
      .catch(() => showToast('تعذر تحميل دليل الحسابات', 'error'));
  }, [showToast]);

  const options = useMemo(() => orderedAccounts(accounts), [accounts]);

  const load = useCallback(async () => {
    if (!accountId) { setData(null); return; }
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (dateFrom) q.set('dateFrom', dateFrom);
      if (dateTo) q.set('dateTo', dateTo);
      setData(await httpClient.get<LedgerPayload>(`/finance/account-reports/ledger/${accountId}?${q.toString()}`));
    } catch (e) {
      setData(null);
      showToast(e instanceof Error ? e.message : 'تعذر تحميل دفتر الأستاذ', 'error');
    } finally {
      setLoading(false);
    }
  }, [accountId, dateFrom, dateTo, showToast]);

  useEffect(() => {
    void load();
    const next = new URLSearchParams();
    if (accountId) next.set('accountId', accountId);
    if (dateFrom) next.set('dateFrom', dateFrom);
    if (dateTo) next.set('dateTo', dateTo);
    setParams(next, { replace: true });
  }, [load, accountId, dateFrom, dateTo, setParams]);

  const exportCsv = () => {
    if (!data) return;
    downloadCsv(
      `ledger-${data.account.account_code}`,
      ['التاريخ', 'رقم القيد', 'الحساب', 'البيان', 'مدين', 'دائن', 'الرصيد'],
      [
        ['', '', '', 'رصيد أول المدة', '', '', data.opening],
        ...data.rows.map((r) => [dayOnly(r.entry_date), r.entry_no, `${r.account_code} ${r.account_name}`, r.description ?? '', r.debit, r.credit, r.balance]),
        ['', '', '', 'الإجمالي', data.totalDebit, data.totalCredit, data.closing],
      ],
    );
  };

  const cell: React.CSSProperties = { padding: '6px 8px', whiteSpace: 'nowrap' };

  return (
    <div style={{ padding: 20, direction: 'rtl' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 800, margin: 0 }}>دفتر الأستاذ (حسب الحساب)</h1>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#4b5563' }}>
            حركات أي حساب من دليل الحسابات بين تاريخين، مع الرصيد الجاري. اختيار حساب تجميعي يشمل كل فروعه.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Link to="/finance/account-balances" className="toolbar-btn" style={{ textDecoration: 'none' }}>أرصدة الحسابات</Link>
          <Link to="/finance" className="toolbar-btn" style={{ textDecoration: 'none' }}>→ الذمم والمالية</Link>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'end', margin: '14px 0' }}>
        <label style={{ fontSize: 13, minWidth: 280 }}>الحساب<br />
          <select className="form-select" style={{ width: '100%' }} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            <option value="">— اختاري حساباً —</option>
            {options.map((a) => (
              <option key={a.id} value={a.id}>
                {'\u00A0\u00A0'.repeat(a.depth)}{a.account_code} — {a.account_name}{a.is_postable ? '' : ' (تجميعي)'}
              </option>
            ))}
          </select>
        </label>
        <label style={{ fontSize: 13 }}>من تاريخ<br />
          <input type="date" className="form-input" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
        </label>
        <label style={{ fontSize: 13 }}>إلى تاريخ<br />
          <input type="date" className="form-input" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
        </label>
        <button type="button" className="toolbar-btn" disabled={!data} onClick={exportCsv}>تصدير CSV</button>
        <button type="button" className="toolbar-btn" disabled={!data} onClick={() => window.print()}>طباعة</button>
      </div>

      {!accountId && <p style={{ color: '#6b7280' }}>اختاري حساباً لعرض دفتر أستاذه.</p>}
      {loading && <p>جاري التحميل…</p>}
      {data && !loading && (
        <>
          <h2 style={{ fontSize: 17, fontWeight: 800 }}>
            {data.account.account_code} — {data.account.account_name}
            {data.includesDescendants ? ' (يشمل الحسابات الفرعية)' : ''}
          </h2>
          {data.truncated && (
            <p style={{ color: '#b45309', fontSize: 13 }}>الحركات كثيرة: عُرضت أول 5000 حركة فقط. ضيّقي الفترة لرؤية الباقي.</p>
          )}
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <thead>
                <tr style={{ background: '#f3f4f6', textAlign: 'right' }}>
                  <th style={cell}>التاريخ</th><th style={cell}>القيد</th>
                  {data.includesDescendants && <th style={cell}>الحساب</th>}
                  <th style={cell}>البيان</th><th style={cell}>مدين</th><th style={cell}>دائن</th><th style={cell}>الرصيد</th>
                </tr>
              </thead>
              <tbody>
                <tr style={{ background: '#fafafa' }}>
                  <td colSpan={data.includesDescendants ? 6 : 5} style={cell}>رصيد أول المدة</td>
                  <td style={cell}>{money(data.opening)}</td>
                </tr>
                {data.rows.map((r, i) => (
                  <tr key={`${r.entry_no}-${i}`} style={{ borderTop: '1px solid #e5e7eb' }}>
                    <td style={cell}>{dayOnly(r.entry_date)}</td>
                    <td style={cell}>{r.entry_no}</td>
                    {data.includesDescendants && <td style={cell}>{r.account_code} {r.account_name}</td>}
                    <td style={{ ...cell, whiteSpace: 'normal' }}>{r.description ?? ''}</td>
                    <td style={cell}>{r.debit ? money(r.debit) : ''}</td>
                    <td style={cell}>{r.credit ? money(r.credit) : ''}</td>
                    <td style={cell}>{money(r.balance)}</td>
                  </tr>
                ))}
                {data.rows.length === 0 && (
                  <tr><td colSpan={data.includesDescendants ? 7 : 6} style={{ padding: 14, textAlign: 'center', color: '#6b7280' }}>
                    لا توجد حركات في هذه الفترة.
                  </td></tr>
                )}
                <tr style={{ background: '#f3f4f6', fontWeight: 800, borderTop: '2px solid #d1d5db' }}>
                  <td colSpan={data.includesDescendants ? 4 : 3} style={cell}>الإجمالي والرصيد الختامي</td>
                  <td style={cell}>{money(data.totalDebit)}</td>
                  <td style={cell}>{money(data.totalCredit)}</td>
                  <td style={cell}>{money(data.closing)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p style={{ fontSize: 12, color: '#6b7280', marginTop: 10 }}>
            الرصيد على طبيعة الحساب ({data.account.normal_balance === 'debit' ? 'مدين' : 'دائن'}). المصدر: قيود اليومية (تشمل الترحيل التلقائي للحركات التشغيلية ابتداءً من تاريخ تفعيله).
          </p>
        </>
      )}
    </div>
  );
}
