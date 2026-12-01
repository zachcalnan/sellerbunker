"use client";

import { SignedIn, SignedOut, useAuth } from "@clerk/nextjs";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { SignInButtonWithReturn } from "@/components/sign-in-button-with-return";
import { getDevImpersonationHeaders } from "@/lib/impersonation";

type UnshippedRow = {
  asin: string | null;
  sku: string | null;
  productName: string | null;
  catalogTitle: string | null;
  imageUrl: string | null;
  orderReference: string | null;
  supplier: string | null;
  inboundDate: string | null;
  dateReceived: string | null;
  daysAtPrep: number | null;
  qtyExpected: number;
  qtyReceived: number;
  qtyOnShipments: number;
  qtyUnshipped: number;
  checkInStatus: string | null;
  location: string | null;
  checkInTracking: string | null;
  notes: string | null;
  matchedShipmentIds: string[];
};

type NotCheckedInRow = {
  asin: string | null;
  sku: string | null;
  productName: string | null;
  orderReference: string | null;
  supplier: string | null;
  inboundDate: string | null;
  qtyExpected: number;
  discrepancies: string | null;
  damages: string | null;
  notes: string | null;
};

type Payload = {
  generatedAt: string;
  counts: {
    checkedInLots: number;
    checkedInUnits: number;
    unshippedLots: number;
    unshippedUnits: number;
  };
  unshipped: UnshippedRow[];
  notCheckedIn?: NotCheckedInRow[];
  unresolved: { sheetRow: number; productName: string | null; orderReference: string | null; reason: string }[];
};

type SortKey = "daysAtPrep" | "qtyUnshipped" | "productName" | "dateReceived" | "asin";

const baseUrl = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

function rowTone(days: number | null): string {
  if (days == null) return "";
  if (days > 14) return "bg-red-500/10";
  if (days > 7) return "bg-amber-500/10";
  return "";
}

