import { useState } from 'react';
import { httpClient } from '../../lib/api/httpClient';
import { phase3FinanceGateway } from '../../lib/api/phase3FinanceGateway';
import { phase15Gateway } from '../../lib/api/phase15Gateway';
import { useToast } from '../../components/Toast';
import FinanceCurrencySelect from '../../components/finance/FinanceCurrencySelect';
import FinanceExportToolbar from '../../components/finance/FinanceExportToolbar';
import { formatWesternNumber } from '../../lib/format/westernDigits';
import { buildBalanceSheetPrintHtml } from '../../lib/export/financialStatementPrint';

type GlAccount = {
  id: string; account_code: string; account_name: string;
  account_type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  is_postable: boolean; closing: number;
};

/** قائمة مركز مالي من دليل الحسابات والقيود: الأصول = الخصوم + حقوق الملكية (+ صافي النتيجة). */
function GlBalanceSheet({ dateTo }: { dateTo: string }) {
  const { showToast } = useToast();
  const [rows, setRows] = useState<GlAccount[] | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (dateTo) q.set('dateTo', dateTo);
      const res = await httpClient.get<{ rows: GlAccount[] }>(`/finance/account-reports/balances?${q.toString()}`);
      setRows(res.rows.filter((r) => r.is_postable));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'تعذر تحميل أرصدة الحسابات', 'error');
      setRows(null);
    } finally {
      setLoading(false);
    }
  };

  const sum = (type: GlAccount['account_type']) => (rows ?? []).filter((r) => r.account_type === type).reduce((t, r) => t + r.closing, 0);
  const assets = sum('asset');
  const liabilities = sum('liability');
  const equity = sum('equity');
  const netIncome = sum('revenue') - sum('expense');
  const rightSide = liabilities + equity + netIncome;
  const diff = Math.round((assets - rightSide) * 100) / 100;
  const list = (type: GlAccount['account_type']) => (rows ?? []).filter((r) => r.account_type === type && Math.abs(r.closing) > 0.004);

  const Block = ({ title, type }: { title: string; type: GlAccount['account_type'] }) => (
    <div className="card overflow-auto">
      <h3 className="font-bold mb-2">{title}</h3>
      <table className="data-grid text-sm">
        <thead><tr><th>الحساب</th><th className="text-left">الرصيد</th></tr></thead>
        <tbody>
          {list(type).map((r) => (
            <tr key={r.id}><td>{r.account_code} — {r.account_name}</td><td className="text-left">{formatWesternNumber(r.closing)}</td></tr>
          ))}
        </tbody>
        <tfoot><tr><td>الإجمالي</td><td className="text-left">{formatWesternNumber(sum(type))}</td></tr></tfoot>
      </table>
    </div>
  );

  return (
    <div className="card p-3 flex flex-col gap-3">
      <div className="flex items-center gap-3 flex-wrap">
        <h3 className="font-bold">المركز المالي من دليل الحسابات (كل الحسابات)</h3>
        <button type="button" className="toolbar-btn primary" onClick={() => void load()}>{loading ? 'جاري التحميل...' : 'عرض'}</button>
        <span className="text-xs text-gray-500">يستخدم تاريخ «إلى» أعلاه إن وُجد.</span>
      </div>
      {rows && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="stat-card"><div className="stat-value">{formatWesternNumber(assets)}</div><div className="stat-label">الأصول</div></div>
            <div className="stat-card"><div className="stat-value">{formatWesternNumber(liabilities)}</div><div className="stat-label">الخصوم</div></div>
            <div className="stat-card"><div className="stat-value">{formatWesternNumber(equity + netIncome)}</div><div className="stat-label">حقوق الملكية (+ صافي النتيجة {formatWesternNumber(netIncome)})</div></div>
            <div className="stat-card"><div className="stat-value">{Math.abs(diff) < 0.02 ? 'متوازنة ✓' : `فارق ${formatWesternNumber(diff)}`}</div><div className="stat-label">الأصول = الخصوم + حقوق الملكية</div></div>
          </div>
          <div className="grid md:grid-cols-3 gap-3">
            <Block title="الأصول" type="asset" />
            <Block title="الخصوم" type="liability" />
            <Block title="حقوق الملكية" type="equity" />
          </div>
        </>
      )}
    </div>
  );
}

