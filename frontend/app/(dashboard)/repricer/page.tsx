"use client";

import { SignInButton, useAuth } from "@clerk/nextjs";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useMarketplace } from "@/contexts/marketplace-context";
import { sellerAmpSasLookupUrl } from "@/lib/selleramp";

type SummaryFocus = "buyBox" | "lowestOffer" | "onMinimum" | "waitingForBounce";

type RunSummary = {
  asins: number;
  buyBox: number;
  lowestOffer: number;
  onMinimum: number;
  waitingForBounce: number;
  raised: number;
  cut: number;
  held: number;
  buyBoxAsins?: string[];
  lowestOfferAsins?: string[];
  onMinimumAsins?: string[];
  waitingForBounceAsins?: string[];
  waitingForBouncePrices?: Array<{
    productId: string;
    asin: string;
    myPrice: number;
    bestPrice: number;
  }>;
};

type CandidateSku = {
  productId: string;
  sku: string;
  asin: string | null;
  title: string | null;
  imageUrl: string | null;
  totalQty: number;
  /** Fulfillable / sellable quantity when synced from Amazon */
  availableQty?: number;
  inboundQty?: number;
  reservedQty?: number;
  issueQty?: number;
  /** Latest repricer pass had our price on the buy box. */
  ownsBuyBox?: boolean;
  lastDecision?: string | null;
  activeUnits30d: number;
  currentListedPrice: number | null;
  currentListedPriceUpdatedAt: string | null;
  costOfGoods?: number | null;
  /** Same basis as Orders (Finances-preferred + split estimates); prefer over rollup. */
  amazonFeePerUnit?: number | null;
  /** Legacy Product Fees API rollup from DB (diagnostic). */
  estimatedAmazonFeeRollup?: number | null;
  estimatedAmazonFeePerUnit?: number | null;
  expectedProfit?: number | null;
  expectedRoiPct?: number | null;
  expectedFeePerUnit?: number | null;
  expectedCogsPerUnit?: number | null;
};

type SelectedSku = {
  productId: string;
  sku: string;
  asin: string | null;
  title: string | null;
  imageUrl: string | null;
  ruleSetId?: string | null;
  ruleSetName?: string | null;
  minListPrice?: number | null;
  maxListPrice?: number | null;
  stayHigh?: boolean;
};

type RuleForm = {
  label: string;
  /** buy_box = featured buy box price; best_offer = lowest competitive offer from pricing API */
  priceReference: "buy_box" | "best_offer" | "next_best_offer";
  minProfit: string;
  /** Optional listing-currency floor (combined with profit/ROI bounds). */
  minListPrice: string;
  /** Optional listing-currency ceiling. */
  maxListPrice: string;
  maxProfit: string;
  minRoiPct: string;
  maxRoiPct: string;
  durationDays: string;
  strategy: string;
  beatType: string;
  beatValue: string;
  ignoreAmazon: boolean;
  ignoreFbm: boolean;
  ignoreSellerViewsEnabled: boolean;
  ignoreSellerViewsBelow: string;
  ignoreSellerIds: string;
  minSellerFeedbackPct: string;
  cooldownMinutes: string;
  smartDelayEnabled: boolean;
};

type RulePresetApi = {
  id: string;
  name: string;
  isActive: boolean;
  chainAfterDays: number | null;
  followUpRuleSetId: string | null;
  rule1: Record<string, unknown>;
  rule2: Record<string, unknown>;
  assignedSkuCount?: number;
};

const CANDIDATE_PAGE_SIZE = 25;

/** `??` does not treat "" as missing — empty env breaks fetch URLs (hits Next, not Nest). */
function publicApiBaseUrl(): string {
  const t =
    (typeof process !== "undefined"
      ? process.env.NEXT_PUBLIC_API_URL
      : undefined) ?? "";
  const s = String(t).trim();
  return s || "http://localhost:3001";
}

/**
 * What people actually read in the log table. Raw API strings stay in `title` on hover.
 */
function displayRepricerLogMessage(raw: string): string {
  const t = raw.trim();

  if (t === "Leaving price unchanged." || t.startsWith("No change:")) {
    return "No change — your price still fits the rules.";
  }
  if (
    t.startsWith("Skipped: no buy box on listing; leaving price unchanged.")
  ) {
    return "No buy box on the listing — price left as is.";
  }
  if (t.startsWith("Skipped: missing COGS")) {
    return "Skipped — add cost of goods to use profit/ROI rules.";
  }
  if (t.startsWith("Skipped: bounds invalid")) {
    return "Skipped — min and max price bounds conflict.";
  }
  if (t.startsWith("Skipped: missing current listed price")) {
    return "Skipped — no listing price on file for this SKU.";
  }
  if (t.startsWith("Skipped: no pricing rule assigned")) {
    return "Skipped — pick a rule preset and apply it to this SKU.";
  }

  const amazon =
    /^Amazon listing price updated (\d+(?:\.\d+)?) → (\d+(?:\.\d+)?) \(([^)]+)\)\.?$/.exec(
      t,
    );
  if (amazon) {
    return `Amazon listing updated: ${amazon[1]} → ${amazon[2]}.`;
  }

  const dry =
    /^DRY-RUN: would update price from (\d+(?:\.\d+)?) → (\d+(?:\.\d+)?) \(([^)]+)\)\.?$/.exec(
      t,
    );
  if (dry) {
    return `Dry run — would move price to ${dry[2]} (currently ${dry[1]}).`;
  }

  if (
    t.startsWith("LIVE: missing Amazon credentials") ||
    t.startsWith("LIVE: missing Amazon")
  ) {
    return "Could not update Amazon — credentials or seller ID missing.";
  }
  if (t.startsWith("LIVE: Amazon price update failed:")) {
    const rest = t.replace(/^LIVE: Amazon price update failed:\s*/i, "").trim();
    const short = rest.length > 100 ? `${rest.slice(0, 100)}…` : rest;
    return `Amazon price update failed: ${short}`;
  }

  if (
    t.includes("change happened outside this repricer") ||
    t.includes("Listing price in app is")
  ) {
    return "Price changed outside this repricer (sync, manual edit, or another tool).";
  }

  return t;
}

function repricerEventLabel(log: {
  kind: string;
  message: string;
  context?: unknown;
}): string {
  const ctx =
    log.context && typeof log.context === "object"
      ? (log.context as Record<string, unknown>)
      : null;
  const msg = String(log.message ?? "").trim();

  if (msg.startsWith("Skipped: missing COGS")) return "Missing COGS";
  if (msg.startsWith("Skipped: missing current listed price")) return "Missing price";
  if (msg.startsWith("Skipped: bounds invalid")) return "Bad bounds";
  if (msg.startsWith("Skipped: no buy box")) return "No buy box";
  if (msg.startsWith("Skipped: no pricing rule assigned")) return "No rule";
  if (msg.startsWith("LIVE: Amazon price update failed")) return "Amazon update failed";
  if (msg.startsWith("LIVE: missing Amazon credentials")) return "Missing Amazon creds";

  const strat = typeof ctx?.["strategy"] === "string" ? String(ctx["strategy"]).trim() : "";
  const refLabel = ctx?.["priceReference"] === "best_offer" ? "lowest offer" : "buy box";
  const refPriceRaw = ctx?.["refPrice"];
  const refPrice =
    typeof refPriceRaw === "number" && Number.isFinite(refPriceRaw) ? Number(refPriceRaw) : null;
  const bounds =
    ctx && typeof ctx["bounds"] === "object" && ctx["bounds"] != null
      ? (ctx["bounds"] as Record<string, unknown>)
      : null;
  const minPriceRaw = bounds?.["minPrice"];
  const maxPriceRaw = bounds?.["maxPrice"];
  const minP =
    typeof minPriceRaw === "number" && Number.isFinite(minPriceRaw) ? Number(minPriceRaw) : null;
  const maxP =
    typeof maxPriceRaw === "number" && Number.isFinite(maxPriceRaw) ? Number(maxPriceRaw) : null;

  const prettyStrat =
    strat === "match_buy_box"
      ? `Match ${refLabel}`
      : strat === "beat_buy_box"
        ? `Beat ${refLabel}`
        : strat === "stay_above_buy_box"
          ? `Stay above ${refLabel}`
          : strat === "no_buy_box"
            ? "Bounds only"
            : strat
              ? strat
              : "Bounds only";

  const bits: string[] = [prettyStrat];
  if (refPrice != null) bits.push(`ref ${refPrice.toFixed(2)}`);
  if (minP != null || maxP != null) {
    const b = `${minP != null ? minP.toFixed(2) : "—"}–${maxP != null ? maxP.toFixed(2) : "—"}`;
    bits.push(`bounds ${b}`);
  }

  if (log.kind === "error") return bits.join(" · ");
  return bits.join(" · ");
}

function logRowImpliesFlatPriceForDisplay(raw: string): boolean {
  const d = displayRepricerLogMessage(raw);
  return (
    d.startsWith("No change") ||
    d.startsWith("No buy box") ||
    raw.includes("Leaving price unchanged") ||
    raw.startsWith("No change:") ||
    raw.includes("Skipped: no buy box on listing")
  );
}

function parseRoiPctFromRepricerLogMessage(message: string): number | null {
  const m = String(message ?? "");
  // Repricer writes "... • roi≈5.1%." but some builds/logs may use roi= / roi: / roi~.
  const match =
    /roi(?:≈|=|:|~)\s*([0-9]+(?:\.[0-9]+)?)%/i.exec(m) ??
    /roi\s*([0-9]+(?:\.[0-9]+)?)%/i.exec(m);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
}

/** Rows the repricer writes every tick when nothing meaningful happened — hide from the activity feed. */
function isRepricerLogNoise(message: string, kind: string): boolean {
  if (kind === "error") return false;
  const m = message.trim();
  if (
    m === "Leaving price unchanged." ||
    m.startsWith("Leaving price unchanged")
  )
    return true;
  if (m.startsWith("No change:")) return true;
  if (m.startsWith("Skipped: no buy box on listing; leaving price unchanged"))
    return true;
  return false;
}

function localeForListingCurrency(currency: string): string {
  switch (currency) {
    case "GBP":
      return "en-GB";
    case "EUR":
      return "de-DE";
    case "CAD":
      return "en-CA";
    case "AUD":
      return "en-AU";
    case "USD":
    default:
      return "en-US";
  }
}

function clampNum(v: unknown): number | null {
  const n = v === "" || v == null ? null : Number(v);
  if (n == null) return null;
  return Number.isFinite(n) ? n : null;
}

function defaultRule(partial?: Partial<RuleForm>): RuleForm {
  return {
    label: "",
    priceReference: "buy_box",
    minProfit: "",
    minListPrice: "",
    maxListPrice: "",
    maxProfit: "",
    minRoiPct: "",
    maxRoiPct: "",
    durationDays: "7",
    strategy: "",
    beatType: "amount",
    beatValue: "0.10",
    ignoreAmazon: true,
    ignoreFbm: false,
    ignoreSellerViewsEnabled: false,
    ignoreSellerViewsBelow: "",
    ignoreSellerIds: "",
    minSellerFeedbackPct: "",
    cooldownMinutes: "20",
    smartDelayEnabled: true,
    ...partial,
  };
}

function durationDaysFromEndsAt(endsAt: string | null | undefined): string {
  if (!endsAt) return "7";
  const end = new Date(endsAt).getTime();
  if (Number.isNaN(end)) return "7";
  const d = Math.ceil((end - Date.now()) / (24 * 60 * 60 * 1000));
  return String(Math.max(1, d));
}