export default function PrepCenterPage() {
  const { isSignedIn, getToken } = useAuth();
  const searchParams = useSearchParams();
  const devImpersonate = searchParams.get("impersonate");
  const [includeNotCheckedIn, setIncludeNotCheckedIn] = useState(false);
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>("daysAtPrep");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const load = useCallback(async () => {
    if (!isSignedIn) return;
    setLoading(true);
    setError(null);
    try {
      const token = await getToken({ template: "backend" });
      const url = new URL(`${baseUrl}/api/amazon/prep-center/unshipped`);
      if (includeNotCheckedIn) url.searchParams.set("includeNotCheckedIn", "true");
      const res = await fetch(url.toString(), {
        headers: {
          Authorization: `Bearer ${token}`,
          ...getDevImpersonationHeaders(devImpersonate),
        },
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Request failed (${res.status})`);
      }
      setData((await res.json()) as Payload);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load prep center stock");
    } finally {
      setLoading(false);
    }
  }, [isSignedIn, getToken, includeNotCheckedIn, devImpersonate]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => {
    const list = [...(data?.unshipped ?? [])];
    const dir = sortDir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (typeof av === "number" || typeof bv === "number") {
        return ((av as number | null) ?? -1) - ((bv as number | null) ?? -1);
      }
      return String(av ?? "").localeCompare(String(bv ?? ""));
    });
    if (dir < 0) list.reverse();
    return list;
  }, [data, sortKey, sortDir]);

  const oldest = useMemo(() => {
    const days = (data?.unshipped ?? [])
      .map((r) => r.daysAtPrep)
      .filter((d): d is number => d != null);
    return days.length ? Math.max(...days) : null;
  }, [data]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir(key === "productName" || key === "asin" ? "asc" : "desc");
    }
  };

  const th = (key: SortKey, label: string) => (
    <th className="px-3 py-2 text-left font-medium">
      <button type="button" className="hover:underline" onClick={() => toggleSort(key)}>
        {label}
        {sortKey === key ? (sortDir === "asc" ? " ↑" : " ↓") : ""}
      </button>
    </th>
  );

  return (
    <div className="flex flex-col gap-6 p-6">
      <SignedOut>
        <SignInButtonWithReturn>Sign in</SignInButtonWithReturn>
      </SignedOut>
      <SignedIn>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">Prep Center</h1>
            <p className="text-sm text-[var(--muted-foreground)]">
              Checked in at the prep centre and not yet on an FBA shipment.
            </p>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={includeNotCheckedIn}
              onChange={(e) => setIncludeNotCheckedIn(e.target.checked)}
            />
            Show items not checked in yet
          </label>
        </div>

        {error ? <p className="text-sm text-red-500">{error}</p> : null}
        {loading && !data ? <p className="text-sm text-[var(--muted-foreground)]">Loading…</p> : null}

        <div className="grid gap-3 sm:grid-cols-3">
          <Summary label="Units waiting at prep" value={data?.counts.unshippedUnits ?? "—"} />
          <Summary label="Lots waiting" value={data?.counts.unshippedLots ?? "—"} />
          <Summary label="Oldest item (days)" value={oldest ?? "—"} />
        </div>

        <div className="overflow-x-auto rounded-lg border border-[var(--surface-border)]">
          <table className="w-full min-w-[880px] text-sm">
            <thead className="bg-[var(--surface)] text-[var(--muted-foreground)]">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Product</th>
                {th("asin", "ASIN")}
                {th("daysAtPrep", "Days")}
                {th("qtyUnshipped", "Unshipped")}
                {th("dateReceived", "Received")}
                <th className="px-3 py-2 text-left font-medium">Location</th>
                <th className="px-3 py-2 text-left font-medium">Order</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.asin}-${r.orderReference}-${i}`} className={`border-t border-[var(--surface-border)] ${rowTone(r.daysAtPrep)}`}>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      {r.imageUrl ? (
                        <img src={r.imageUrl} alt="" className="h-10 w-10 rounded object-contain" />
                      ) : (
                        <div className="h-10 w-10 rounded bg-[var(--surface)]" />
                      )}
                      <div>
                        <div className="font-medium">{r.catalogTitle || r.productName || "—"}</div>
                        <div className="text-xs text-[var(--muted-foreground)]">
                          {r.sku || "—"}
                          {r.qtyOnShipments > 0 ? ` · ${r.qtyOnShipments} already on a shipment` : ""}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{r.asin || "—"}</td>
                  <td className="px-3 py-2 tabular-nums">{r.daysAtPrep ?? "—"}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {r.qtyUnshipped}
                    <span className="text-[var(--muted-foreground)]"> / {r.qtyReceived}</span>
                  </td>
                  <td className="px-3 py-2">{r.dateReceived || "—"}</td>
                  <td className="px-3 py-2">{r.location || "—"}</td>
                  <td className="px-3 py-2">
                    <div>{r.orderReference || "—"}</div>
                    <div className="text-xs text-[var(--muted-foreground)]">{r.supplier || ""}</div>
                  </td>
                </tr>
              ))}
              {!loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-[var(--muted-foreground)]">
                    Nothing waiting at prep.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>

        {includeNotCheckedIn && (data?.notCheckedIn?.length ?? 0) > 0 ? (
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-semibold">Not checked in yet</h2>
            <div className="overflow-x-auto rounded-lg border border-[var(--surface-border)]">
              <table className="w-full min-w-[720px] text-sm">
                <thead className="text-left text-[var(--muted-foreground)]">
                  <tr>
                    <th className="px-3 py-2">Product</th>
                    <th className="px-3 py-2">ASIN</th>
                    <th className="px-3 py-2">Qty</th>
                    <th className="px-3 py-2">Inbound</th>
                    <th className="px-3 py-2">Discrepancies</th>
                  </tr>
                </thead>
                <tbody>
                  {data?.notCheckedIn?.map((r, i) => (
                    <tr key={`${r.orderReference}-${i}`} className="border-t border-[var(--surface-border)]">
                      <td className="px-3 py-2">{r.productName || "—"}</td>
                      <td className="px-3 py-2 font-mono text-xs">{r.asin || "—"}</td>
                      <td className="px-3 py-2">{r.qtyExpected}</td>
                      <td className="px-3 py-2">{r.inboundDate || "—"}</td>
                      <td className="px-3 py-2">{r.discrepancies || r.damages || r.notes || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        {(data?.unresolved.length ?? 0) > 0 ? (
          <p className="text-xs text-[var(--muted-foreground)]">
            {data?.unresolved.length} inbound row(s) have no ASIN or SKU and were left unmatched.
          </p>
        ) : null}
      </SignedIn>
    </div>
  );
}

function Summary({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-lg border border-[var(--surface-border)] bg-[var(--surface)] px-4 py-3">
      <div className="text-xs text-[var(--muted-foreground)]">{label}</div>
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}
