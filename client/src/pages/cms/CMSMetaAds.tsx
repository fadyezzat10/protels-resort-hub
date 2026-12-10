import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import CMSLayout from "./CMSLayout";
import { BarChart3, MousePointerClick, Eye, Users, Wallet, RefreshCw, AlertCircle, Megaphone } from "lucide-react";

type MetaData = {
  configured: boolean;
  accountId?: string;
  accountName?: string;
  currency?: string;
  datePreset?: string;
  insights?: {
    spend: string;
    impressions: string;
    reach: string;
    clicks: string;
    ctr: string;
    cpc: string;
    cpm: string;
    frequency: string;
    actions: Array<{ action_type: string; value: string }>;
    cost_per_action_type: Array<{ action_type: string; value: string }>;
  };
  campaigns?: Array<{
    id: string;
    name: string;
    status: string;
    effective_status: string;
    objective?: string;
    insights?: {
      spend?: string;
      impressions?: string;
      reach?: string;
      clicks?: string;
      ctr?: string;
    };
  }>;
};

const periods = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "last_7d", label: "Last 7 days" },
  { value: "last_30d", label: "Last 30 days" },
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
];

const number = (value?: string | number) => {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const formatNumber = (value?: string | number) => number(value).toLocaleString();
const formatMoney = (value?: string | number, currency = "USD") =>
  new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 2 }).format(number(value));

function MetricCard({ title, value, note, icon: Icon }: { title: string; value: string; note: string; icon: typeof Wallet }) {
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
      <div className="flex items-center justify-between">
        <p className="text-sm text-gray-500">{title}</p>
        <span className="rounded-lg bg-brand-blue/5 p-2 text-brand-blue"><Icon className="h-5 w-5" /></span>
      </div>
      <p className="mt-3 text-2xl font-semibold text-gray-900">{value}</p>
      <p className="mt-1 text-xs text-gray-400">{note}</p>
    </div>
  );
}

export default function CMSMetaAds() {
  const [period, setPeriod] = useState("last_30d");
  const { data, isLoading, isFetching, error, refetch } = useQuery<MetaData>({
    queryKey: ["/api/cms/meta-ads", period],
    queryFn: async () => {
      const response = await fetch(`/api/cms/meta-ads?date_preset=${period}`, { credentials: "include" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.message || "Unable to load Meta Ads data");
      return payload;
    },
    retry: false,
    refetchInterval: 5 * 60 * 1000,
  });

  const insights = data?.insights;
  const currency = data?.currency || "USD";

  return (
    <CMSLayout>
      <div className="space-y-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <BarChart3 className="h-6 w-6 text-brand-blue" />
              <h1 className="text-2xl font-semibold text-brand-blue">Meta Ads Dashboard</h1>
            </div>
            <p className="mt-1 text-sm text-gray-500">Protels La Plage Resort · Advertising performance</p>
            {data?.accountName && <p className="mt-1 text-xs text-gray-400">{data.accountName} · {data.accountId}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select value={period} onChange={(event) => setPeriod(event.target.value)} className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm">
              {periods.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
            <button onClick={() => refetch()} disabled={isFetching} className="inline-flex items-center gap-2 rounded-lg bg-brand-blue px-4 py-2 text-sm font-medium text-white disabled:opacity-60">
              <RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`} /> Refresh
            </button>
          </div>
        </div>

        {isLoading && <div className="rounded-xl border bg-white p-10 text-center text-gray-500">Loading Meta Ads data…</div>}

        {error && (
          <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
            <div><p className="font-medium">Could not load advertising data</p><p className="mt-1 text-sm">{(error as Error).message}</p><p className="mt-2 text-xs">Check the server environment variables and confirm that the Meta token has ads_read access to this ad account.</p></div>
          </div>
        )}

        {data && !data.configured && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
            Meta Ads is not configured yet. Add META_ACCESS_TOKEN and META_AD_ACCOUNT_ID to the server environment, then restart the application.
          </div>
        )}

        {insights && (
          <>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <MetricCard title="Total Spend" value={formatMoney(insights.spend, currency)} note={periods.find((item) => item.value === period)?.label || period} icon={Wallet} />
              <MetricCard title="Impressions" value={formatNumber(insights.impressions)} note="Total ad impressions" icon={Eye} />
              <MetricCard title="Reach" value={formatNumber(insights.reach)} note="Accounts reached" icon={Users} />
              <MetricCard title="Clicks" value={formatNumber(insights.clicks)} note={`CTR: ${number(insights.ctr).toFixed(2)}%`} icon={MousePointerClick} />
              <MetricCard title="CTR" value={`${number(insights.ctr).toFixed(2)}%`} note="Click-through rate" icon={BarChart3} />
              <MetricCard title="Cost per Click" value={formatMoney(insights.cpc, currency)} note="Average CPC" icon={Wallet} />
              <MetricCard title="CPM" value={formatMoney(insights.cpm, currency)} note="Cost per 1,000 impressions" icon={Eye} />
              <MetricCard title="Frequency" value={number(insights.frequency).toFixed(2)} note="Average frequency" icon={Users} />
            </div>

            <section className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
              <div className="flex items-center gap-2 border-b border-gray-100 p-5">
                <Megaphone className="h-5 w-5 text-brand-blue" />
                <h2 className="font-semibold text-gray-900">Campaigns</h2>
                <span className="ml-auto text-xs text-gray-400">{data.campaigns?.length || 0} campaigns</span>
              </div>
              {data.campaigns?.length ? (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px] text-left text-sm">
                    <thead className="bg-gray-50 text-xs uppercase text-gray-500">
                      <tr><th className="px-5 py-3">Campaign</th><th className="px-5 py-3">Delivery</th><th className="px-5 py-3 text-right">Spend</th><th className="px-5 py-3 text-right">Impressions</th><th className="px-5 py-3 text-right">Reach</th><th className="px-5 py-3 text-right">Clicks</th><th className="px-5 py-3 text-right">CTR</th></tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {data.campaigns.map((campaign) => (
                        <tr key={campaign.id} className="hover:bg-gray-50">
                          <td className="max-w-[280px] px-5 py-4"><p className="truncate font-medium text-gray-900">{campaign.name}</p><p className="mt-1 text-xs text-gray-400">{campaign.objective || campaign.id}</p></td>
                          <td className="px-5 py-4"><span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs text-gray-700">{campaign.effective_status || campaign.status}</span></td>
                          <td className="px-5 py-4 text-right tabular-nums">{formatMoney(campaign.insights?.spend, currency)}</td>
                          <td className="px-5 py-4 text-right tabular-nums">{formatNumber(campaign.insights?.impressions)}</td>
                          <td className="px-5 py-4 text-right tabular-nums">{formatNumber(campaign.insights?.reach)}</td>
                          <td className="px-5 py-4 text-right tabular-nums">{formatNumber(campaign.insights?.clicks)}</td>
                          <td className="px-5 py-4 text-right tabular-nums">{number(campaign.insights?.ctr).toFixed(2)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <p className="p-8 text-center text-sm text-gray-500">No campaigns found for this account.</p>}
            </section>
            <p className="text-xs text-gray-400">Data is read directly from Meta Marketing API. Dashboard refreshes every 5 minutes. Reporting metrics may be affected by Meta attribution settings.</p>
          </>
        )}
      </div>
    </CMSLayout>
  );
}
