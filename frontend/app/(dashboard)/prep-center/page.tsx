"use client";

import { SignedIn, SignedOut, useAuth } from "@clerk/nextjs";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { SignInButtonWithReturn } from "@/components/sign-in-button-with-return";
import { getDevImpersonationHeaders } from "@/lib/impersonation";

type LotStage = "not_arrived" | "at_prep" | "added_to_shipment" | "closed";

type LotRow = {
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
  qtyAddedToShipment?: number;
  qtyUnshipped: number;
  checkInStatus: string | null;
  location: string | null;
  notes: string | null;
  stage: LotStage;
  discrepancies: string | null;
  damages: string | null;
};

type Payload = {
  generatedAt: string;
  counts: {
    checkedInLots: number;
    checkedInUnits: number;
    unshippedLots: number;
    unshippedUnits: number;
  };
  unshipped: LotRow[];
  lots?: LotRow[];
  unresolved: { sheetRow: number; productName: string | null; orderReference: string | null; reason: string }[];
};

type SortKey = "daysAtPrep" | "qtyUnshipped" | "productName" | "dateReceived" | "asin";
type FilterKey = "not_arrived" | "at_prep" | "added_to_shipment" | "closed" | "all";

const baseUrl = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

function rowTone(row: LotRow): string {
  if (row.stage === "closed") return "text-[var(--muted-foreground)]";
  if (row.daysAtPrep == null) return "";
  if (row.stage === "not_arrived") {
    return row.daysAtPrep > 14 ? "bg-red-500/10" : "";
  }
  if ((row.stage === "at_prep" || row.stage === "added_to_shipment") && row.daysAtPrep > 5) {
    return "bg-red-500/10";
  }
  return "";
}

