"use client";

import { CircleAlert, LoaderCircle, Play, Plus, RefreshCw, ShoppingBag, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { MarketCallPanel } from "@/components/market-call-panel";
import { MarketHistoryPanel } from "@/components/market-history-panel";
import {
  countByCategory,
  DEFAULT_MARKET_FILTER,
  filterAndSortListings,
  type MarketFilter,
  type MarketSort,
} from "@/src/lib/market-filter";
import { CATEGORY_META, CATEGORY_ORDER } from "@/src/lib/providers";
import type { ApiCategory } from "@/src/lib/types";

interface MyListing extends Listing {
  stats: { todayCalls: number; weekCalls: number; totalCalls: number; credits: number };
  estimatedRevenueKrw: number;
}

const inputClass =
  "w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm outline-none transition focus:border-accent/60 focus:ring-2 focus:ring-accent/20";

/** 이 나이를 넘긴 서버 초기 데이터는 낡았다고 보고 한 번 다시 읽는다(서버 캐시 TTL 과 같다). */
export const MARKET_CLIENT_STALE_MS = 30_000;

interface Listing {
  id: string;
  ownerLabel: string;
  name: string;
  description: string;
  category: ApiCategory;
  endpointUrl: string;
  method: "GET" | "POST";
  creditsPerCall: number;
  creditValueKrw: number;
  freeDailyLimit: number;
  callCount: number;
  createdAt: number;
  payoutUrl: string | null;
  docsUrl: string | null;
  status: "active" | "paused";
}

/** 서버 컴포넌트(`/market`)가 넘기는 초기 데이터. 공개 필드만 담겨 있다. */
export interface MarketInitialData {
  listings: Listing[];
  /** 서버가 목록을 읽은 지 지난 시간(ms). 캐시에서 왔으면 그 나이다. */
  ageMs: number;
  cached: boolean;
  /** 인스턴스 간 공유 캐시에서 왔는지, 이 인스턴스 캐시로 폴백했는지. */
  source?: "shared" | "process";
  /** 저장소 조회 실패로 빈 목록을 받은 경우. */
  degraded: boolean;
}

function chipClass(active: boolean): string {
  return `inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition ${
    active
      ? "border-accent/40 bg-accent-soft font-semibold text-accent"
      : "border-line bg-panel-2 text-muted hover:text-ink"
  }`;
}

export function MarketBoard({ initial = null }: { initial?: MarketInitialData | null } = {}) {
  const [listings, setListings] = useState<Listing[]>(initial?.listings ?? []);
  const [mine, setMine] = useState<MyListing[]>([]);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  // 서버가 목록을 실어 보냈으면 로딩 표시 없이 바로 그린다.
  const [loading, setLoading] = useState(initial === null);
  /** 목록이 어디서 왔는지 — 화면에 지연 여부를 숨기지 않고 알린다. */
  const [dataSource, setDataSource] = useState<"server" | "cache" | "client">(
    initial ? (initial.cached ? "cache" : "server") : "client",
  );
  /** 어떤 캐시 계층인지(인스턴스 간 공유 / 이 인스턴스). */
  const [dataSourceLayer, setDataSourceLayer] = useState<"shared" | "process">(initial?.source ?? "process");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<ApiCategory>("custom");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [credits, setCredits] = useState("1");
  const [freeLimit, setFreeLimit] = useState("20");
  const [payoutUrl, setPayoutUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [openCallId, setOpenCallId] = useState<string | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [filter, setFilter] = useState<MarketFilter>(DEFAULT_MARKET_FILTER);

  /** 목록만 따로 읽는다. 서버 초기 데이터가 신선하면 마운트 때 부르지 않는다. */
  const loadListings = useCallback(async (fresh = false) => {
    setLoading(true);
    try {
      const listResponse = await fetch(`/api/market/listings${fresh ? "?fresh=1" : ""}`, { cache: "no-store" });
      if (!listResponse.ok) throw new Error("listings_unavailable");
      const listData = (await listResponse.json()) as { listings: Listing[]; source?: "shared" | "process" };
      setListings(listData.listings ?? []);
      setDataSource("client");
      setDataSourceLayer(listData.source === "shared" ? "shared" : "process");
      setMessage((current) => (current?.text === "목록을 불러오지 못했습니다." ? null : current));
    } catch {
      setMessage({ kind: "error", text: "목록을 불러오지 못했습니다." });
    } finally {
      setLoading(false);
    }
  }, []);

  /** 세션과 내 목록. 목록 표시를 막지 않는다(실패해도 공개 목록은 그대로 보인다). */
  const loadSession = useCallback(async () => {
    try {
      const sessionResponse = await fetch("/api/auth/session", { cache: "no-store" });
      const session = (await sessionResponse.json()) as { authenticated: boolean };
      setSignedIn(session.authenticated);
      if (!session.authenticated) {
        setMine([]);
        return;
      }
      const mineResponse = await fetch("/api/market/listings/mine", { cache: "no-store" });
      if (mineResponse.ok) {
        const mineData = (await mineResponse.json()) as { listings: MyListing[] };
        setMine(mineData.listings ?? []);
      }
    } catch {
      setSignedIn((current) => current ?? false);
    }
  }, []);

  const refresh = useCallback(
    async (fresh = true) => {
      await Promise.all([loadListings(fresh), loadSession()]);
    },
    [loadListings, loadSession],
  );

  useEffect(() => {
    void (async () => {
      await loadSession();
      // 서버가 최근에 읽은 목록을 보냈으면 그대로 그리고, 낡았거나(30초 이상) 실패했으면 한 번 더 읽는다.
      if (initial === null || initial.degraded || initial.ageMs >= MARKET_CLIENT_STALE_MS) {
        await loadListings(false);
      }
    })();
    // 초기 데이터는 서버 렌더에서 한 번만 온다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/market/listings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          description,
          category,
          endpointUrl,
          creditsPerCall: Number(credits),
          freeDailyLimit: Number(freeLimit),
          payoutUrl: payoutUrl.trim() || null,
        }),
      });
      const data = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!response.ok) {
        setMessage({ kind: "error", text: data?.error?.message ?? "등록하지 못했습니다." });
        return;
      }
      setMessage({ kind: "ok", text: "마켓에 올렸습니다." });
      setName("");
      setDescription("");
      setEndpointUrl("");
      setPayoutUrl("");
      await refresh(true);
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(listing: MyListing, status: "active" | "paused") {
    await fetch(`/api/market/listings/${listing.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    });
    await refresh(true);
  }

  const visible = useMemo(() => filterAndSortListings(listings, filter), [listings, filter]);
  const counts = useMemo(() => countByCategory(listings), [listings]);
  const filterActive = filter.category !== "all" || filter.freeOnly;

  return (
    <div className="mx-auto max-w-5xl px-5 pb-16 pt-8">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">공식 API 공유 마켓</p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight">내가 만든 API를 필요한 사람에게</h1>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
            본인이 소유·개발한 API만 올릴 수 있습니다. 호출당 크레딧과 일일 무료 한도를 정하고, 사용량·예상 수익을
            확인하세요. 결제 정보는 받지 않고 후원·어필리에이트 링크만 연결합니다.
          </p>
        </div>
        <button
          className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-panel px-3 py-2 text-xs text-muted hover:text-ink"
          onClick={() => void refresh(true)}
          type="button"
        >
          <RefreshCw className="h-3.5 w-3.5" /> 새로고침
        </button>
      </div>

      {message ? (
        <p
          className={`mb-4 flex items-center gap-2 rounded-xl border px-4 py-2.5 text-xs ${
            message.kind === "ok" ? "border-accent/30 bg-accent-soft text-accent" : "border-bad/30 bg-bad-soft text-bad"
          }`}
        >
          <CircleAlert className="h-4 w-4" /> {message.text}
        </p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <section className="space-y-3">
          <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold">
            <ShoppingBag className="h-4 w-4 text-accent" /> 공개된 API ({filterActive ? `${visible.length} / ${listings.length}` : listings.length})
            <span className="ml-auto text-[10px] font-normal text-muted" data-testid="market-data-source">
              {loading
                ? "새로 불러오는 중…"
                : dataSource === "cache"
                  ? `${dataSourceLayer === "shared" ? "공유 캐시" : "인스턴스 캐시"}에서 바로 표시 · 최대 30초 지연`
                  : dataSource === "server"
                    ? "서버에서 바로 읽은 목록"
                    : "방금 새로 불러온 목록"}
            </span>
          </h2>

          <div className="space-y-2 rounded-2xl border border-line bg-panel p-3">
            <div className="flex flex-wrap gap-1.5">
              <button
                aria-pressed={filter.category === "all"}
                className={chipClass(filter.category === "all")}
                onClick={() => setFilter((current) => ({ ...current, category: "all" }))}
                type="button"
              >
                전체 <span className="mono text-[10px] opacity-70">{counts.all}</span>
              </button>
              {CATEGORY_ORDER.map((key) => (
                <button
                  aria-pressed={filter.category === key}
                  className={chipClass(filter.category === key)}
                  key={key}
                  onClick={() => setFilter((current) => ({ ...current, category: key }))}
                  type="button"
                >
                  {CATEGORY_META[key].label} <span className="mono text-[10px] opacity-70">{counts[key]}</span>
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel-2 px-2.5 py-1.5 text-[11px] text-muted">
                <input
                  checked={filter.freeOnly}
                  className="h-3 w-3 accent-emerald-500"
                  onChange={(e) => setFilter((current) => ({ ...current, freeOnly: e.target.checked }))}
                  type="checkbox"
                />
                무료 호출만
              </label>
              <select
                aria-label="정렬"
                className="rounded-lg border border-line bg-panel-2 px-2 py-1.5 text-[11px] text-muted outline-none focus:border-accent/60"
                onChange={(e) => setFilter((current) => ({ ...current, sort: e.target.value as MarketSort }))}
                value={filter.sort}
              >
                <option value="newest">최신순</option>
                <option value="popular">인기순 (호출 많은 순)</option>
                <option value="name">이름순 (가나다)</option>
              </select>
              {filterActive ? (
                <button
                  className="inline-flex items-center gap-1 text-[10px] text-accent underline decoration-dotted underline-offset-4"
                  onClick={() => setFilter((current) => ({ ...current, category: "all", freeOnly: false }))}
                  type="button"
                >
                  필터 초기화
                </button>
              ) : null}
              <span className="ml-auto text-[10px] text-muted">
                표시 {visible.length} / 전체 {listings.length}
              </span>
            </div>
          </div>

          {loading && listings.length === 0 ? (
            <p className="flex items-center gap-2 rounded-2xl border border-line bg-panel px-4 py-10 text-xs text-muted">
              <LoaderCircle className="h-4 w-4 animate-spin" /> 불러오는 중…
            </p>
          ) : listings.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-line bg-panel px-6 py-12 text-center text-xs text-muted">
              아직 공개된 API 가 없습니다. 첫 번째로 올려 보세요.
            </p>
          ) : visible.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-line bg-panel px-6 py-12 text-center text-xs text-muted">
              이 조건에 맞는 API 가 없습니다. 필터를 바꿔 보세요.
            </p>
          ) : (
            visible.map((listing) => (
              <article className="rounded-2xl border border-line bg-panel p-4" key={listing.id}>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-semibold">{listing.name}</p>
                  <span className="rounded-md border border-line bg-panel-2 px-1.5 py-0.5 text-[10px] text-muted">
                    {CATEGORY_META[listing.category]?.label ?? listing.category}
                  </span>
                  <span className="mono rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent">
                    무료 {listing.freeDailyLimit}회/일 · {listing.creditsPerCall}크레딧/호출
                  </span>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-muted">{listing.description || "설명 없음"}</p>
                <p className="mono mt-2 truncate text-[10px] text-muted">{listing.endpointUrl}</p>
                <div className="mt-2 flex flex-wrap items-center gap-3 text-[10px] text-muted">
                  <span>올린 사람 {listing.ownerLabel || "익명"}</span>
                  <span className="mono">호출 {listing.callCount.toLocaleString()}회</span>
                  {listing.docsUrl ? (
                    <a className="underline decoration-dotted underline-offset-4" href={listing.docsUrl} rel="noreferrer" target="_blank">
                      문서
                    </a>
                  ) : null}
                  {listing.payoutUrl ? (
                    <a className="underline decoration-dotted underline-offset-4" href={listing.payoutUrl} rel="noreferrer" target="_blank">
                      후원하기
                    </a>
                  ) : null}
                  <button
                    className="ml-auto inline-flex items-center gap-1 rounded-md border border-line bg-panel-2 px-2 py-1 text-[10px] text-muted hover:text-ink"
                    onClick={() => setOpenCallId((current) => (current === listing.id ? null : listing.id))}
                    type="button"
                  >
                    <Play className="h-2.5 w-2.5" />
                    {openCallId === listing.id ? "닫기" : "호출 시험"}
                  </button>
                </div>
                {openCallId === listing.id ? (
                  <MarketCallPanel
                    listing={listing}
                    onCalled={() => setHistoryRevision((current) => current + 1)}
                    signedIn={signedIn}
                  />
                ) : null}
              </article>
            ))
          )}
        </section>

        <div className="space-y-4">
          {signedIn ? <MarketHistoryPanel revision={historyRevision} signedIn={signedIn} /> : null}

          <form className="rounded-3xl border border-line bg-panel p-5" onSubmit={create}>
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              <Plus className="h-4 w-4 text-accent" /> 내 API 올리기
            </h2>
            {signedIn === false ? (
              <p className="mt-2 text-[11px] text-muted">로그인하면 올릴 수 있습니다.</p>
            ) : null}
            <div className="mt-3 space-y-2">
              <input className={inputClass} onChange={(e) => setName(e.target.value)} placeholder="이름 (예: 우리 회사 날씨 API)" required value={name} />
              <textarea
                className={`${inputClass} min-h-[70px]`}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="무엇을 하는 API 인지 한두 줄로"
                value={description}
              />
              <select className={inputClass} onChange={(e) => setCategory(e.target.value as ApiCategory)} value={category}>
                {CATEGORY_ORDER.map((key) => (
                  <option key={key} value={key}>
                    {CATEGORY_META[key].label}
                  </option>
                ))}
              </select>
              <input
                className={inputClass}
                onChange={(e) => setEndpointUrl(e.target.value)}
                placeholder="https://api.mydomain.com/v1/..."
                required
                type="url"
                value={endpointUrl}
              />
              <div className="grid grid-cols-2 gap-2">
                <label className="text-[10px] text-muted">
                  호출당 크레딧
                  <input className={`${inputClass} mt-1`} min={0} onChange={(e) => setCredits(e.target.value)} type="number" value={credits} />
                </label>
                <label className="text-[10px] text-muted">
                  일일 무료
                  <input className={`${inputClass} mt-1`} min={0} onChange={(e) => setFreeLimit(e.target.value)} type="number" value={freeLimit} />
                </label>
              </div>
              <input
                className={inputClass}
                onChange={(e) => setPayoutUrl(e.target.value)}
                placeholder="후원/어필리에이트 링크 (선택)"
                type="url"
                value={payoutUrl}
              />
            </div>
            <button
              className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
              disabled={busy || signedIn === false}
              type="submit"
            >
              {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              마켓에 올리기
            </button>
          </form>

          <div className="rounded-3xl border border-line bg-panel p-5">
            <h2 className="text-sm font-semibold">내가 올린 API</h2>
            {mine.length === 0 ? (
              <p className="mt-2 text-[11px] text-muted">아직 없습니다.</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {mine.map((listing) => (
                  <li className="rounded-xl border border-line bg-panel-2 p-3" key={listing.id}>
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-[11px] font-semibold">{listing.name}</p>
                      <button
                        className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[10px] text-muted hover:text-ink"
                        onClick={() => void setStatus(listing, listing.status === "active" ? "paused" : "active")}
                        type="button"
                      >
                        <Square className="h-2.5 w-2.5" />
                        {listing.status === "active" ? "중지" : "공개"}
                      </button>
                    </div>
                    <p className="mono mt-1 text-[10px] text-muted">
                      오늘 {listing.stats.todayCalls} · 주 {listing.stats.weekCalls} · 누적 {listing.stats.totalCalls}
                    </p>
                    <p className="mt-0.5 text-[10px] text-accent">예상 수익 {listing.estimatedRevenueKrw.toLocaleString()}원</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
