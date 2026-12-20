import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useToast } from '../../components/Toast';
import { httpClient } from '../../lib/api/httpClient';
import { downloadCsv } from '../../lib/export/csvDownload';
import { formatWesternNumber } from '../../lib/format/westernDigits';

interface BalanceRow {
  id: string;
  account_code: string;
  account_name: string;
  account_type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  normal_balance: 'debit' | 'credit';
  parent_account_id: string | null;
  is_postable: boolean;
  opening: number;
  debit: number;
  credit: number;
  closing: number;
}

interface BalancesPayload {
  rows: BalanceRow[];
  totals: { debit: number; credit: number };
}

interface Node extends BalanceRow {
  children: Node[];
  depth: number;
}

const TYPE_LABEL: Record<string, string> = {
  asset: 'أصول', liability: 'خصوم', equity: 'حقوق ملكية', revenue: 'إيرادات', expense: 'مصاريف',
};
const money = (n: number) => formatWesternNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const side = (r: BalanceRow, v: number) => (v === 0 ? '' : (v > 0) === (r.normal_balance === 'debit') ? 'مدين' : 'دائن');

function buildTree(rows: BalanceRow[]): Node[] {
  const byId = new Map<string, Node>(rows.map((r) => [r.id, { ...r, children: [], depth: 0 }]));
  const roots: Node[] = [];
  for (const n of byId.values()) {
    const parent = n.parent_account_id ? byId.get(n.parent_account_id) : undefined;
    if (parent) parent.children.push(n);
    else roots.push(n);
  }
  const walk = (list: Node[], depth: number) => {
    list.sort((a, b) => a.account_code.localeCompare(b.account_code));
    for (const n of list) { n.depth = depth; walk(n.children, depth + 1); }
  };
  walk(roots, 0);
  return roots;
}

