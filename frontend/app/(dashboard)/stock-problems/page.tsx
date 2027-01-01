"use client";

import Link from "next/link";
import { useAuth } from "@clerk/nextjs";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { getDevImpersonationHeaders } from "@/lib/impersonation";
import { useDisplaySettings } from "@/contexts/display-settings-context";

const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

type Summary = {
  health?: { bannerActive?: boolean; bannerReason?: string | null };
  unfulfillable?: Array<{
    sku: string;
    asin: string | null;
    title: string | null;
    imageUrl?: string | null;
    marketplaceId: string;
    unfulfillableQty: number;
    reason: string | null;
    stockCostAtRisk: number | null;
    resaleValueAtRisk: number | null;
  }>;
  researching?: Array<{ sku: string; title: string | null; marketplaceId: string; researchingQty: number }>;
  stranded?: Array<{ sku: string; title: string | null; marketplaceId: string; fulfillableQty: number; listingStatus: string | null }>;
  expired?: Array<{ sku: string; title: string | null; marketplaceId: string; expiredQty: number }>;
  lostDamaged?: Array<{ sku: string; title: string | null; marketplaceId: string; qty: number }>;
  inbound?: Array<{ shipmentId: string; sku: string; shipped: number; received: number; unsellable: number; status: string; late: boolean }>;
  returns?: Array<{ sku: string; quantity: number; disposition: string }>;
  aged?: Array<{ sku: string; approachingQty: number; agedQty: number }>;
  expiring?: Array<{ sku: string; expirationDate: string | null; availableQty: number }>;
};

export default function StockProblemsPage() {
  const { isSignedIn, getToken } = useAuth();
  const searchParams = useSearchParams();
  const devImpersonate = searchParams.get("impersonate");
  const { backgroundClass } = useDisplaySettings();
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!isSignedIn) return;
    setError(null);
    try {
      const token = await getToken({ template: "backend" });
      const url = new URL(`${BASE_URL}/api/stock-alerts/summary`);
      if (devImpersonate) url.searchParams.set("impersonate", devImpersonate);
      const res = await fetch(url.toString(), {
        headers: {
          Authorization: `Bearer ${token}`,
          ...getDevImpersonationHeaders(devImpersonate),
        },
      });
      if (!res.ok) {
        setError("Could not load stock problems.");
        return;
      }
      setData((await res.json()) as Summary);
    } catch {
      setError("Could not load stock problems.");
    }
  }, [isSignedIn, getToken, devImpersonate]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className={`min-h-screen ${backgroundClass} px-4 py-6 text-[var(--foreground)]`}>
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-xl font-semibold">Stock problems</h1>
          <Link href="/dashboard" className="text-sm underline">
            Back to dashboard
          </Link>
        </div>
        <p className="text-sm text-[var(--muted-foreground)]">
          Create a removal order or check reimbursement in Seller Central for unfulfillable,
          researching, lost, or damaged units.
        </p>
        {error ? <p className="text-sm text-red-600">{error}</p> : null}
        {data?.health?.bannerActive ? (
          <div className="rounded-xl border border-red-400 bg-red-50 px-4 py-3 text-sm text-red-800">
            {data.health.bannerReason}
          </div>
        ) : null}

        <section className="rounded-xl border border-[var(--surface-border)] p-4">
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wider">Unfulfillable</h2>
          {(data?.unfulfillable?.length ?? 0) === 0 ? (
            <p className="text-sm text-[var(--muted-foreground)]">No unfulfillable SKUs.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {data!.unfulfillable!.map((row) => (
                <li key={`${row.sku}-${row.marketplaceId}`} className="flex items-center gap-3">
                  <div className="h-12 w-12 shrink-0 overflow-hidden rounded-md bg-[var(--surface)] ring-1 ring-[var(--surface-border)]">
                    {row.imageUrl ? (
                      <img
                        src={row.imageUrl}
                        alt={row.title || row.sku}
                        className="h-full w-full object-contain"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center px-1 text-center text-[10px] leading-tight text-[var(--muted-foreground)]">
                        {row.sku}
                      </div>
                    )}
                  </div>
                  <div className="min-w-0">
                    <strong>{row.title || row.sku}</strong> ({row.sku}
                    {row.asin ? ` / ${row.asin}` : ""}) {row.marketplaceId}: {row.unfulfillableQty}{" "}
                    unfulfillable
                    {row.reason ? ` — ${row.reason}` : ""}
                    {row.stockCostAtRisk != null ? ` · cost £${row.stockCostAtRisk}` : ""}
                    {row.resaleValueAtRisk != null ? ` · resale £${row.resaleValueAtRisk}` : ""}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <ProblemList
          title="Researching"
          empty="No researching units."
          rows={(data?.researching ?? []).map(
            (r) => `${r.title || r.sku} (${r.sku}) ${r.marketplaceId}: ${r.researchingQty}`,
          )}
        />
        <ProblemList
          title="Inbound"
          empty="No late or short inbound lines."
          rows={(data?.inbound ?? []).map(
            (r) =>
              `${r.shipmentId} ${r.sku}: shipped ${r.shipped}, received ${r.received}${
                r.unsellable ? `, unsellable ${r.unsellable}` : ""
              } (${r.status}${r.late ? ", late" : ""})`,
          )}
        />
        <ProblemList
          title="Stranded or suppressed"
          empty="No stranded listings with fulfillable stock."
          rows={(data?.stranded ?? []).map(
            (r) => `${r.title || r.sku} (${r.sku}) ${r.marketplaceId}: ${r.fulfillableQty} fulfillable, ${r.listingStatus ?? "no offer"}`,
          )}
        />
        <ProblemList
          title="Unsellable returns"
          empty="No unsellable customer returns."
          rows={(data?.returns ?? []).map((r) => `${r.sku}: ${r.quantity} × ${r.disposition}`)}
        />
        <ProblemList
          title="Expiring / expired"
          empty="No expiring or expired stock."
          rows={[
            ...(data?.expiring ?? []).map(
              (r) => `${r.sku}: ${r.availableQty} unit(s) expire ${r.expirationDate?.slice(0, 10) ?? ""}`,
            ),
            ...(data?.expired ?? []).map((r) => `${r.sku} ${r.marketplaceId}: ${r.expiredQty} expired`),
          ]}
        />
        <ProblemList
          title="Lost or damaged"
          empty="No researching or warehouse-damaged units."
          rows={(data?.lostDamaged ?? []).map(
            (r) => `${r.title || r.sku} (${r.sku}) ${r.marketplaceId}: ${r.qty}`,
          )}
        />
        <ProblemList
          title="Aged inventory"
          empty="No aged inventory near the surcharge window."
          rows={(data?.aged ?? []).map(
            (r) => `${r.sku}: ${r.approachingQty} approaching 181 days, ${r.agedQty} already aged`,
          )}
        />
      </div>
    </div>
  );
}

function ProblemList({ title, empty, rows }: { title: string; empty: string; rows: string[] }) {
  return (
    <section className="rounded-xl border border-[var(--surface-border)] p-4">
      <h2 className="mb-2 text-sm font-semibold uppercase tracking-wider">{title}</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-[var(--muted-foreground)]">{empty}</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {rows.map((row) => (
            <li key={row}>{row}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