function mapApiRuleToForm(
  r: Record<string, unknown> | undefined,
  fallbackStrategy: string,
): RuleForm {
  if (!r || typeof r !== "object")
    return defaultRule({ strategy: fallbackStrategy });
  const rawStrat = typeof r.strategy === "string" ? r.strategy.trim() : "";
  return defaultRule({
    label: typeof r.label === "string" ? r.label : "",
    priceReference:
      typeof r.priceReference === "string" &&
      r.priceReference.trim().toLowerCase() === "best_offer"
        ? "best_offer"
        : typeof r.priceReference === "string" &&
            r.priceReference.trim().toLowerCase() === "next_best_offer"
          ? "next_best_offer"
        : "buy_box",
    minProfit: r.minProfit != null ? String(r.minProfit) : "",
    minListPrice: r.minListPrice != null ? String(r.minListPrice) : "",
    maxListPrice: r.maxListPrice != null ? String(r.maxListPrice) : "",
    maxProfit: r.maxProfit != null ? String(r.maxProfit) : "",
    minRoiPct: r.minRoiPct != null ? String(r.minRoiPct) : "",
    maxRoiPct: r.maxRoiPct != null ? String(r.maxRoiPct) : "",
    durationDays: durationDaysFromEndsAt(r.endsAt as string | null),
    strategy: rawStrat || fallbackStrategy,
    beatType:
      typeof r.beatType === "string" && r.beatType ? r.beatType : "amount",
    beatValue: r.beatValue != null ? String(r.beatValue) : "0.10",
    ignoreAmazon: r.ignoreAmazon !== undefined ? Boolean(r.ignoreAmazon) : true,
    ignoreFbm: Boolean(r.ignoreFbm),
    ignoreSellerViewsEnabled: Boolean(r.ignoreSellerViewsEnabled),
    ignoreSellerViewsBelow:
      r.ignoreSellerViewsBelow != null ? String(r.ignoreSellerViewsBelow) : "",
    ignoreSellerIds: Array.isArray(r.ignoreSellerIds)
      ? r.ignoreSellerIds.join(", ")
      : "",
    minSellerFeedbackPct:
      r.minSellerFeedbackPct != null ? String(r.minSellerFeedbackPct) : "",
    cooldownMinutes:
      r.cooldownMinutes != null ? String(r.cooldownMinutes) : "20",
    smartDelayEnabled:
      r.smartDelayEnabled !== undefined ? Boolean(r.smartDelayEnabled) : true,
  });
}

function ruleFormToPayload(r: RuleForm, durationDays: string) {
  const toEndsAt = (d: string) => {
    const days = clampNum(d);
    if (days == null || days <= 0) return null;
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  };
  return {
    label: r.label.trim() || undefined,
    priceReference:
      r.priceReference === "best_offer"
        ? "best_offer"
        : r.priceReference === "next_best_offer"
          ? "next_best_offer"
          : "buy_box",
    minProfit: clampNum(r.minProfit),
    minListPrice: clampNum(r.minListPrice),
    maxListPrice: clampNum(r.maxListPrice),
    maxProfit: clampNum(r.maxProfit),
    minRoiPct: clampNum(r.minRoiPct),
    maxRoiPct: clampNum(r.maxRoiPct),
    endsAt: toEndsAt(durationDays),
    strategy: r.strategy,
    beatType: r.beatType,
    beatValue: clampNum(r.beatValue),
    ignoreAmazon: Boolean(r.ignoreAmazon),
    ignoreFbm: Boolean(r.ignoreFbm),
    ignoreSellerViewsEnabled: Boolean(r.ignoreSellerViewsEnabled),
    ignoreSellerViewsBelow: r.ignoreSellerViewsEnabled
      ? clampNum(r.ignoreSellerViewsBelow)
      : null,
    ignoreSellerIds: r.ignoreSellerIds
      ? r.ignoreSellerIds
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
    minSellerFeedbackPct: clampNum(r.minSellerFeedbackPct),
    cooldownMinutes: clampNum(r.cooldownMinutes),
    smartDelayEnabled: Boolean(r.smartDelayEnabled),
  };
}

function stockLabel(c: CandidateSku): string {
  const available = Number(c.availableQty ?? 0);
  if (available > 0) return `Available to sell ${available}`;
  const parts: string[] = [];
  const inbound = Number(c.inboundQty ?? 0);
  const reserved = Number(c.reservedQty ?? 0);
  const issue = Number(c.issueQty ?? 0);
  if (inbound > 0) parts.push(`${inbound} inbound`);
  if (reserved > 0) parts.push(`${reserved} reserved`);
  if (issue > 0) parts.push(`${issue} unsellable`);
  if (parts.length > 0) return `None to sell · ${parts.join(", ")}`;
  if (c.totalQty > 0) return `None to sell · ${c.totalQty} on Amazon`;
  return "Out of stock";
}