export default function AccountBalances() {
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [includeZero, setIncludeZero] = useState(false);
  const [data, setData] = useState<BalancesPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (dateFrom) q.set('dateFrom', dateFrom);
      if (dateTo) q.set('dateTo', dateTo);
      if (includeZero) q.set('includeZero', 'true');
      setData(await httpClient.get<BalancesPayload>(`/finance/account-reports/balances?${q.toString()}`));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'تعذر تحميل أرصدة الحسابات', 'error');
    } finally {
      setLoading(false);
    }
  }, [dateFrom, dateTo, includeZero, showToast]);

  useEffect(() => { void load(); }, [load]);

  const tree = useMemo(() => buildTree(data?.rows ?? []), [data]);

  const visible = useMemo(() => {
    const out: Node[] = [];
    const walk = (list: Node[]) => {
      for (const n of list) {
        out.push(n);
        if (!collapsed.has(n.id)) walk(n.children);
      }
    };
    walk(tree);
    return out;
  }, [tree, collapsed]);

  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  const openLedger = (n: Node) => {
    const q = new URLSearchParams({ accountId: n.id });
    if (dateFrom) q.set('dateFrom', dateFrom);
    if (dateTo) q.set('dateTo', dateTo);
    navigate(`/finance/account-ledger?${q.toString()}`);
  };

  const exportCsv = () => {
    if (!data) return;
    downloadCsv(
      `account-balances-${new Date().toISOString().slice(0, 10)}`,
      ['الرمز', 'الحساب', 'النوع', 'رصيد أول المدة', 'مدين', 'دائن', 'الرصيد'],
      visible.map((n) => [n.account_code, `${'  '.repeat(n.depth)}${n.account_name}`, TYPE_LABEL[n.account_type], n.opening, n.debit, n.credit, n.closing]),
    );
  };

  const cell: React.CSSProperties = { padding: '6px 8px', whiteSpace: 'nowrap' };

  return (
    <div style={{ padding: 20, direction: 'rtl' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 800, margin: 0 }}>أرصدة الحسابات</h1>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#4b5563' }}>
            نظرة شاملة لكل الحسابات بحسب دليل الحسابات. الحساب التجميعي يجمع فروعه. اضغطي على اسم حساب لفتح دفتر أستاذه.
          </p>
        </div>
        <Link to="/finance" className="toolbar-btn" style={{ textDecoration: 'none' }}>→ الذمم والمالية</Link>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'end', margin: '14px 0' }}>
        <label style={{ fontSize: 13 }}>من تاريخ<br />
          <input type="date" className="form-input" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
        </label>
        <label style={{ fontSize: 13 }}>إلى تاريخ<br />
          <input type="date" className="form-input" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
        </label>
        <label style={{ fontSize: 13 }}>
          <input type="checkbox" checked={includeZero} onChange={(e) => setIncludeZero(e.target.checked)} /> إظهار الحسابات الصفرية
        </label>
        <button type="button" className="toolbar-btn" disabled={!data} onClick={exportCsv}>تصدير CSV</button>
        <button type="button" className="toolbar-btn" onClick={() => window.print()}>طباعة</button>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
          <thead>
            <tr style={{ background: '#f3f4f6', textAlign: 'right' }}>
              <th style={cell}>الرمز</th><th style={cell}>الحساب</th><th style={cell}>النوع</th>
              <th style={cell}>رصيد أول المدة</th><th style={cell}>مدين</th><th style={cell}>دائن</th><th style={cell}>الرصيد</th>
            </tr>
          </thead>
          <tbody>
            {loading && <tr><td colSpan={7} style={{ padding: 16, textAlign: 'center' }}>جاري التحميل…</td></tr>}
            {!loading && visible.length === 0 && (
              <tr><td colSpan={7} style={{ padding: 16, textAlign: 'center', color: '#6b7280' }}>
                لا توجد حركات مسجّلة في قيود اليومية لهذه الفترة.
              </td></tr>
            )}
            {visible.map((n) => (
              <tr key={n.id} style={{ borderTop: '1px solid #e5e7eb', background: n.is_postable ? undefined : '#fafafa', fontWeight: n.is_postable ? 400 : 700 }}>
                <td style={cell}>{n.account_code}</td>
                <td style={{ ...cell, paddingRight: 8 + n.depth * 18 }}>
                  {n.children.length > 0 ? (
                    <button type="button" onClick={() => toggle(n.id)} style={{ marginInlineEnd: 6, cursor: 'pointer', border: 0, background: 'none' }}>
                      {collapsed.has(n.id) ? '◂' : '▾'}
                    </button>
                  ) : <span style={{ display: 'inline-block', width: 20 }} />}
                  <button type="button" onClick={() => openLedger(n)} style={{ border: 0, background: 'none', cursor: 'pointer', color: '#1d4ed8', fontWeight: 'inherit' }}>
                    {n.account_name}
                  </button>
                </td>
                <td style={cell}>{TYPE_LABEL[n.account_type]}</td>
                <td style={cell}>{money(n.opening)}</td>
                <td style={cell}>{n.debit ? money(n.debit) : ''}</td>
                <td style={cell}>{n.credit ? money(n.credit) : ''}</td>
                <td style={cell}>{money(n.closing)} <span style={{ fontSize: 11, color: '#6b7280' }}>{side(n, n.closing)}</span></td>
              </tr>
            ))}
            {data && visible.length > 0 && (
              <tr style={{ background: '#f3f4f6', fontWeight: 800, borderTop: '2px solid #d1d5db' }}>
                <td colSpan={4} style={cell}>إجمالي الحسابات الحركية</td>
                <td style={cell}>{money(data.totals.debit)}</td>
                <td style={cell}>{money(data.totals.credit)}</td>
                <td style={cell}>{Math.abs(data.totals.debit - data.totals.credit) < 0.005 ? 'متوازن' : 'غير متوازن'}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p style={{ fontSize: 12, color: '#6b7280', marginTop: 10 }}>
        المصدر: قيود اليومية — القيود اليدوية والموردون والعهدة، والترحيل التلقائي للحركات التشغيلية (الشحن والأمانات والحوالات وسندات القبض والمصاريف والرواتب) ابتداءً من تاريخ تفعيل الترحيل. ما قبل ذلك التاريخ غير مرحَّل.
      </p>
    </div>
  );
}