export default function PrepCenterPage() {
  const { isSignedIn, getToken } = useAuth();
  const searchParams = useSearchParams();
  const devImpersonate = searchParams.get("impersonate");
  const [filter, setFilter] = useState<FilterKey>("all");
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
      url.searchParams.set("includeNotCheckedIn", "true");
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
  }, [isSignedIn, getToken, devImpersonate]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => {
    const source = data?.lots?.length ? data.lots : (data?.unshipped ?? []);
    const list = source.filter((r) => {
      if (filter === "all") return true;
      if (filter === "not_arrived") return r.stage === "not_arrived";
      if (filter === "at_prep") return r.stage === "at_prep";
      if (filter === "added_to_shipment") return r.stage === "added_to_shipment";
      if (filter === "closed") return r.stage === "closed";
      return true;
    });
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
  }, [data, sortKey, sortDir, filter]);

  const stageUnits = useMemo(() => {
    const lots = data?.lots ?? [];
    const sum = (stage: LotRow["stage"], pick: (row: LotRow) => number) =>
      lots.filter((row) => row.stage === stage).reduce((total, row) => total + pick(row), 0);
    const notArrived = sum("not_arrived", (row) => Math.max(0, row.qtyExpected || 0));
    const atPrep = sum("at_prep", (row) => Math.max(0, row.qtyUnshipped || 0));
    const added = sum("added_to_shipment", (row) => Math.max(0, row.qtyUnshipped || 0));
    const sent = sum("closed", (row) => Math.max(0, row.qtyReceived || row.qtyOnShipments || 0));
    return {
      not_arrived: notArrived,
      at_prep: atPrep,
      added_to_shipment: added,
      closed: sent,
      all: notArrived + atPrep + added + sent,
    };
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
    <div className="flex flex-col gap-4 p-3 sm:gap-6 sm:p-6">
      <SignedOut>
        <SignInButtonWithReturn>Sign in</SignInButtonWithReturn>
      </SignedOut>
      <SignedIn>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">Prep Center</h1>
            <p className="text-sm text-[var(--muted-foreground)]">
              Click a tile to filter that stage. Sent means the units are on an FBA shipment.
            </p>
          </div>
        </div>

        {error ? <p className="text-sm text-red-500">{error}</p> : null}
        {loading && !data ? <p className="text-sm text-[var(--muted-foreground)]">Loading…</p> : null}

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <Summary label="Units not arrived" value={data ? stageUnits.not_arrived : "—"} active={filter === "not_arrived"} onClick={() => setFilter("not_arrived")} />
          <Summary label="Units waiting at prep" value={data ? stageUnits.at_prep : "—"} active={filter === "at_prep"} onClick={() => setFilter("at_prep")} />
          <Summary label="Units added to shipment" value={data ? stageUnits.added_to_shipment : "—"} active={filter === "added_to_shipment"} onClick={() => setFilter("added_to_shipment")} />
          <Summary label="Units sent" value={data ? stageUnits.closed : "—"} active={filter === "closed"} onClick={() => setFilter("closed")} />
          <Summary label="All" value={data ? stageUnits.all : "—"} active={filter === "all"} onClick={() => setFilter("all")} />
        </div>

        <div className="flex flex-col gap-3 md:hidden">
          {rows.map((r, i) => (
            <article
              key={`m-${r.asin}-${r.orderReference}-${i}`}
              className={`rounded-lg border border-[var(--surface-border)] p-3 ${rowTone(r)}`}
            >
              <div className="flex items-start gap-3">
                {r.imageUrl ? (
                  <img src={r.imageUrl} alt="" className="h-12 w-12 shrink-0 rounded object-contain" />
                ) : (
                  <div className="h-12 w-12 shrink-0 rounded bg-[var(--surface)]" />
                )}
                <div className="min-w-0">
                  <div className="font-medium leading-snug">{r.catalogTitle || r.productName || "—"}</div>
                  <div className="mt-0.5 font-mono text-xs text-[var(--muted-foreground)]">{r.asin || "—"}</div>
                  <div className="text-xs text-[var(--muted-foreground)]">{r.sku || "—"}</div>
                </div>
              </div>
              <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
                <UnitStat label="Checked in" value={`${r.qtyReceived}/${r.qtyExpected || r.qtyReceived}`} />
                <UnitStat
                  label="Added"
                  value={r.stage === "not_arrived" ? "—" : `${r.qtyAddedToShipment ?? 0}/${r.qtyReceived}`}
                />
                <UnitStat
                  label="On FBA"
                  value={r.stage === "not_arrived" ? "—" : `${r.qtyOnShipments}/${r.qtyReceived}`}
                />
              </dl>
              <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--muted-foreground)]">
                <span className="font-medium text-[var(--foreground)]">{stageLabel(r.stage)}</span>
                <span>{r.orderReference || "No order ref"}</span>
                <span>{r.dateReceived ? `Checked in ${r.dateReceived}` : "Not checked in"}</span>
                {r.stage !== "closed" && r.daysAtPrep != null ? <span>{r.daysAtPrep} days</span> : null}
                {r.location ? <span>Loc {r.location}</span> : null}
              </div>
            </article>
          ))}
          {!loading && rows.length === 0 ? (
            <p className="text-sm text-[var(--muted-foreground)]">Nothing in this filter.</p>
          ) : null}
        </div>

        <div className="hidden overflow-x-auto rounded-lg border border-[var(--surface-border)] md:block">
          <table className="w-full min-w-[880px] text-sm">
            <thead className="bg-[var(--surface)] text-[var(--muted-foreground)]">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Product</th>
                {th("asin", "ASIN")}
                <th className="px-3 py-2 text-left font-medium">Order</th>
                <th className="px-3 py-2 text-left font-medium">Checked in</th>
                {th("dateReceived", "Checked in on")}
                <th className="px-3 py-2 text-left font-medium">Added to shipment</th>
                <th className="px-3 py-2 text-left font-medium">On FBA shipment</th>
                <th className="px-3 py-2 text-left font-medium">Status</th>
                {th("daysAtPrep", "Days")}
                <th className="px-3 py-2 text-left font-medium">Location</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.asin}-${r.orderReference}-${i}`} className={`border-t border-[var(--surface-border)] ${rowTone(r)}`}>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      {r.imageUrl ? (
                        <img src={r.imageUrl} alt="" className="h-10 w-10 rounded object-contain" />
                      ) : (
                        <div className="h-10 w-10 rounded bg-[var(--surface)]" />
                      )}
                      <div>
                        <div className="font-medium">{r.catalogTitle || r.productName || "—"}</div>
                        <div className="text-xs text-[var(--muted-foreground)]">{r.sku || "—"}</div>
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{r.asin || "—"}</td>
                  <td className="px-3 py-2">
                    <div>{r.orderReference || "—"}</div>
                    <div className="text-xs text-[var(--muted-foreground)]">{r.supplier || ""}</div>
                  </td>
                  <td className="px-3 py-2 tabular-nums">{r.qtyReceived}/{r.qtyExpected || r.qtyReceived}</td>
                  <td className="px-3 py-2">{r.dateReceived || "—"}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {r.stage === "not_arrived" ? "—" : `${r.qtyAddedToShipment ?? 0}/${r.qtyReceived}`}
                  </td>
                  <td className="px-3 py-2 tabular-nums">
                    {r.stage === "not_arrived" ? "—" : `${r.qtyOnShipments}/${r.qtyReceived}`}
                  </td>
                  <td className="px-3 py-2">{stageLabel(r.stage)}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {r.stage === "closed" ? "—" : (r.daysAtPrep ?? "—")}
                  </td>
                  <td className="px-3 py-2">{r.location || "—"}</td>
                </tr>
              ))}
              {!loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-3 py-6 text-[var(--muted-foreground)]">
                    Nothing in this filter.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>

        {(data?.unresolved.length ?? 0) > 0 ? (
          <p className="text-xs text-[var(--muted-foreground)]">
            {data?.unresolved.length} inbound row(s) have no ASIN or SKU and were left unmatched.
          </p>
        ) : null}
      </SignedIn>
    </div>
  );
}

function stageLabel(stage: LotStage): string {
  if (stage === "closed") return "Sent";
  if (stage === "not_arrived") return "Not arrived";
  if (stage === "added_to_shipment") return "Added to shipment";
  return "At prep";
}

function UnitStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-[var(--surface)] px-2 py-2">
      <dt className="text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">{label}</dt>
      <dd className="text-base font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function Summary({
  label,
  value,
  active,
  onClick,
}: {
  label: string;
  value: number | string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-lg border px-4 py-3 text-left ${
        active
          ? "border-sb-accent bg-sb-accent text-black"
          : "border-[var(--surface-border)] bg-[var(--surface)]"
      }`}
    >
      <div className={`text-xs ${active ? "text-black/70" : "text-[var(--muted-foreground)]"}`}>{label}</div>
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
    </button>
  );
}