export default function RepricerPage() {
  const baseUrl = publicApiBaseUrl();
  const { isSignedIn, getToken } = useAuth();
  const { selectedMarketplaceId, selectedCurrency } = useMarketplace();

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<CandidateSku[]>([]);
  const [candidateTotal, setCandidateTotal] = useState(0);
  const [candidatePage, setCandidatePage] = useState(1);
  const [repricerBuild, setRepricerBuild] = useState<string | null>(null);
  // Checkbox selection (UI-only); does NOT persist and should clear after Apply/Remove.
  const [selected, setSelected] = useState<Array<{ productId: string }>>([]);
  // Assigned rules for SKUs (from backend /selected); used to show "Pricing rule: X" on rows.
  const [assignments, setAssignments] = useState<SelectedSku[]>([]);
  const [query, setQuery] = useState("");
  const [smartOnly, setSmartOnly] = useState(false);

  const [ruleLibrary, setRuleLibrary] = useState<{
    presets: RulePresetApi[];
    activePresetId: string | null;
  }>({ presets: [], activePresetId: null });
  const [runSummary, setRunSummary] = useState<RunSummary | null>(null);
  const [summaryFocus, setSummaryFocus] = useState<SummaryFocus | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);

  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [ruleTab, setRuleTab] = useState<0 | 1>(0);
  const [showSecondRule, setShowSecondRule] = useState(false);
  const [savingRules, setSavingRules] = useState(false);
  const [presetName, setPresetName] = useState("My pricing preset");
  const [applyPresetToRepricer, setApplyPresetToRepricer] = useState(true);
  const [chainAfterDays, setChainAfterDays] = useState("");
  const [followUpRuleSetId, setFollowUpRuleSetId] = useState("");

  const [rule1, setRule1] = useState<RuleForm>(() =>
    defaultRule({ strategy: "match_buy_box" }),
  );
  const [rule2, setRule2] = useState<RuleForm>(() =>
    defaultRule({ strategy: "beat_buy_box" }),
  );

  const [logs, setLogs] = useState<
    Array<{
      id: string;
      productId?: string;
      sku: string;
      asin?: string | null;
      imageUrl?: string | null;
      context?: unknown;
      kind: string;
      message: string;
      prevPrice: number | null;
      nextPrice: number | null;
      createdAt: string;
      lastCheckedAt?: string | null;
    }>
  >([]);
  const [repricerLastEngineAt, setRepricerLastEngineAt] = useState<
    string | null
  >(null);
  const [logsLoadErr, setLogsLoadErr] = useState<string | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  /** Listing updates, dry runs, actionable skips, errors — not idle "no change" ticks. */
  const visibleLogs = useMemo(
    () => logs.filter((l) => !isRepricerLogNoise(l.message, l.kind)),
    [logs],
  );
  const roiPctByAsinFromLogs = useMemo(() => {
    // Use the most recent log per ASIN that includes roi≈...%.
    // This makes the SKU-row ROI match what's shown in the log table.
    const m = new Map<string, number>();
    for (const l of logs) {
      const asin = (l.asin ?? "").trim();
      if (!asin) continue;
      if (m.has(asin)) continue; // visibleLogs are already newest-first
      const roi = parseRoiPctFromRepricerLogMessage(l.message);
      if (roi == null) continue;
      m.set(asin, roi);
    }
    return m;
  }, [logs]);
  const roiPctByProductIdFromLogs = useMemo(() => {
    // Prefer structured context + price from logs over parsing text.
    // This should match the repricer's own ROI estimate.
    const m = new Map<string, number>();
    for (const l of logs) {
      const pid = typeof l.productId === "string" ? l.productId.trim() : "";
      if (!pid) continue;
      if (m.has(pid)) continue; // logs newest-first
      const ctx =
        l.context && typeof l.context === "object"
          ? (l.context as Record<string, unknown>)
          : null;
      const fee = typeof ctx?.["fee"] === "number" ? Number(ctx["fee"]) : null;
      const cost = typeof ctx?.["cost"] === "number" ? Number(ctx["cost"]) : null;
      const prev = l.prevPrice != null && Number.isFinite(l.prevPrice) ? Number(l.prevPrice) : null;
      const next = l.nextPrice != null && Number.isFinite(l.nextPrice) ? Number(l.nextPrice) : null;
      const implied = next ?? prev;
      if (fee == null || !Number.isFinite(fee) || cost == null || !Number.isFinite(cost) || cost <= 0)
        continue;
      if (implied == null || !Number.isFinite(implied) || implied <= 0) continue;
      const profit = implied - Math.abs(fee) - Number(cost);
      const roiPct = (profit / Number(cost)) * 100;
      if (!Number.isFinite(roiPct)) continue;
      m.set(pid, Math.round(roiPct * 10) / 10);
    }
    return m;
  }, [logs]);
  /** Last-clicked SKU row — use "Apply" on a saved rule to assign it to that preset. */
  const [pinnedProductId, setPinnedProductId] = useState<string | null>(null);
  const [minDraft, setMinDraft] = useState<Record<string, string>>({});
  const [maxDraft, setMaxDraft] = useState<Record<string, string>>({});
  const [maxSaving, setMaxSaving] = useState<string | null>(null);
  const [priceDraft, setPriceDraft] = useState<Record<string, string>>({});
  const [priceSaving, setPriceSaving] = useState<string | null>(null);
  const [minSaving, setMinSaving] = useState<string | null>(null);
  const [assigningPresetId, setAssigningPresetId] = useState<string | null>(
    null,
  );

  const authHeaders = useCallback(async () => {
    const token = await getToken({ template: "backend" });
    return {
      Authorization: `Bearer ${token}`,
      ...(selectedMarketplaceId
        ? { "x-marketplace-id": selectedMarketplaceId }
        : {}),
    } as Record<string, string>;
  }, [getToken, selectedMarketplaceId]);

  const loadRuleLibrary = useCallback(async () => {
    if (!isSignedIn) return;
    try {
      const headers = await authHeaders();
      const res = await fetch(`${baseUrl}/api/repricer/rules`, { headers });
      if (!res.ok) {
        setRuleLibrary({ presets: [], activePresetId: null });
        return;
      }
      const data = (await res.json()) as {
        presets?: RulePresetApi[];
        activePresetId?: string | null;
      };
      setRuleLibrary({
        presets: Array.isArray(data.presets) ? data.presets : [],
        activePresetId: data.activePresetId ?? null,
      });
    } catch {
      setRuleLibrary({ presets: [], activePresetId: null });
    }
  }, [isSignedIn, authHeaders, baseUrl]);

  const load = useCallback(async () => {
    if (!isSignedIn) return;
    setLoading(true);
    setErr(null);
    try {
      const headers = await authHeaders();
      const params = new URLSearchParams({
        page: String(candidatePage),
        pageSize: String(CANDIDATE_PAGE_SIZE),
      });
      const q = query.trim();
      if (q) params.set("q", q);
      const sumRes = await fetch(`${baseUrl}/api/repricer/summary`, {
        headers,
        cache: "no-store",
      });
      let nextSummary: RunSummary | null = null;
      if (sumRes.ok) {
        nextSummary = (await sumRes.json()) as RunSummary;
        setRunSummary(nextSummary);
      }
      const focusAsins =
        summaryFocus === "buyBox"
          ? nextSummary?.buyBoxAsins
          : summaryFocus === "lowestOffer"
            ? nextSummary?.lowestOfferAsins
            : summaryFocus === "onMinimum"
              ? nextSummary?.onMinimumAsins
              : summaryFocus === "waitingForBounce"
                ? nextSummary?.waitingForBounceAsins
                : null;
      if (focusAsins?.length) params.set("asins", focusAsins.join(","));
      const [candRes, selRes] = await Promise.all([
        fetch(`${baseUrl}/api/repricer/candidates?${params.toString()}`, {
          headers,
          cache: "no-store",
        }),
        fetch(`${baseUrl}/api/repricer/selected`, { headers, cache: "no-store" }),
      ]);
      if (!candRes.ok || !selRes.ok) {
        throw new Error("Could not load repricer data");
      }
      const candJson = (await candRes.json()) as
        | CandidateSku[]
        | { meta?: { build?: string }; items?: CandidateSku[]; total?: number };
      const sel = (await selRes.json()) as SelectedSku[];
      if (Array.isArray(candJson)) {
        setCandidates(candJson);
        setCandidateTotal(candJson.length);
        setRepricerBuild(null);
      } else {
        setCandidates(Array.isArray(candJson.items) ? candJson.items : []);
        setCandidateTotal(
          typeof candJson.total === "number" ? candJson.total : 0,
        );
        setRepricerBuild(typeof candJson.meta?.build === "string" ? candJson.meta.build : null);
      }
      setAssignments(Array.isArray(sel) ? sel : []);
    } catch (e) {
      const msg =
        e instanceof Error && e.message === "Failed to fetch"
          ? "Could not reach the API. Check the backend URL (NEXT_PUBLIC_API_URL) and that the server is running."
          : e instanceof Error
            ? e.message
            : "Failed to load repricer";
      setErr(msg);
      setRepricerBuild(null);
    } finally {
      setLoading(false);
    }
  }, [isSignedIn, authHeaders, baseUrl, candidatePage, query, summaryFocus]);

  const loadLogs = useCallback(async () => {
    if (!isSignedIn) return;
    setLogsLoading(true);
    setLogsLoadErr(null);
    try {
      const headers = await authHeaders();
      const res = await fetch(`${baseUrl}/api/repricer/logs?limit=200`, {
        headers,
      });
      if (!res.ok) {
        const body = await res.text();
        let detail = body;
        try {
          const j = JSON.parse(body) as { message?: string };
          if (j?.message) detail = j.message;
        } catch {
          /* use raw */
        }
        // Keep showing previous rows — do not clear logs on failed refresh (avoids flash empty → back).
        setLogsLoadErr(
          `Could not refresh logs (HTTP ${res.status}). Still showing last loaded data. ${detail ? detail.slice(0, 200) : "Check API URL and repricer password."}`,
        );
        return;
      }
      const data = (await res.json()) as
        | Array<{
            id: string;
            productId?: string;
            sku: string;
            asin?: string | null;
            context?: unknown;
            kind: string;
            message: string;
            prevPrice: number | null;
            nextPrice: number | null;
            createdAt: string;
          }>
        | {
            logs?: Array<{
              id: string;
              productId?: string;
              sku: string;
              asin?: string | null;
              context?: unknown;
              kind: string;
              message: string;
              prevPrice: number | null;
              nextPrice: number | null;
              createdAt: string;
              lastCheckedAt?: string | null;
            }>;
            lastEngineAt?: string | null;
          };
      if (Array.isArray(data)) {
        setLogs(data);
        setRepricerLastEngineAt(null);
      } else {
        setLogs(Array.isArray(data.logs) ? data.logs : []);
        setRepricerLastEngineAt(
          data.lastEngineAt != null && data.lastEngineAt !== undefined
            ? String(data.lastEngineAt)
            : null,
        );
      }
      setLogsLoadErr(null);
    } catch (e) {
      setLogsLoadErr(
        `${e instanceof Error ? e.message : "Network error"}. Still showing last loaded data if any.`,
      );
    } finally {
      setLogsLoading(false);
    }
  }, [isSignedIn, authHeaders, baseUrl]);

  useEffect(() => {
    if (!isSignedIn) return;
    void load();
  }, [isSignedIn, load]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  useEffect(() => {
    void loadRuleLibrary();
  }, [loadRuleLibrary]);

  const resetRuleModal = useCallback(() => {
    setEditingPresetId(null);
    setPresetName("My pricing preset");
    setApplyPresetToRepricer(true);
    setRuleTab(0);
    setShowSecondRule(false);
    setChainAfterDays("");
    setFollowUpRuleSetId("");
    setRule1(defaultRule({ strategy: "" }));
    setRule2(defaultRule({ strategy: "" }));
  }, []);

  const openCreateRuleModal = useCallback(() => {
    resetRuleModal();
    setRuleModalOpen(true);
  }, [resetRuleModal]);

  const fillModalFromPreset = useCallback((p: RulePresetApi) => {
    setEditingPresetId(p.id);
    setPresetName(p.name || "My pricing preset");
    setChainAfterDays(p.chainAfterDays != null ? String(p.chainAfterDays) : "");
    setFollowUpRuleSetId(p.followUpRuleSetId ?? "");
    const r1 = mapApiRuleToForm(
      p.rule1 as Record<string, unknown>,
      "match_buy_box",
    );
    const r2 = mapApiRuleToForm(
      p.rule2 as Record<string, unknown>,
      "beat_buy_box",
    );
    setRule1(r1);
    setRule2(r2);
    const r2raw = p.rule2 as Record<string, unknown>;
    const hasSecond =
      Boolean(typeof r2raw?.label === "string" && r2raw.label.trim()) ||
      r2raw?.minProfit != null ||
      Boolean(typeof r2raw?.strategy === "string" && r2raw.strategy.trim());
    setShowSecondRule(hasSecond);
    setRuleTab(0);
  }, []);

  const openEditPreset = useCallback(
    (id: string) => {
      const p = ruleLibrary?.presets.find((x) => x.id === id);
      if (p) {
        fillModalFromPreset(p);
        setApplyPresetToRepricer(p.isActive);
        setRuleModalOpen(true);
      }
    },
    [ruleLibrary?.presets, fillModalFromPreset],
  );

  const applyPreset = useCallback(
    async (presetId: string) => {
      setErr(null);
      try {
        const headers = await authHeaders();
        const res = await fetch(`${baseUrl}/api/repricer/rules/apply`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ presetId }),
        });
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        if (!res.ok)
          throw new Error(data?.message ?? "Could not apply preset");
        await loadRuleLibrary();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not apply preset");
      }
    },
    [authHeaders, baseUrl, loadRuleLibrary],
  );

  const selectedIds = useMemo(
    () => new Set(selected.map((s) => s.productId)),
    [selected],
  );
  const assignmentsByProductId = useMemo(() => {
    const m = new Map<string, SelectedSku>();
    for (const s of assignments) m.set(s.productId, s);
    return m;
  }, [assignments]);

  const selectedOrPinnedProductIds = useMemo(() => {
    const list =
      selected.length > 0
        ? selected.map((s) => s.productId)
        : pinnedProductId
          ? [pinnedProductId]
          : [];
    return [...new Set(list)];
  }, [selected, pinnedProductId]);

  /** SKUs currently in the repricer cohort — removing deletes the row. */
  const removableRuleProductIds = useMemo(() => {
    return selectedOrPinnedProductIds.filter((pid) =>
      assignmentsByProductId.has(pid),
    );
  }, [selectedOrPinnedProductIds, assignmentsByProductId]);
  const candidatePageCount = Math.max(
    1,
    Math.ceil(candidateTotal / CANDIDATE_PAGE_SIZE) || 1,
  );

  const chainTargetOptions = useMemo(() => {
    const list = ruleLibrary?.presets ?? [];
    return list.filter((p) => p.id !== editingPresetId);
  }, [ruleLibrary?.presets, editingPresetId]);

  const toggleSelect = useCallback(
    (c: CandidateSku) => {
      setSelected((prev) => {
        const exists = prev.some((p) => p.productId === c.productId);
        if (exists) {
          const next = prev.filter((p) => p.productId !== c.productId);
          const willBeEmpty = next.length === 0;
          if (willBeEmpty) setPinnedProductId(null);
          else if (pinnedProductId === c.productId) setPinnedProductId(null);
          return next;
        }

        return [...prev, { productId: c.productId }];
      });
    },
    [pinnedProductId, assignments],
  );

  const saveSelected = useCallback(async () => {
    setErr(null);
    try {
      const headers = await authHeaders();
      const res = await fetch(`${baseUrl}/api/repricer/selected`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ productIds: selected.map((s) => s.productId) }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok)
        throw new Error(data?.message ?? "Failed to save selection");
      await load();
      await loadRuleLibrary();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to save selection");
    }
  }, [authHeaders, baseUrl, selected, load, loadRuleLibrary]);

  const assignPinnedToPreset = useCallback(
    async (ruleSetId: string) => {
      if (!pinnedProductId) {
        setErr(
          "Click a SKU row to choose which SKU to assign, then click Apply.",
        );
        return;
      }
      setAssigningPresetId(ruleSetId);
      setErr(null);
      try {
        const headers = await authHeaders();
        const res = await fetch(`${baseUrl}/api/repricer/assign-sku`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ productId: pinnedProductId, ruleSetId }),
        });
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        if (!res.ok)
          throw new Error(
            data?.message ?? "Could not assign SKU to this rule",
          );
        await load();
        await loadRuleLibrary();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not assign SKU");
      } finally {
        setAssigningPresetId(null);
      }
    },
    [pinnedProductId, authHeaders, baseUrl, load, loadRuleLibrary],
  );

  const saveSkuMin = useCallback(
    async (productId: string) => {
      const existing = assignments.find((s) => s.productId === productId);
      const raw = (
        minDraft[productId] ??
        (existing?.minListPrice != null ? String(existing.minListPrice) : "")
      ).trim();
      const minListPrice = raw === "" ? null : Number(raw);
      if (minListPrice != null && (!Number.isFinite(minListPrice) || minListPrice <= 0)) {
        setErr("Minimum price must be greater than 0. Leave it blank to clear the floor.");
        return;
      }
      setMinSaving(productId);
      setErr(null);
      try {
        const headers = await authHeaders();
        const res = await fetch(`${baseUrl}/api/repricer/sku-min`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ productId, minListPrice }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          message?: string;
          selected?: SelectedSku[];
        };
        if (!res.ok) throw new Error(data?.message ?? "Could not save minimum price");
        if (Array.isArray(data.selected)) setAssignments(data.selected);
        else await load();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not save minimum price");
      } finally {
        setMinSaving(null);
      }
    },
    [minDraft, assignments, authHeaders, baseUrl, load],
  );

  const saveSkuMax = useCallback(
    async (productId: string) => {
      const existing = assignments.find((s) => s.productId === productId);
      const raw = (
        maxDraft[productId] ??
        (existing?.maxListPrice != null ? String(existing.maxListPrice) : "")
      ).trim();
      const maxListPrice = raw === "" ? null : Number(raw);
      if (maxListPrice != null && (!Number.isFinite(maxListPrice) || maxListPrice <= 0)) {
        setErr("Maximum price must be greater than 0. Leave it blank to clear the ceiling.");
        return;
      }
      setMaxSaving(productId);
      setErr(null);
      try {
        const headers = await authHeaders();
        const res = await fetch(`${baseUrl}/api/repricer/sku-max`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ productId, maxListPrice }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          message?: string;
          selected?: SelectedSku[];
        };
        if (!res.ok) throw new Error(data?.message ?? "Could not save maximum price");
        if (Array.isArray(data.selected)) setAssignments(data.selected);
        else await load();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not save maximum price");
      } finally {
        setMaxSaving(null);
      }
    },
    [maxDraft, assignments, authHeaders, baseUrl, load],
  );

  const pushFixedPrice = useCallback(
    async (productId: string) => {
      const raw = (priceDraft[productId] ?? "").trim();
      const price = Number(raw);
      if (!Number.isFinite(price) || price <= 0) {
        setErr("Enter a price greater than 0.");
        return;
      }
      setPriceSaving(productId);
      setErr(null);
      try {
        const headers = await authHeaders();
        const res = await fetch(`${baseUrl}/api/repricer/sku-price`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ productId, price }),
        });
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        if (!res.ok) throw new Error(data?.message ?? "Could not push the price");
        setPriceDraft((prev) => ({ ...prev, [productId]: "" }));
        await load();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not push the price");
      } finally {
        setPriceSaving(null);
      }
    },
    [priceDraft, authHeaders, baseUrl, load],
  );

  const setStayHigh = useCallback(
    async (productId: string, stayHigh: boolean) => {
      setErr(null);
      try {
        const headers = await authHeaders();
        const res = await fetch(`${baseUrl}/api/repricer/sku-stay-high`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ productId, stayHigh }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          message?: string;
          selected?: SelectedSku[];
        };
        if (!res.ok) throw new Error(data?.message ?? "Could not save the stay-high setting");
        if (Array.isArray(data.selected)) setAssignments(data.selected);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not save the stay-high setting");
      }
    },
    [authHeaders, baseUrl],
  );

  const toggleSmart = useCallback(
    async (productId: string, enabled: boolean) => {
      setErr(null);
      try {
        const headers = await authHeaders();
        const res = await fetch(`${baseUrl}/api/repricer/smart`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ productId, enabled }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          message?: string;
          selected?: SelectedSku[];
        };
        if (!res.ok) throw new Error(data?.message ?? "Could not update Smart Repricing");
        if (Array.isArray(data.selected)) setAssignments(data.selected);
        await loadRuleLibrary();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not update Smart Repricing");
      }
    },
    [authHeaders, baseUrl, loadRuleLibrary],
  );

  const assignSelectedToPreset = useCallback(
    async (ruleSetId: string) => {
      const productIds =
        selected.length > 0
          ? selected.map((s) => s.productId)
          : pinnedProductId
            ? [pinnedProductId]
            : [];
      if (productIds.length === 0) {
        setErr(
          "Select one or more SKUs (checkboxes) or pin a SKU row, then click Apply.",
        );
        return;
      }

      setAssigningPresetId(ruleSetId);
      setErr(null);
      try {
        const headers = await authHeaders();
        // Apply to all selected SKUs (or the pinned SKU when none selected).
        // Do this sequentially to keep requests predictable and avoid rate spikes.
        for (const productId of productIds) {
          const res = await fetch(`${baseUrl}/api/repricer/assign-sku`, {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ productId, ruleSetId }),
          });
          const data = (await res.json().catch(() => ({}))) as { message?: string };
          if (!res.ok) {
            throw new Error(
              data?.message ??
                "Could not assign one or more SKUs to this rule",
            );
          }
        }
        await load();
        await loadRuleLibrary();
        // UX: once assigned, clear checkbox highlights so the list doesn't stay "selected".
        setSelected([]);
        setPinnedProductId(null);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not assign SKU(s)");
      } finally {
        setAssigningPresetId(null);
      }
    },
    [selected, pinnedProductId, authHeaders, baseUrl, load, loadRuleLibrary],
  );

  const removeRuleFromSelected = useCallback(async () => {
    if (selectedOrPinnedProductIds.length === 0) {
      setErr(
        "Select one or more SKUs (checkboxes) or pin a SKU row, then click Remove from repricer.",
      );
      return;
    }
    if (removableRuleProductIds.length === 0) {
      setErr("None of the selected SKUs are in the repricer (10 SKU) list.");
      return;
    }
    setAssigningPresetId("remove-rule");
    setErr(null);
    try {
      const headers = await authHeaders();
      for (const productId of removableRuleProductIds) {
        const res = await fetch(`${baseUrl}/api/repricer/unassign-sku`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ productId }),
        });
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        if (!res.ok) {
          throw new Error(data?.message ?? "Could not remove SKU");
        }
      }
      await load();
      await loadRuleLibrary();
      setSelected([]);
      setPinnedProductId(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not remove SKU");
    } finally {
      setAssigningPresetId(null);
    }
  }, [
    selectedOrPinnedProductIds,
    removableRuleProductIds,
    authHeaders,
    baseUrl,
    load,
    loadRuleLibrary,
  ]);

  const saveRules = useCallback(async () => {
    setSavingRules(true);
    setErr(null);
    try {
      const headers = await authHeaders();
      const r1p = ruleFormToPayload(rule1, rule1.durationDays);
      const r2p = showSecondRule
        ? ruleFormToPayload(rule2, rule2.durationDays)
        : ruleFormToPayload(defaultRule({ strategy: "" }), "7");
      const payload: Record<string, unknown> = {
        id: editingPresetId ?? undefined,
        name: presetName.trim() || "My pricing preset",
        setAsActive: applyPresetToRepricer,
        chainAfterDays: chainAfterDays.trim() ? clampNum(chainAfterDays) : null,
        followUpRuleSetId: followUpRuleSetId.trim() || null,
        rule1: r1p,
        rule2: r2p,
      };
      const res = await fetch(`${baseUrl}/api/repricer/rules`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok)
        throw new Error(data?.message ?? "Failed to save rules");
      setRuleModalOpen(false);
      await loadRuleLibrary();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to save rules");
    } finally {
      setSavingRules(false);
    }
  }, [
    authHeaders,
    baseUrl,
    rule1,
    rule2,
    presetName,
    applyPresetToRepricer,
    chainAfterDays,
    followUpRuleSetId,
    editingPresetId,
    showSecondRule,
    loadRuleLibrary,
  ]);

  const deleteRulePreset = useCallback(
    async (presetId: string, presetName?: string) => {
      const name = (presetName ?? "").trim() || "this rule";
      if (typeof window === "undefined") return;
      const ok = window.confirm(
        `Delete "${name}"?\n\nThis will delete the pricing rule and unassign any SKUs currently using it.`,
      );
      if (!ok) return;

      setErr(null);
      try {
        const headers = await authHeaders();
        const res = await fetch(`${baseUrl}/api/repricer/rules/${presetId}`, {
          method: "DELETE",
          headers,
        });
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        if (!res.ok) {
          throw new Error(data?.message ?? "Failed to delete rule");
        }
        await load();
        await loadRuleLibrary();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Failed to delete rule");
      }
    },
    [authHeaders, baseUrl, load, loadRuleLibrary],
  );

  const fmtCur = useCallback(
    (n: number | null) => {
      if (n == null) return "—";
      return new Intl.NumberFormat(localeForListingCurrency(selectedCurrency), {
        style: "currency",
        currency: selectedCurrency,
      }).format(n);
    },
    [selectedCurrency],
  );

  const expectedProfitAndRoi = useCallback(
    (
      c: CandidateSku,
    ): {
      profit: number | null;
      roiPct: number | null;
      marginPct: number | null;
      feePerUnit: number | null;
      feeSource: "expectedFeePerUnit" | "amazonFeePerUnit" | "estimatedAmazonFeeRollup" | "none";
      price: number | null;
      cogs: number | null;
    } => {
      const price =
        c.currentListedPrice != null && Number.isFinite(Number(c.currentListedPrice))
          ? Number(c.currentListedPrice)
          : null;
      const cogs =
        c.costOfGoods != null && Number.isFinite(Number(c.costOfGoods)) && Number(c.costOfGoods) > 0
          ? Number(c.costOfGoods)
          : null;
      // If an item sells for meaningful money but COGS is tiny, it is usually a bad COGS entry
      // (wrong unit / divided twice). Avoid showing misleading ROI%.
      const suspiciousCogs =
        price != null && price >= 10 && cogs != null && Number.isFinite(cogs) && cogs > 0 && cogs < 1;
      let feeRaw: number | null = null;
      let feeSource:
        | "expectedFeePerUnit"
        | "amazonFeePerUnit"
        | "estimatedAmazonFeeRollup"
        | "none" = "none";
      if (c.expectedFeePerUnit != null && Number.isFinite(Number(c.expectedFeePerUnit))) {
        feeRaw = Number(c.expectedFeePerUnit);
        feeSource = "expectedFeePerUnit";
      } else if (c.amazonFeePerUnit != null && Number.isFinite(Number(c.amazonFeePerUnit))) {
        feeRaw = Number(c.amazonFeePerUnit);
        feeSource = "amazonFeePerUnit";
      } else if (
        c.estimatedAmazonFeeRollup != null &&
        Number.isFinite(Number(c.estimatedAmazonFeeRollup))
      ) {
        feeRaw = Number(c.estimatedAmazonFeeRollup);
        feeSource = "estimatedAmazonFeeRollup";
      }
      const fee =
        feeRaw != null && Number.isFinite(feeRaw) && Math.abs(feeRaw) >= 0.01
          ? Math.abs(feeRaw)
          : null;
      // Never assume fee=0; if fee is missing, ROI/profit preview is not reliable.
      if (price == null || cogs == null || fee == null || suspiciousCogs) {
        return {
          profit: null,
          roiPct: null,
          marginPct: null,
          feePerUnit: fee,
          feeSource,
          price,
          cogs,
        };
      }
      const profit = price - fee - cogs;
      const roiPct = cogs > 0 ? (profit / cogs) * 100 : null;
      const marginPct = price > 0 ? (profit / price) * 100 : null;
      return {
        profit: Number.isFinite(profit) ? Math.round(profit * 100) / 100 : null,
        roiPct: roiPct != null && Number.isFinite(roiPct) ? Math.round(roiPct * 10) / 10 : null,
        marginPct:
          marginPct != null && Number.isFinite(marginPct) ? Math.round(marginPct * 10) / 10 : null,
        feePerUnit: fee,
        feeSource,
        price,
        cogs,
      };
    },
    [],
  );

  const ruleTabLabel = (slot: 0 | 1) => {
    const r = slot === 0 ? rule1 : rule2;
    const fallback = slot === 0 ? "Step 1" : "Step 2";
    return r.label.trim() || fallback;
  };

  const renderRuleFields = (
    r: RuleForm,
    setR: (fn: (p: RuleForm) => RuleForm) => void,
  ) => (
    <>
      <label className="flex flex-col gap-1 sm:col-span-2">
        <span className="text-xs font-medium text-[var(--muted-foreground)]">
          Price reference
        </span>
        <select
          value={r.priceReference}
          onChange={(e) =>
            setR((p) => ({
              ...p,
              priceReference:
                e.target.value === "best_offer"
                  ? "best_offer"
                  : e.target.value === "next_best_offer"
                    ? "next_best_offer"
                    : "buy_box",
            }))
          }
          className="sb-select rounded-lg border border-[var(--surface-border)] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-sb-accent/40"
        >
          <option value="buy_box">Buy box (featured offer)</option>
          <option value="best_offer">Lowest competitive offer</option>
          <option value="next_best_offer">
            Lowest offer — increase if best offer
          </option>
        </select>
        <p className="text-[10px] text-[var(--muted-foreground)]">
          Choose whether match/beat/stay rules use the buy box price or the
          offer(s) returned in competitive pricing.
        </p>
      </label>

      <label className="flex flex-col gap-1 sm:col-span-2">
        <span className="text-xs font-medium text-[var(--muted-foreground)]">
          Strategy (vs reference)
        </span>
        <select
          value={r.strategy}
          onChange={(e) => setR((p) => ({ ...p, strategy: e.target.value }))}
          className="sb-select rounded-lg border border-[var(--surface-border)] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-sb-accent/40"
        >
          <option value="">—</option>
          <option value="no_buy_box">No repricing vs reference</option>
          <option value="match_buy_box">Match reference price</option>
          <option value="beat_buy_box">Beat reference by X</option>
          <option value="stay_above_buy_box">Stay X above reference</option>
        </select>
      </label>

      {r.strategy === "beat_buy_box" || r.strategy === "stay_above_buy_box" ? (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              X type
            </span>
            <select
              value={r.beatType}
              onChange={(e) =>
                setR((p) => ({ ...p, beatType: e.target.value }))
              }
              className="sb-select rounded-lg border border-[var(--surface-border)] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-sb-accent/40"
            >
              <option value="amount">£ amount</option>
              <option value="percent">% percent</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              X value
            </span>
            <input
              value={r.beatValue}
              onChange={(e) =>
                setR((p) => ({ ...p, beatValue: e.target.value }))
              }
              placeholder={r.beatType === "percent" ? "e.g. 2.5" : "e.g. 0.10"}
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
          </label>
        </>
      ) : null}

      <div className="space-y-3 sm:col-span-2">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Minimum profit
            </span>
            <input
              value={r.minProfit}
              onChange={(e) =>
                setR((p) => ({ ...p, minProfit: e.target.value }))
              }
              placeholder="e.g. 2.50"
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Maximum profit
            </span>
            <input
              value={r.maxProfit}
              onChange={(e) =>
                setR((p) => ({ ...p, maxProfit: e.target.value }))
              }
              placeholder="e.g. 25.00"
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
          </label>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Minimum price
            </span>
            <input
              value={r.minListPrice}
              onChange={(e) =>
                setR((p) => ({ ...p, minListPrice: e.target.value }))
              }
              placeholder={`e.g. 19.99 ${selectedCurrency}`}
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
            <span className="text-[10px] text-[var(--muted-foreground)]">
              Hard floor in listing currency (optional).
            </span>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Maximum price
            </span>
            <input
              value={r.maxListPrice}
              onChange={(e) =>
                setR((p) => ({ ...p, maxListPrice: e.target.value }))
              }
              placeholder={`e.g. 49.99 ${selectedCurrency}`}
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
            <span className="text-[10px] text-[var(--muted-foreground)]">
              Hard ceiling in listing currency (optional).
            </span>
          </label>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Minimum ROI %
            </span>
            <input
              value={r.minRoiPct}
              onChange={(e) =>
                setR((p) => ({ ...p, minRoiPct: e.target.value }))
              }
              placeholder="e.g. 15%"
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Maximum ROI %
            </span>
            <input
              value={r.maxRoiPct}
              onChange={(e) =>
                setR((p) => ({ ...p, maxRoiPct: e.target.value }))
              }
              placeholder="e.g. 250%"
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
          </label>
        </div>
      </div>

      <div className="sm:col-span-2 space-y-2">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
          Conditions
        </p>

        <p className="pt-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
          Ignore
        </p>
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--surface-border)] bg-[var(--background)]/40 px-3 py-2.5">
          <span className="text-sm text-[var(--foreground)]">
            Ignore Amazon as competitor
          </span>
          <input
            type="checkbox"
            checked={r.ignoreAmazon}
            onChange={(e) =>
              setR((p) => ({ ...p, ignoreAmazon: e.target.checked }))
            }
            className="h-4 w-4 shrink-0 accent-[var(--sb-accent)]"
          />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--surface-border)] bg-[var(--background)]/40 px-3 py-2.5">
          <span className="text-sm text-[var(--foreground)]">
            Ignore FBM sellers
          </span>
          <input
            type="checkbox"
            checked={r.ignoreFbm}
            onChange={(e) =>
              setR((p) => ({ ...p, ignoreFbm: e.target.checked }))
            }
            className="h-4 w-4 shrink-0 accent-[var(--sb-accent)]"
          />
        </label>
        <div className="flex flex-col gap-2 rounded-lg border border-[var(--surface-border)] bg-[var(--background)]/40 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-[var(--foreground)]">
            <span>Ignore sellers with fewer than</span>
            <input
              value={r.ignoreSellerViewsBelow}
              onChange={(e) =>
                setR((p) => ({ ...p, ignoreSellerViewsBelow: e.target.value }))
              }
              disabled={!r.ignoreSellerViewsEnabled}
              placeholder="1000"
              inputMode="numeric"
              className="w-24 rounded-md border border-[var(--surface-border)] bg-[var(--background)] px-2 py-1 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40 disabled:opacity-40"
            />
            <span className="text-[var(--muted-foreground)]">reviews</span>
          </div>
          <input
            type="checkbox"
            checked={r.ignoreSellerViewsEnabled}
            onChange={(e) =>
              setR((p) => ({
                ...p,
                ignoreSellerViewsEnabled: e.target.checked,
              }))
            }
            className="h-4 w-4 shrink-0 self-end sm:self-center accent-[var(--sb-accent)]"
            aria-label="Enable ignoring sellers below this review count"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Ignore seller IDs (comma-separated)
            </span>
            <input
              value={r.ignoreSellerIds}
              onChange={(e) =>
                setR((p) => ({ ...p, ignoreSellerIds: e.target.value }))
              }
              placeholder="e.g. A1ABC..., A2DEF..."
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Min seller feedback %
            </span>
            <input
              value={r.minSellerFeedbackPct}
              onChange={(e) =>
                setR((p) => ({ ...p, minSellerFeedbackPct: e.target.value }))
              }
              placeholder="e.g. 90"
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
          </label>
          <label className="flex flex-col gap-1 sm:col-span-2">
            <span className="text-xs font-medium text-[var(--muted-foreground)]">
              Cooldown (minutes)
            </span>
            <input
              value={r.cooldownMinutes}
              onChange={(e) =>
                setR((p) => ({ ...p, cooldownMinutes: e.target.value }))
              }
              placeholder="e.g. 20"
              className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40 sm:max-w-xs"
            />
          </label>
        </div>

        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--surface-border)] bg-[var(--background)]/40 px-3 py-2.5">
          <span className="text-sm text-[var(--foreground)]">
            Smart delay (avoid price wars)
          </span>
          <input
            type="checkbox"
            checked={r.smartDelayEnabled}
            onChange={(e) =>
              setR((p) => ({ ...p, smartDelayEnabled: e.target.checked }))
            }
            className="h-4 w-4 shrink-0 accent-[var(--sb-accent)]"
          />
        </label>
      </div>
    </>
  );

  if (!isSignedIn) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 p-6 text-center">
        <p className="text-sm text-[var(--muted-foreground)]">
          Sign in to use the repricer.
        </p>
        <SignInButton mode="modal">
          <button
            type="button"
            className="rounded-lg bg-sb-accent px-4 py-2.5 text-sm font-semibold text-black hover:opacity-90"
          >
            Sign in
          </button>
        </SignInButton>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--background)] p-4 text-[var(--foreground)]">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">Repricer</h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={openCreateRuleModal}
              className="rounded-lg bg-sb-accent px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
            >
              Create pricing rule
            </button>
          </div>
        </div>

        <p className="text-xs text-[var(--muted-foreground)]">
          Tick one or more SKUs below, then click{" "}
          <span className="font-medium text-[var(--foreground)]">Apply</span>{" "}
          next to a rule to assign that pricing rule to all checked SKUs. (If
          none are checked, you can still pin a single SKU row and apply.) Use{" "}
          <span className="font-medium text-[var(--foreground)]">
            Remove from repricer
          </span>{" "}
          to free a slot.
        </p>

        <div className="rounded-2xl border border-[var(--surface-border)] bg-[var(--surface)] p-4">
          <div className="flex items-end justify-between gap-3">
            <h2 className="text-sm font-semibold text-[var(--foreground)]">Right now</h2>
            <div className="text-right">
              <div className="text-2xl font-semibold tabular-nums leading-none">
                {runSummary?.asins ?? "—"}
              </div>
              <div className="mt-1 text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">
                ASINs on a rule
              </div>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
            {(
              [
                ["SKUs where I hold the buy box", "buyBox", runSummary?.buyBox, "text-emerald-700 dark:text-emerald-300"],
                ["SKUs matching the lowest offer", "lowestOffer", runSummary?.lowestOffer, "text-sky-700 dark:text-sky-300"],
                ["SKUs at my minimum rule", "onMinimum", runSummary?.onMinimum, "text-amber-800 dark:text-amber-200"],
                ["In-stock SKUs waiting for a price rise", "waitingForBounce", runSummary?.waitingForBounce, "text-[var(--foreground)]"],
              ] as const
            ).map(([label, key, value, tone]) => {
              const active = summaryFocus === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setCandidatePage(1);
                    setSummaryFocus((prev) => (prev === key ? null : key));
                  }}
                  className={`rounded-xl border px-3 py-2 text-left transition ${
                    active
                      ? "border-sb-accent bg-sb-accent/10 ring-1 ring-sb-accent/40"
                      : "border-[var(--surface-border)] bg-[var(--background)]/40 hover:bg-[var(--foreground)]/5"
                  }`}
                  title={
                    active
                      ? "Show all SKUs again"
                      : `Show only ASINs in ${label.toLowerCase()}`
                  }
                >
                  <div className={`text-lg font-semibold tabular-nums leading-none ${tone}`}>
                    {value ?? "—"}
                  </div>
                  <div className="mt-1 text-[11px] leading-snug text-[var(--muted-foreground)]">{label}</div>
                </button>
              );
            })}
          </div>
          <p className="mt-3 text-[11px] text-[var(--muted-foreground)]">
            Last repricer pass:{" "}
            <span className="font-semibold text-emerald-700 dark:text-emerald-300">
              {runSummary?.raised ?? 0} prices raised
            </span>
            {" · "}
            <span className="font-semibold text-rose-700 dark:text-rose-300">
              {runSummary?.cut ?? 0} prices lowered
            </span>
            {" · "}
            <span className="font-semibold text-[var(--foreground)]">
              {runSummary?.held ?? 0} prices left unchanged
            </span>
          </p>
        </div>

        <div className="rounded-2xl border border-[var(--surface-border)] bg-[var(--surface)]">
          <button
            type="button"
            aria-expanded={rulesOpen}
            onClick={() => setRulesOpen((open) => !open)}
            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
          >
            <span className="text-sm font-semibold text-[var(--foreground)]">
              Saved pricing rules
              <span className="ml-2 text-xs font-normal text-[var(--muted-foreground)]">
                {ruleLibrary.presets.length}
              </span>
            </span>
            <span className="text-xs font-semibold text-[var(--muted-foreground)]">
              {rulesOpen ? "Hide" : "Show"}
            </span>
          </button>
          {rulesOpen ? (
          <div className="border-t border-[var(--surface-border)] px-4 pb-4">
          {ruleLibrary.presets.length === 0 ? (
            <p className="mt-3 text-sm text-[var(--muted-foreground)]">
              No saved templates yet, or the list could not be loaded (check the
              backend is running and DB migrations are applied). Use{" "}
              <span className="font-medium text-[var(--foreground)]">
                Create pricing rule
              </span>{" "}
              to add one.
            </p>
          ) : (
            <ul className="mt-3 flex flex-col gap-2">
              {ruleLibrary.presets.map((p) => {
                const skuCount = p.assignedSkuCount ?? 0;
                const showActiveBadge = skuCount > 0;
                return (
                  <li
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--surface-border)] bg-[var(--background)]/40 px-2 py-2"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <div className="w-20 shrink-0">
                        {showActiveBadge ? (
                          <span className="inline-flex rounded-lg bg-sb-accent/20 px-3 py-1.5 text-xs font-semibold text-[var(--foreground)]">
                            Active
                          </span>
                        ) : null}
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium">
                          {p.name || "Untitled"}
                        </div>
                        <div className="text-[10px] text-[var(--muted-foreground)]">
                          {showActiveBadge ? "Active" : "Not active"}
                          {" · "}
                          <span className="text-[var(--foreground)]/90">
                            {skuCount} {skuCount === 1 ? "SKU" : "SKUs"}
                          </span>
                        </div>
                      </div>
                    </div>
                      <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={
                          assigningPresetId === p.id ||
                          (selected.length === 0 && !pinnedProductId)
                        }
                        title={
                          selected.length > 0
                            ? "Assign all checked SKUs to this pricing rule"
                            : pinnedProductId
                              ? "Assign the pinned SKU to this pricing rule"
                              : "Tick SKUs (checkboxes) or pin a SKU row first"
                        }
                        onClick={() => void assignSelectedToPreset(p.id)}
                        className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-40 ${
                          selected.length > 0 || pinnedProductId
                            ? "bg-emerald-500 text-black hover:bg-emerald-400"
                            : "border border-[var(--surface-border)] text-[var(--foreground)] hover:bg-[var(--foreground)]/5"
                        }`}
                      >
                        {assigningPresetId === p.id ? "Applying…" : "Apply"}
                      </button>
                      <button
                        type="button"
                        disabled={
                          assigningPresetId === "remove-rule" ||
                          removableRuleProductIds.length === 0
                        }
                        title={
                          removableRuleProductIds.length > 0
                            ? "Remove selected SKU(s) from the repricer (frees a slot)"
                            : selected.length > 0 || pinnedProductId
                              ? "Selected SKU(s) are not in the repricer list"
                              : "Tick SKUs (checkboxes) or pin a SKU row first"
                        }
                        onClick={() => void removeRuleFromSelected()}
                        className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-40 ${
                          removableRuleProductIds.length > 0
                            ? "border border-amber-400/50 bg-amber-400/5 text-amber-200/90 hover:bg-amber-400/10"
                            : "border border-[var(--surface-border)] bg-transparent text-[var(--muted-foreground)] opacity-40"
                        }`}
                      >
                        {assigningPresetId === "remove-rule"
                          ? "Removing…"
                          : "Remove from repricer"}
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditPreset(p.id)}
                        className="rounded-lg border border-[var(--surface-border)] px-2.5 py-1.5 text-xs font-semibold text-[var(--foreground)] hover:bg-[var(--foreground)]/5"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteRulePreset(p.id, p.name)}
                        className="rounded-lg border border-red-500/40 bg-transparent px-2.5 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-500/10"
                        title="Delete this pricing rule"
                      >
                        Delete rule
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          </div>
          ) : null}
        </div>

        {err ? (
          <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
            {err}
          </div>
        ) : null}

        <div className="rounded-2xl border border-[var(--surface-border)] bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)]/50 px-3 py-2 text-sm">
              {summaryFocus === "buyBox"
                ? "Showing SKUs where I hold the buy box. Click that count again to clear."
                : summaryFocus === "lowestOffer"
                  ? "Showing SKUs matching the lowest offer. Click that count again to clear."
                  : summaryFocus === "onMinimum"
                    ? "Showing SKUs at my minimum rule. Click that count again to clear."
                    : summaryFocus === "waitingForBounce"
                      ? "Showing in-stock SKUs priced above the current best price. Click that count again to clear."
                      : "All listings, sorted by available stock. Search or use pages to find a SKU."}
            </div>
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setCandidatePage(1);
              }}
              placeholder="Search SKU / ASIN / title"
              className="w-full max-w-sm rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
            />
            <label className="flex items-center gap-2 text-xs font-semibold text-[var(--muted-foreground)]">
              <input
                type="checkbox"
                checked={smartOnly}
                onChange={(e) => setSmartOnly(e.target.checked)}
                className="h-4 w-4 accent-[var(--sb-accent)]"
              />
              Smart Repricing only
            </label>
          </div>

          {loading ? (
            <div className="mt-4 text-sm text-[var(--muted-foreground)]">
              Loading…
            </div>
          ) : (
            <div className="mt-4 grid grid-cols-1 gap-2">
              {(smartOnly
                ? candidates.filter(
                    (c) => assignmentsByProductId.get(c.productId)?.ruleSetName === "Smart Repricing",
                  )
                : candidates
              ).map((c) => {
                const isSel = selectedIds.has(c.productId);
                const isPinned = pinnedProductId === c.productId;
                const assigned = assignmentsByProductId.get(c.productId);
                // Prefer backend "expected" preview fields for the SKU-row display.
                // These are computed server-side alongside fee selection and should match repricer logs.
                const expServerProfit =
                  c.expectedProfit != null && Number.isFinite(Number(c.expectedProfit))
                    ? Number(c.expectedProfit)
                    : null;
                const expServerRoiPct =
                  c.expectedRoiPct != null && Number.isFinite(Number(c.expectedRoiPct))
                    ? Number(c.expectedRoiPct)
                    : null;
                const expLocal = expectedProfitAndRoi(c);
                const exp = {
                  profit: expServerProfit,
                  roiPct: expServerRoiPct,
                  marginPct: expLocal.marginPct,
                  feePerUnit: expLocal.feePerUnit,
                  feeSource: expLocal.feeSource,
                  price: expLocal.price,
                  cogs: expLocal.cogs,
                };
                const rawDebug = `raw(costOfGoods=${c.costOfGoods ?? "—"}, expectedCogsPerUnit=${
                  c.expectedCogsPerUnit ?? "—"
                }, expectedFeePerUnit=${c.expectedFeePerUnit ?? "—"}, amazonFeePerUnit=${
                  c.amazonFeePerUnit ?? "—"
                }, estimatedAmazonFeeRollup=${c.estimatedAmazonFeeRollup ?? "—"}, expectedProfit=${
                  c.expectedProfit ?? "—"
                }, expectedRoiPct=${c.expectedRoiPct ?? "—"})`;
                // ROI on the SKU row should reflect the displayed inputs: profit / COGS.
                // (Logs are diagnostic and can carry different "cost" than the product COGS.)
                const roiDisplayPct = expLocal.roiPct;
                const roiFromLog =
                  roiPctByProductIdFromLogs.get(String(c.productId)) ??
                  (c.asin != null
                    ? roiPctByAsinFromLogs.get(String(c.asin).trim())
                    : undefined);
                const roiSourceLabel = "calc";
                const explain =
                  `Inputs:\nprice=${exp.price != null ? exp.price.toFixed(2) : "—"}\ncogs=${
                    exp.cogs != null ? exp.cogs.toFixed(2) : "—"
                  }\nfee=${
                    exp.feePerUnit != null ? exp.feePerUnit.toFixed(2) : "—"
                  } (${exp.feeSource})\n\nROI source: ${
                    roiDisplayPct != null
                      ? `calculated from inputs (${roiDisplayPct.toFixed(1)}%)`
                      : "—"
                  }\nProfit source: ${
                    exp.profit != null ? `backend preview (${exp.profit.toFixed(2)})` : "—"
                  }${
                    roiFromLog != null
                      ? `\nRepricer log ROI (diagnostic): ${roiFromLog.toFixed(1)}%`
                      : ""
                  }\n\n${rawDebug}`;
                return (
                  <div
                    key={c.productId}
                    className={`flex w-full flex-col gap-2 rounded-xl border px-2 py-2 text-left transition ${
                      isPinned
                        ? "ring-2 ring-sb-accent/60 ring-offset-2 ring-offset-[var(--background)]"
                        : ""
                    } ${
                      isSel
                        ? "border-sb-accent bg-sb-accent/10"
                        : "border-[var(--surface-border)] hover:bg-[var(--foreground)]/5"
                    }`}
                  >
                    <div className="flex w-full items-center gap-2">
                    <label className="flex shrink-0 cursor-pointer items-center px-1">
                      <input
                        type="checkbox"
                        checked={isSel}
                        onChange={() => toggleSelect(c)}
                        className="h-4 w-4 accent-[var(--sb-accent)]"
                        aria-label={`Include ${c.sku} in bulk save to active preset`}
                      />
                    </label>
                    <div
                      role="button"
                      tabIndex={0}
                      aria-label={`Pin row for SKU ${c.sku}`}
                      onClick={() => setPinnedProductId(c.productId)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setPinnedProductId(c.productId);
                        }
                      }}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-sb-accent/40"
                    >
                      <div className="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-[var(--background)]/50 ring-1 ring-[var(--surface-border)]">
                        {c.imageUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={c.imageUrl}
                            alt={c.title ?? c.sku}
                            className="h-full w-full object-cover"
                          />
                        ) : null}
                      </div>
                      <div className="min-w-0 flex-1 select-text">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="truncate text-sm font-semibold">
                            {c.sku}
                          </span>
                          {assigned?.ruleSetName ? (
                            <span className="inline-flex shrink-0 items-center rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 ring-1 ring-emerald-600/30 dark:text-emerald-300">
                              {assigned.ruleSetName}
                            </span>
                          ) : null}
                          {assigned?.ruleSetName === "Smart Repricing" ? (
                            <span
                              className="inline-flex shrink-0 items-center rounded-full bg-violet-500/20 px-2 py-0.5 text-[11px] font-semibold text-violet-800 ring-1 ring-violet-500/40 dark:text-violet-200"
                              title={c.lastDecision ? `Last decision: ${c.lastDecision}` : "Smart Repricing is live"}
                            >
                              Smart Repricing
                            </span>
                          ) : null}
                          {c.ownsBuyBox ? (
                            <span
                              className="inline-flex shrink-0 items-center rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-black"
                              title="You have the buy box"
                            >
                              BB
                            </span>
                          ) : null}
                          {assigned?.minListPrice != null && assigned.minListPrice > 0 ? (
                            <span className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-800 ring-1 ring-amber-600/30 dark:text-amber-200">
                              Min £{assigned.minListPrice.toFixed(2)}
                            </span>
                          ) : null}
                          {assigned?.maxListPrice != null && assigned.maxListPrice > 0 ? (
                            <span className="inline-flex shrink-0 items-center rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-semibold text-sky-800 ring-1 ring-sky-600/30 dark:text-sky-200">
                              Max £{assigned.maxListPrice.toFixed(2)}
                            </span>
                          ) : null}
                          {assigned?.stayHigh ? (
                            <span className="inline-flex shrink-0 items-center rounded-full bg-violet-500/15 px-2 py-0.5 text-[11px] font-semibold text-violet-800 ring-1 ring-violet-600/30 dark:text-violet-200">
                              Stay high
                            </span>
                          ) : null}
                          {c.asin ? (
                            <>
                              <span
                                className="font-mono text-xs text-[var(--muted-foreground)]"
                                title={c.asin}
                              >
                                ASIN {c.asin}
                              </span>
                              <a
                                href={sellerAmpSasLookupUrl(c.asin)}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="shrink-0 text-xs font-semibold text-sb-accent hover:underline"
                                title="Open in SellerAmp SAS"
                              >
                                SAS
                              </a>
                            </>
                          ) : (
                            <span className="text-xs text-[var(--muted-foreground)]">
                              ASIN —
                            </span>
                          )}
                          <span className="select-none text-xs text-[var(--muted-foreground)]">
                            {stockLabel(c)}
                          </span>
                          <span className="select-none text-xs text-[var(--muted-foreground)]">
                            Sales (30d) {c.activeUnits30d}
                          </span>
                        </div>
                        <div
                          className="mt-0.5 line-clamp-2 select-text text-xs text-[var(--muted-foreground)]"
                          title={c.title ?? undefined}
                        >
                          {c.title ?? "—"}
                        </div>
                        {assigned?.ruleSetName ? (
                          <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">
                            Pricing rule:{" "}
                            <span className="font-semibold text-emerald-400">
                              {assigned.ruleSetName}
                            </span>
                            {assigned.minListPrice != null && assigned.minListPrice > 0 ? (
                              <span className="ml-2 font-semibold text-amber-300">
                                Min £{assigned.minListPrice.toFixed(2)}
                              </span>
                            ) : null}
                            {assigned.maxListPrice != null && assigned.maxListPrice > 0 ? (
                              <span className="ml-2 font-semibold text-sky-300">
                                Max £{assigned.maxListPrice.toFixed(2)}
                              </span>
                            ) : null}
                          </div>
                        ) : isSel ? (
                          <div className="mt-1 text-[10px] text-amber-200/90">
                            Pin this row and click Apply on a saved rule to
                            assign.
                          </div>
                        ) : null}
                      </div>
                      <div className="shrink-0 select-none text-right">
                        <div className="text-sm font-semibold tabular-nums">
                          {fmtCur(c.currentListedPrice)}
                        </div>
                        {summaryFocus === "waitingForBounce"
                          ? (() => {
                              const bounce = (runSummary?.waitingForBouncePrices ?? []).find(
                                (row) =>
                                  row.productId === c.productId ||
                                  (c.asin != null && row.asin === c.asin.toUpperCase()),
                              );
                              if (!bounce) return null;
                              const gap = Math.round((bounce.myPrice - bounce.bestPrice) * 100) / 100;
                              return (
                                <div className="mt-0.5 text-[10px] leading-snug text-[var(--muted-foreground)]">
                                  My price {fmtCur(bounce.myPrice)}
                                  {" · "}
                                  Best price {fmtCur(bounce.bestPrice)}
                                  {" · "}
                                  <span className="font-semibold text-amber-800 dark:text-amber-200">
                                    {fmtCur(gap)} above
                                  </span>
                                </div>
                              );
                            })()
                          : null}
                        <div className="mt-0.5 text-[10px] text-[var(--muted-foreground)]">
                          Profit{" "}
                          <span className="font-medium text-[var(--foreground)] tabular-nums">
                            {exp.profit != null ? fmtCur(exp.profit) : "—"}
                          </span>
                          {" · "}
                          <span title={explain}>ROI</span>{" "}
                          <span
                            className="font-medium text-[var(--foreground)] tabular-nums"
                            title={explain}
                          >
                            {roiDisplayPct != null && Number.isFinite(Number(roiDisplayPct))
                              ? `${Number(roiDisplayPct).toFixed(1)}%`
                              : "—"}
                          </span>
                          <span
                            className="ml-1 text-[11px] font-semibold text-sb-accent/80"
                            title="Where this ROI number came from"
                          >
                            ({roiSourceLabel})
                          </span>
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--muted-foreground)]">
                          COGS{" "}
                          <span className="font-mono text-[var(--foreground)] tabular-nums">
                            {c.expectedCogsPerUnit != null && Number.isFinite(Number(c.expectedCogsPerUnit))
                              ? fmtCur(Number(c.expectedCogsPerUnit))
                              : "—"}
                          </span>
                          {" · "}
                          Fee{" "}
                          <span className="font-mono text-[var(--foreground)] tabular-nums">
                            {c.expectedFeePerUnit != null && Number.isFinite(Number(c.expectedFeePerUnit))
                              ? fmtCur(Number(c.expectedFeePerUnit))
                              : "—"}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--muted-foreground)]">
                          {c.currentListedPriceUpdatedAt
                            ? `refreshed ${new Date(c.currentListedPriceUpdatedAt).toLocaleString()}`
                            : ""}
                        </div>
                      </div>
                    </div>
                    </div>
                    {isPinned ? (
                      <form
                        className="flex flex-wrap items-center gap-2 border-t border-[var(--surface-border)] pt-2"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void saveSkuMin(c.productId);
                        }}
                      >
                        <label className="text-[11px] font-semibold text-[var(--muted-foreground)]">
                          Minimum price
                        </label>
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          inputMode="decimal"
                          value={
                            minDraft[c.productId] ??
                            (assigned?.minListPrice != null ? String(assigned.minListPrice) : "")
                          }
                          onChange={(e) =>
                            setMinDraft((prev) => ({ ...prev, [c.productId]: e.target.value }))
                          }
                          placeholder="Never go below"
                          className="w-32 rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-2 py-1 text-sm tabular-nums"
                        />
                        <button
                          type="submit"
                          disabled={minSaving === c.productId}
                          className="rounded-lg bg-sb-accent px-3 py-1 text-xs font-semibold text-black disabled:opacity-50"
                        >
                          {minSaving === c.productId ? "Saving…" : "Save minimum"}
                        </button>
                        <span className="text-[10px] text-[var(--muted-foreground)]">
                          Repricer will not list this SKU below this price.
                        </span>
                        <label className="text-[11px] font-semibold text-[var(--muted-foreground)]">
                          Maximum price
                        </label>
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          inputMode="decimal"
                          value={
                            maxDraft[c.productId] ??
                            (assigned?.maxListPrice != null ? String(assigned.maxListPrice) : "")
                          }
                          onChange={(e) =>
                            setMaxDraft((prev) => ({ ...prev, [c.productId]: e.target.value }))
                          }
                          placeholder="Never go above"
                          className="w-32 rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-2 py-1 text-sm tabular-nums"
                        />
                        <button
                          type="button"
                          disabled={maxSaving === c.productId}
                          onClick={() => void saveSkuMax(c.productId)}
                          className="rounded-lg border border-[var(--surface-border)] px-3 py-1 text-xs font-semibold text-[var(--foreground)] disabled:opacity-50"
                        >
                          {maxSaving === c.productId ? "Saving…" : "Save maximum"}
                        </button>
                        <span className="text-[10px] text-[var(--muted-foreground)]">
                          Repricer will not list this SKU above this price.
                        </span>
                        {!assigned?.ruleSetId ? (
                          <>
                            <label className="text-[11px] font-semibold text-[var(--muted-foreground)]">
                              Set price
                            </label>
                            <input
                              type="number"
                              min="0.01"
                              step="0.01"
                              inputMode="decimal"
                              value={priceDraft[c.productId] ?? ""}
                              onChange={(e) =>
                                setPriceDraft((prev) => ({ ...prev, [c.productId]: e.target.value }))
                              }
                              placeholder="Push to Amazon"
                              className="w-32 rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-2 py-1 text-sm tabular-nums"
                            />
                            <button
                              type="button"
                              disabled={priceSaving === c.productId}
                              onClick={() => void pushFixedPrice(c.productId)}
                              className="rounded-lg border border-[var(--surface-border)] px-3 py-1 text-xs font-semibold text-[var(--foreground)] disabled:opacity-50"
                            >
                              {priceSaving === c.productId ? "Pushing…" : "Push price"}
                            </button>
                          </>
                        ) : (
                          <span className="text-[10px] text-[var(--muted-foreground)]">
                            Remove the pricing rule to set a fixed Amazon price.
                          </span>
                        )}
                        <button
                          type="button"
                          className="rounded-lg border border-violet-500/40 px-3 py-1 text-xs font-semibold text-violet-200"
                          onClick={() =>
                            void toggleSmart(
                              c.productId,
                              assigned?.ruleSetName !== "Smart Repricing",
                            )
                          }
                        >
                          {assigned?.ruleSetName === "Smart Repricing"
                            ? "Turn off Smart Repricing"
                            : "Activate Smart Repricing"}
                        </button>
                        {assigned?.ruleSetName === "Smart Repricing" ? (
                          <label className="flex items-center gap-2 text-[11px] font-semibold text-[var(--muted-foreground)]">
                            <input
                              type="checkbox"
                              checked={Boolean(assigned.stayHigh)}
                              onChange={(e) => void setStayHigh(c.productId, e.target.checked)}
                              className="h-4 w-4 accent-[var(--sb-accent)]"
                            />
                            Stay high and do not match the Buy Box
                          </label>
                        ) : null}
                      </form>
                    ) : null}
                  </div>
                );
              })}
              {candidates.length === 0 ? (
                <div className="text-sm text-[var(--muted-foreground)]">
                  No SKUs match your search.
                </div>
              ) : null}
            </div>
          )}
          {!loading && candidateTotal > 0 ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--surface-border)] pt-4 text-sm text-[var(--muted-foreground)]">
              <span>
                Showing {(candidatePage - 1) * CANDIDATE_PAGE_SIZE + 1}–
                {Math.min(candidatePage * CANDIDATE_PAGE_SIZE, candidateTotal)}{" "}
                of {candidateTotal}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={candidatePage <= 1}
                  onClick={() => setCandidatePage((p) => Math.max(1, p - 1))}
                  className="rounded-lg border border-[var(--surface-border)] px-3 py-1.5 text-sm font-semibold text-[var(--foreground)] hover:bg-[var(--foreground)]/5 disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="tabular-nums text-[var(--foreground)]">
                  Page {candidatePage} / {candidatePageCount}
                </span>
                <button
                  type="button"
                  disabled={candidatePage >= candidatePageCount}
                  onClick={() => setCandidatePage((p) => p + 1)}
                  className="rounded-lg border border-[var(--surface-border)] px-3 py-1.5 text-sm font-semibold text-[var(--foreground)] hover:bg-[var(--foreground)]/5 disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="rounded-2xl border border-[var(--surface-border)] bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
                Repricer log
              </h2>
              <p className="mt-1 text-sm text-[var(--muted-foreground)]">
                Only real activity: Amazon listing updates, dry runs that would
                change price, skips that need your attention, and errors.
                Routine &quot;no change&quot; checks are hidden. Hover a message
                for the raw server text. Refresh to reload.
              </p>
              {repricerLastEngineAt ? (
                <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                  Last repricer run:{" "}
                  <span className="font-medium text-[var(--foreground)] tabular-nums">
                    {new Date(repricerLastEngineAt).toLocaleString()}
                  </span>
                </p>
              ) : null}
            </div>
            <button
              type="button"
              onClick={loadLogs}
              className="rounded-lg border border-[var(--surface-border)] bg-transparent px-3 py-2 text-sm font-semibold text-[var(--foreground)] hover:bg-[var(--foreground)]/5"
            >
              {logsLoading ? "Refreshing…" : "Refresh"}
            </button>
          </div>

          <div className="mt-3 max-h-[min(60vh,560px)] overflow-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--surface-border)] text-[10px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
                  <th className="py-2 pr-2 w-10" />
                  <th className="py-2 pr-3">Time (last check)</th>
                  <th className="py-2 pr-3">ASIN</th>
                  <th className="py-2 pr-3">Event</th>
                  <th className="py-2 pr-3">Message</th>
                  <th className="py-2 pl-3">Price</th>
                </tr>
              </thead>
              <tbody>
                {visibleLogs.map((l) => {
                  const effectiveNext =
                    l.nextPrice != null
                      ? l.nextPrice
                      : l.prevPrice != null &&
                          logRowImpliesFlatPriceForDisplay(l.message)
                        ? l.prevPrice
                        : null;
                  const delta =
                    l.prevPrice != null &&
                    effectiveNext != null &&
                    Number.isFinite(effectiveNext - l.prevPrice)
                      ? effectiveNext - l.prevPrice
                      : null;
                  return (
                    <tr
                      key={l.id}
                      className="border-b border-[var(--surface-border)] last:border-b-0"
                    >
                      <td className="py-2 pr-2 align-middle">
                        {l.imageUrl ? (
                          <img
                            src={l.imageUrl}
                            alt={l.asin ?? l.sku}
                            className="h-8 w-8 rounded-md object-cover ring-1 ring-[var(--surface-border)]"
                            loading="lazy"
                            referrerPolicy="no-referrer"
                            title={l.asin ?? l.sku}
                          />
                        ) : (
                          <div
                            className="h-8 w-8 rounded-md bg-[var(--background)] ring-1 ring-[var(--surface-border)]"
                            title={l.asin ?? l.sku}
                          />
                        )}
                      </td>
                      <td className="py-2 pr-3 whitespace-nowrap text-[10px] text-[var(--muted-foreground)]">
                        {new Date(
                          l.lastCheckedAt ?? l.createdAt,
                        ).toLocaleString()}
                      </td>
                      <td
                        className="py-2 pr-3 font-mono text-[10px] text-[var(--muted-foreground)]"
                        title={l.asin ?? undefined}
                      >
                        {l.asin ? `ASIN ${l.asin}` : "ASIN —"}
                      </td>
                      <td
                        className="py-2 pr-3 text-[10px] font-medium text-[var(--foreground)]"
                        title={l.message}
                      >
                        {repricerEventLabel(l)}
                      </td>
                      <td
                        className="py-2 pr-3 max-w-[min(28rem,55vw)] text-[var(--muted-foreground)]"
                        title={l.message}
                      >
                        {displayRepricerLogMessage(l.message)}
                      </td>
                      <td className="py-2 pl-3 tabular-nums">
                        {l.prevPrice != null || l.nextPrice != null ? (
                          <div className="flex items-center justify-start gap-2">
                            {delta != null && delta !== 0 ? (
                              <span
                                className={`inline-flex items-center gap-1 text-[10px] font-semibold ${
                                  delta > 0
                                    ? "text-emerald-400"
                                    : "text-red-400"
                                }`}
                                title="Change from previous price"
                              >
                                <span aria-hidden="true">
                                  {delta > 0 ? "▲" : "▼"}
                                </span>
                                <span>{fmtCur(Math.abs(delta))}</span>
                              </span>
                            ) : delta === 0 ? (
                              <span className="text-[10px] text-[var(--muted-foreground)]">
                                —
                              </span>
                            ) : null}
                            <span>
                              {`${fmtCur(l.prevPrice)} → ${effectiveNext != null ? fmtCur(effectiveNext) : "—"}`}
                            </span>
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  );
                })}
                {visibleLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-4 text-sm">
                      {logsLoadErr ? (
                        <span className="text-amber-400">{logsLoadErr}</span>
                      ) : logsLoading ? (
                        <span className="text-[var(--muted-foreground)]">
                          Loading…
                        </span>
                      ) : logs.length > 0 ? (
                        <span className="text-[var(--muted-foreground)]">
                          No listing changes or alerts in the loaded history —
                          only routine &quot;no change&quot; / no-buy-box checks
                          were returned, and those are hidden here.
                        </span>
                      ) : repricerLastEngineAt ? (
                        <span className="text-[var(--muted-foreground)]">
                          No log rows returned (table may be empty in the
                          database). Last engine touch:{" "}
                          {new Date(repricerLastEngineAt).toLocaleString()}
                        </span>
                      ) : (
                        <span className="text-[var(--muted-foreground)]">
                          No rows yet. If the repricer has run, the database may
                          have no log history for this org (e.g. after a bad
                          deploy). Run the worker and tap Refresh.
                        </span>
                      )}
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {ruleModalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-2 sm:p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => !savingRules && setRuleModalOpen(false)}
        >
          <div
            className="flex max-h-[min(100dvh-0.5rem,920px)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--surface-border)] bg-[var(--surface)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 border-b border-[var(--surface-border)] p-4 sm:p-5">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <h2 className="text-lg font-semibold text-[var(--foreground)]">
                    Pricing rules
                  </h2>
                  <p className="mt-1 text-sm text-[var(--muted-foreground)]">
                    Safety first: strict bounds. No Amazon price updates are
                    sent until explicitly enabled. Every rule also steps the
                    price up 3% every 6–12 hours, and stops at the lower of
                    your max price and 1.1–1.2× the Keepa 90-day average.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => !savingRules && setRuleModalOpen(false)}
                  className="shrink-0 rounded-lg border border-[var(--surface-border)] px-3 py-1.5 text-sm text-[var(--foreground)] hover:bg-[var(--foreground)]/5"
                >
                  Close
                </button>
              </div>

              <label className="mt-4 flex flex-col gap-1">
                <span className="text-xs font-medium text-[var(--muted-foreground)]">
                  Preset name
                </span>
                <input
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="e.g. Holiday buy box"
                  className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
                />
              </label>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setRuleTab(0)}
                  className={`max-w-[10rem] truncate rounded-lg px-3 py-2 text-sm font-semibold ${
                    ruleTab === 0
                      ? "bg-sb-accent text-black"
                      : "border border-[var(--surface-border)] text-[var(--foreground)]"
                  }`}
                  title={ruleTabLabel(0)}
                >
                  {ruleTabLabel(0)}
                </button>
                {showSecondRule ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setRuleTab(1)}
                      className={`max-w-[10rem] truncate rounded-lg px-3 py-2 text-sm font-semibold ${
                        ruleTab === 1
                          ? "bg-sb-accent text-black"
                          : "border border-[var(--surface-border)] text-[var(--foreground)]"
                      }`}
                      title={ruleTabLabel(1)}
                    >
                      {ruleTabLabel(1)}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowSecondRule(false);
                        setRuleTab(0);
                        setRule2(defaultRule({ strategy: "" }));
                      }}
                      className="rounded-lg border border-[var(--surface-border)] px-2 py-2 text-xs text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/5"
                      title="Remove second step"
                    >
                      Remove
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setShowSecondRule(true);
                      setRuleTab(1);
                    }}
                    className="flex h-10 w-10 items-center justify-center rounded-lg border border-dashed border-[var(--surface-border)] text-lg font-bold text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/5"
                    aria-label="Add another rule step"
                  >
                    +
                  </button>
                )}
              </div>

              <label className="mt-3 flex flex-col gap-1">
                <span className="text-xs font-medium text-[var(--muted-foreground)]">
                  Name for this step (shown on tab after save)
                </span>
                <input
                  value={ruleTab === 0 ? rule1.label : rule2.label}
                  onChange={(e) =>
                    ruleTab === 0
                      ? setRule1((p) => ({ ...p, label: e.target.value }))
                      : setRule2((p) => ({ ...p, label: e.target.value }))
                  }
                  placeholder={
                    ruleTab === 0 ? "e.g. Launch pricing" : "e.g. Steady state"
                  }
                  className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
                />
              </label>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 sm:px-5">
              <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {ruleTab === 0
                  ? renderRuleFields(rule1, setRule1)
                  : renderRuleFields(rule2, setRule2)}
              </div>

              <div className="mt-6 border-t border-[var(--surface-border)] pt-4">
                <label className="flex flex-col gap-1 sm:max-w-xs">
                  <span className="text-xs font-medium text-[var(--muted-foreground)]">
                    Rule duration (days)
                  </span>
                  <input
                    value={
                      ruleTab === 0 ? rule1.durationDays : rule2.durationDays
                    }
                    onChange={(e) =>
                      ruleTab === 0
                        ? setRule1((p) => ({
                            ...p,
                            durationDays: e.target.value,
                          }))
                        : setRule2((p) => ({
                            ...p,
                            durationDays: e.target.value,
                          }))
                    }
                    placeholder="e.g. 7"
                    className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
                  />
                </label>
              </div>

              <div className="mt-3 border-t border-[var(--surface-border)] pt-4">
                <h3 className="text-sm font-semibold text-[var(--foreground)]">
                  Then switch preset
                </h3>
                <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                  After this many days, optionally switch to another saved
                  pricing rule (for example, after a launch period).
                </p>
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-[var(--muted-foreground)]">
                      After (days)
                    </span>
                    <input
                      value={chainAfterDays}
                      onChange={(e) => setChainAfterDays(e.target.value)}
                      placeholder="e.g. 14 — leave empty to disable"
                      className="rounded-lg border border-[var(--surface-border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] outline-none focus:ring-2 focus:ring-sb-accent/40"
                    />
                  </label>
                  <label className="flex flex-col gap-1 sm:col-span-1">
                    <span className="text-xs font-medium text-[var(--muted-foreground)]">
                      Use pricing rule
                    </span>
                    <select
                      value={followUpRuleSetId}
                      onChange={(e) => setFollowUpRuleSetId(e.target.value)}
                      className="sb-select rounded-lg border border-[var(--surface-border)] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-sb-accent/40"
                    >
                      <option value="">— None —</option>
                      {chainTargetOptions.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name || "Untitled"}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              <label className="mt-4 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={applyPresetToRepricer}
                  onChange={(e) => setApplyPresetToRepricer(e.target.checked)}
                />
                <span className="text-xs text-[var(--muted-foreground)]">
                  Apply this preset to repricing (set as active). You can save
                  without applying.
                </span>
              </label>
            </div>

            <div className="shrink-0 border-t border-[var(--surface-border)] p-4 sm:p-5">
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRuleModalOpen(false)}
                  disabled={savingRules}
                  className="rounded-lg border border-[var(--surface-border)] px-4 py-2 text-sm font-semibold text-[var(--foreground)] hover:bg-[var(--foreground)]/5 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveRules}
                  disabled={savingRules}
                  className="rounded-lg bg-sb-accent px-4 py-2 text-sm font-semibold text-black disabled:opacity-50"
                >
                  {savingRules ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {repricerBuild && (
        <div className="mx-auto w-full max-w-6xl px-1 pb-2 text-[10px] text-[var(--muted-foreground)]">
          Repricer API build:{" "}
          <span className="font-mono">{repricerBuild.slice(0, 12)}</span>
        </div>
      )}
    </div>
  );
}
