import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { httpClient } from '../../lib/api/httpClient';
import { useToast } from '../../components/Toast';
import { formatWesternNumber } from '../../lib/format/westernDigits';
import { downloadCsv } from '../../lib/export/csvDownload';

interface AgingRow {
  partyType: 'agent' | 'customer';
  partyId: string;
  partyName: string;
  partyCode: string | null;
  netBalance: number;
  b0_7: number;
  b8_30: number;
  b31_60: number;
  b60Plus: number;
  overdue30Plus: number;
  lastPaymentDate: string | null;
}

interface AgingResponse {
  asOf: string;
  summary: {
    totalReceivables: number;
    b0_7: number;
    b8_30: number;
    b31_60: number;
    b60Plus: number;
    overdue30PlusCount: number;
  };
  rows: AgingRow[];
}

export default function AgingReport() {
  const { showToast } = useToast();
  const [partyType, setPartyType] = useState<'all' | 'agent' | 'customer'>('all');
  const [asOf, setAsOf] = useState(() => new Date().toISOString().slice(0, 10));
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AgingResponse | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ partyType, asOf });
      if (search.trim()) qs.set('search', search.trim());
      const res = await httpClient.get<AgingResponse>(`/finance/aging-report?${qs.toString()}`);
      setData(res);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'تعذر تحميل تقرير أعمار الذمم', 'error');
    } finally {
      setLoading(false);
    }
  }, [partyType, asOf, search, showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const exportCsv = () => {
    if (!data?.rows.length) return;
    downloadCsv(
      `aging-report-${asOf}.csv`,
      ['الطرف', 'النوع', 'الرصيد المستحق ($)', '0–7 أيام', '8–30 يوم', '31–60 يوم', 'أكثر من 60 يوم', 'آخر سداد'],
      data.rows.map((r) => [
        r.partyName,
        r.partyType === 'agent' ? 'وكيل' : 'عميل',
        r.netBalance,
        r.b0_7,
        r.b8_30,
        r.b31_60,
        r.b60Plus,
        r.lastPaymentDate ?? '—',
      ]),
    );
  };

  const s = data?.summary;

  return (
    <div className="h-full flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xl font-bold">⏳ أعمار الذمم والمتأخرين (FIFO)</h2>
          <p className="text-sm text-gray-600">
            يفرز ذمم الوكلاء والعملاء المستحقة بالدولار حسب عمر المديونية لتحديد المتأخرين بالسداد فوراً.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="toolbar-btn" onClick={exportCsv} disabled={!data?.rows.length}>
            تصدير CSV
          </button>
          <button type="button" className="toolbar-btn" onClick={() => window.print()}>
            طباعة
          </button>
        </div>
      </div>

      <div className="card p-3 grid grid-cols-2 md:grid-cols-5 gap-2 items-center">
        <select className="form-select" value={partyType} onChange={(e) => setPartyType(e.target.value as any)}>
          <option value="all">الكل (الوكلاء والعملاء)</option>
          <option value="agent">الوكلاء فقط</option>
          <option value="customer">العملاء فقط</option>
        </select>
        <input type="date" className="form-input" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        <input
          className="form-input md:col-span-2"
          placeholder="بحث بالاسم أو الكود..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button type="button" className="toolbar-btn primary" onClick={() => void load()} disabled={loading}>
          {loading ? 'جاري التحميل...' : 'تحديث'}
        </button>
      </div>

      {s && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <div className="stat-card">
            <div className="stat-value">${formatWesternNumber(s.totalReceivables)}</div>
            <div className="stat-label">إجمالي الذمم المدينة</div>
          </div>
          <div className="stat-card">
            <div className="stat-value text-green-700">${formatWesternNumber(s.b0_7)}</div>
            <div className="stat-label">0–7 أيام (حديث)</div>
          </div>
          <div className="stat-card">
            <div className="stat-value text-blue-700">${formatWesternNumber(s.b8_30)}</div>
            <div className="stat-label">8–30 يوم</div>
          </div>
          <div className="stat-card">
            <div className="stat-value text-amber-700">${formatWesternNumber(s.b31_60)}</div>
            <div className="stat-label">31–60 يوم (متأخر)</div>
          </div>
          <div className="stat-card">
            <div className="stat-value text-red-700">${formatWesternNumber(s.b60Plus)}</div>
            <div className="stat-label">أكثر من 60 يوم ({s.overdue30PlusCount} طرف متأخر)</div>
          </div>
        </div>
      )}

      <div className="card overflow-auto flex-1">
        <table className="data-grid text-sm">
          <thead>
            <tr>
              <th>الطرف</th>
              <th>النوع</th>
              <th className="text-left">الرصيد المستحق ($)</th>
              <th className="text-left">0–7 أيام</th>
              <th className="text-left">8–30 يوم</th>
              <th className="text-left">31–60 يوم</th>
              <th className="text-left">+60 يوم</th>
              <th>آخر سداد</th>
              <th>كشف</th>
            </tr>
          </thead>
          <tbody>
            {(data?.rows ?? []).map((r) => (
              <tr key={`${r.partyType}-${r.partyId}`} className={r.b60Plus > 0 ? 'bg-red-50/40' : ''}>
                <td className="font-semibold">
                  {r.partyName} {r.partyCode ? <span className="text-xs text-gray-500">({r.partyCode})</span> : null}
                </td>
                <td>{r.partyType === 'agent' ? 'وكيل' : 'عميل'}</td>
                <td className="text-left font-bold">${formatWesternNumber(r.netBalance)}</td>
                <td className="text-left text-green-700">${formatWesternNumber(r.b0_7)}</td>
                <td className="text-left text-blue-700">${formatWesternNumber(r.b8_30)}</td>
                <td className="text-left text-amber-700 font-semibold">${formatWesternNumber(r.b31_60)}</td>
                <td className="text-left text-red-700 font-bold">${formatWesternNumber(r.b60Plus)}</td>
                <td>{r.lastPaymentDate ?? '—'}</td>
                <td>
                  <Link
                    to={r.partyType === 'agent' ? `/finance/agent-settlement?agentId=${r.partyId}` : '/finance/statements'}
                    className="text-indigo-600 hover:underline text-xs font-semibold"
                  >
                    عرض الكشف
                  </Link>
                </td>
              </tr>
            ))}
            {!loading && !(data?.rows.length) && (
              <tr>
                <td colSpan={9} className="text-center p-6 text-gray-500">
                  لا توجد ذمم مدينة مستحقة حالياً.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