export default function BalanceSheet() {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<any>(null);
  const [branches, setBranches] = useState<Array<{ id: number; name: string }>>([]);
  const [filters, setFilters] = useState({ dateFrom: '', dateTo: '', branchId: '', currencyCode: 'USD' });

  const load = async () => {
    setLoading(true);
    try {
      const [report, branchRows] = await Promise.all([
        phase3FinanceGateway.accounting.balanceSheet({
          fromAt: filters.dateFrom ? `${filters.dateFrom}T00:00:00.000Z` : undefined,
          toAt: filters.dateTo ? `${filters.dateTo}T23:59:59.999Z` : undefined,
          branchId: filters.branchId || undefined,
          currencyCode: filters.currencyCode || undefined,
        }),
        phase15Gateway.branches.getAll().catch(() => []),
      ]);
      setData(report);
      setBranches(branchRows.map((b) => ({ id: b.id, name: b.name })));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'تعذر تحميل قائمة المركز المالي', 'error');
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  const sections = data?.sections ?? [];
  const summary = data?.summary ?? {};

  const csvRows: string[][] = [];
  sections.forEach((section: any) => {
    (section.lines ?? []).forEach((line: any) => {
      csvRows.push([section.label, line.label, String(line.amount ?? 0)]);
    });
    csvRows.push([section.label, 'إجمالي', String(section.total ?? 0)]);
  });

  return (
    <div className="h-full flex flex-col gap-3">
      <div>
        <h2 className="text-xl font-bold">قائمة المركز المالي</h2>
        <p className="text-sm text-gray-600">أصول (صناديق)، خصوم (ذمم)، ونتيجة الفترة — تشغيلية موثوقة من السيرفر.</p>
      </div>

      <div className="card p-2 grid grid-cols-2 md:grid-cols-6 gap-2">
        <input type="date" className="form-input" value={filters.dateFrom} onChange={(e) => setFilters((p) => ({ ...p, dateFrom: e.target.value }))} />
        <input type="date" className="form-input" value={filters.dateTo} onChange={(e) => setFilters((p) => ({ ...p, dateTo: e.target.value }))} />
        <select className="form-select" value={filters.branchId} onChange={(e) => setFilters((p) => ({ ...p, branchId: e.target.value }))}>
          <option value="">كل الفروع</option>
          {branches.map((b) => <option key={b.id} value={String(b.id)}>{b.name}</option>)}
        </select>
        <FinanceCurrencySelect
          value={filters.currencyCode}
          onChange={(currencyCode) => setFilters((p) => ({ ...p, currencyCode }))}
        />
        <button type="button" className="toolbar-btn primary" onClick={() => void load()}>تطبيق</button>
        <FinanceExportToolbar
          disabled={loading || sections.length === 0}
          csvFileName={`balance-sheet-${new Date().toISOString().split('T')[0]}.csv`}
          csvHeaders={['القسم', 'البند', 'المبلغ']}
          csvRows={csvRows}
          pdfTitle="قائمة المركز المالي"
          pdfFileName={`balance-sheet-${new Date().toISOString().split('T')[0]}.pdf`}
          documentType="balance_sheet"
          onBuildPrintHtml={() => buildBalanceSheetPrintHtml(data)}
          landscape={false}
        />
      </div>

      {summary.totalAssets !== undefined && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="stat-card"><div className="stat-value">{formatWesternNumber(summary.totalAssets)}</div><div className="stat-label">الأصول</div></div>
          <div className="stat-card"><div className="stat-value">{formatWesternNumber(summary.totalLiabilities)}</div><div className="stat-label">الخصوم</div></div>
          <div className="stat-card"><div className="stat-value">{formatWesternNumber(summary.totalEquity)}</div><div className="stat-label">حقوق الملكية / النتيجة</div></div>
          <div className="stat-card"><div className="stat-value">{summary.balanced ? 'متوازن' : 'فارق'}</div><div className="stat-label">التوازن</div></div>
        </div>
      )}

      <GlBalanceSheet dateTo={filters.dateTo} />

      <div className="grid md:grid-cols-3 gap-3 flex-1 min-h-0">
        {sections.map((section: any) => (
          <div key={section.id} className="card overflow-auto">
            <h3 className="font-bold mb-2">{section.label}</h3>
            <table className="data-grid text-sm">
              <thead><tr><th>البند</th><th className="text-left">المبلغ</th></tr></thead>
              <tbody>
                {(section.lines ?? []).map((line: any, idx: number) => (
                  <tr key={`${section.id}-${idx}`}><td>{line.label}</td><td className="text-left">{formatWesternNumber(line.amount)}</td></tr>
                ))}
              </tbody>
              <tfoot><tr><td>الإجمالي</td><td className="text-left">{formatWesternNumber(section.total)}</td></tr></tfoot>
            </table>
          </div>
        ))}
      </div>
    </div>
  );
}
