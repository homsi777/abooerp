import { useState } from 'react';
import { phase3FinanceGateway } from '../../lib/api/phase3FinanceGateway';
import { phase15Gateway } from '../../lib/api/phase15Gateway';
import { useToast } from '../../components/Toast';
import FinanceExportToolbar from '../../components/finance/FinanceExportToolbar';
import FinanceCurrencySelect from '../../components/finance/FinanceCurrencySelect';
import {
  financeAccountCodeLabel,
  financeAccountSectionLabel,
} from '../../lib/finance/financeArabicLabels';
import { formatWesternNumber } from '../../lib/format/westernDigits';
import { buildTrialBalancePrintHtml } from '../../lib/export/financialStatementPrint';

export default function TrialBalance() {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<any>(null);
  const [previewCashbox, setPreviewCashbox] = useState<{ id: string; name: string } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewRows, setPreviewRows] = useState<any[]>([]);

  const openCashboxPreview = async (cashboxId: string, name: string) => {
    setPreviewCashbox({ id: cashboxId, name });
    setPreviewLoading(true);
    try {
      const stmt = await phase3FinanceGateway.cashbox.getStatement(cashboxId, {
        dateFrom: filters.dateFrom ? `${filters.dateFrom}T00:00:00.000Z` : undefined,
        dateTo: filters.dateTo ? `${filters.dateTo}T23:59:59.999Z` : undefined,
      });
      setPreviewRows(stmt?.transactions ?? []);
    } catch {
      showToast('تعذر تحميل حركات الصندوق', 'error');
      setPreviewRows([]);
    } finally {
      setPreviewLoading(false);
    }
  };
  const [branches, setBranches] = useState<Array<{ id: number; name: string }>>([]);
  const [filters, setFilters] = useState({
    dateFrom: '',
    dateTo: '',
    branchId: '',
    currencyCode: 'USD',
  });

  const load = async () => {
    setLoading(true);
    try {
      const [report, branchRows] = await Promise.all([
        phase3FinanceGateway.accounting.trialBalance({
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
      showToast(e instanceof Error ? e.message : 'تعذر تحميل ميزان المراجعة', 'error');
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  const rows = data?.rows ?? [];
  const totals = data?.totals ?? {};

  return (
    <div className="h-full flex flex-col gap-3">
      <div>
        <h2 className="text-xl font-bold">ميزان المراجعة</h2>
        <p className="text-sm text-gray-600">تجميع تشغيلي من الصناديق، ذمم الأطراف، إيرادات الشحن، والمصاريف.</p>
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
          disabled={loading || rows.length === 0}
          csvFileName={`trial-balance-${new Date().toISOString().split('T')[0]}.csv`}
          csvHeaders={['الكود', 'الحساب', 'القسم', 'مدين', 'دائن', 'صافي']}
          csvRows={rows.map((r: any) => [
            financeAccountCodeLabel(r.accountCode),
            r.accountName,
            financeAccountSectionLabel(r.section),
            r.debit,
            r.credit,
            r.netDebit,
          ])}
          pdfTitle="ميزان المراجعة"
          pdfFileName={`trial-balance-${new Date().toISOString().split('T')[0]}.pdf`}
          documentType="trial_balance"
          onBuildPrintHtml={() => buildTrialBalancePrintHtml(data)}
          landscape
        />
      </div>

      {data?.notes?.length ? (
        <div className="text-xs text-gray-600 space-y-1">
          {(data.notes as string[]).map((note) => <p key={note}>{note}</p>)}
        </div>
      ) : null}

      <div className="card overflow-auto flex-1">
        {loading ? <p className="p-4 text-gray-500">جاري التحميل...</p> : null}
        <table className="data-grid">
          <thead>
            <tr>
              <th>الكود</th><th>الحساب</th><th>القسم</th>
              <th className="text-left">مدين</th><th className="text-left">دائن</th><th className="text-left">صافي</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row: any) => (
              <tr
                key={row.accountCode}
                className={row.cashboxId ? 'cursor-pointer hover:bg-blue-50/70' : ''}
                onClick={() => row.cashboxId && void openCashboxPreview(row.cashboxId, row.accountName)}
                title={row.cashboxId ? 'اضغط لمعاينة السندات المقبوضة والمدفوعة لهذا الصندوق' : undefined}
              >
                <td>{financeAccountCodeLabel(row.accountCode)}</td>
                <td className={row.cashboxId ? 'text-blue-700 font-semibold underline decoration-dotted' : ''}>
                  {row.accountName}
                </td>
                <td>{financeAccountSectionLabel(row.section)}</td>
                <td className="text-left">{formatWesternNumber(row.debit)}</td>
                <td className="text-left">{formatWesternNumber(row.credit)}</td>
                <td className="text-left">{formatWesternNumber(row.netDebit)}</td>
              </tr>
            ))}
            {!loading && rows.length === 0 && <tr><td colSpan={6} className="text-center p-6 text-gray-500">لا بيانات — طبّق الفلاتر واضغط تطبيق.</td></tr>}
          </tbody>
          {rows.length > 0 && (
            <tfoot>
              <tr>
                <td colSpan={3}>الإجمالي</td>
                <td className="text-left">{formatWesternNumber(totals.totalDebit ?? 0)}</td>
                <td className="text-left">{formatWesternNumber(totals.totalCredit ?? 0)}</td>
                <td className="text-left">{formatWesternNumber(totals.difference ?? 0)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {previewCashbox && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setPreviewCashbox(null)}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-3xl max-h-[85vh] overflow-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between p-4 border-b">
              <h3 className="font-bold text-lg">معاينة سندات وحركات: {previewCashbox.name}</h3>
              <button type="button" onClick={() => setPreviewCashbox(null)} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
            </div>
            <div className="p-4">
              {previewLoading ? (
                <p className="text-center text-gray-500 py-6">جاري تحميل الحركات...</p>
              ) : previewRows.length === 0 ? (
                <p className="text-center text-gray-500 py-6">لا توجد سندات مقبوضة أو مدفوعة في هذه الفترة.</p>
              ) : (
                <table className="data-grid text-xs">
                  <thead>
                    <tr>
                      <th>التاريخ</th><th>النوع</th><th>رقم السند</th><th>المبلغ</th><th>العملة</th><th>البيان</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previewRows.map((tx: any) => (
                      <tr key={tx.id}>
                        <td>{String(tx.created_at ?? '').slice(0, 10)}</td>
                        <td className={tx.transaction_type === 'inflow' ? 'text-green-700 font-bold' : 'text-red-700 font-bold'}>
                          {tx.transaction_type === 'inflow' ? 'قبض (وارد)' : 'دفع (صادر)'}
                        </td>
                        <td className="font-mono">{tx.voucher_no ?? tx.source_voucher_type ?? '—'}</td>
                        <td className="text-left font-semibold">{formatWesternNumber(tx.original_amount)}</td>
                        <td>{tx.original_currency}</td>
                        <td>{tx.notes ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
