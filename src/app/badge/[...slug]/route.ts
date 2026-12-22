import { NextRequest, after } from "next/server";
import { generateBadge } from "@/lib/badge";
import { findSiteBySlug } from "@/lib/site-service";
import {
  bufferHit, getBufferedCount, getBufferedTotal,
  getCachedSite, cacheSite, getCountSnapshot,
  type CountSnapshot,
} from "@/lib/hit-buffer";
import { createHash } from "crypto";
import { todayKST } from "@/lib/format";
import { appHost } from "@/lib/utils";
import { isBotRequest } from "@/lib/bot";
import type { Site } from "@/lib/site-service";

export const runtime = "nodejs";

const VALID_BADGE_TYPES = ["total", "today", "weekly", "monthly"] as const;
type BadgeType = typeof VALID_BADGE_TYPES[number];

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string[] }> }
) {
  const { slug: slugParts } = await params;
  const joined = slugParts.join("/").replace(/\.svg$/, "");
  const isDark = joined.endsWith("-dark");
  const slug = (isDark ? joined.slice(0, -5) : joined).trim();

  if (!slug) {
    return new Response("Missing slug", { status: 400 });
  }

  // 1) site 조회: KV 캐시 → miss면 Neon fallback + 캐싱
  let site = await getCachedSite<Site>(slug);
  if (!site) {
    site = (await findSiteBySlug(slug)) ?? null;
    if (!site) return new Response("Not found", { status: 404 });
    await cacheSite(slug, site);
  }

  const urlObj = new URL(request.url);
  const viewOnly = urlObj.searchParams.get("view") === "true";

  // 히트 기록(Redis dedup-체크 + pipeline, 왕복 2회)은 응답 critical path 밖으로 뺌 —
  // 이번 요청의 카운트엔 살짝 늦게 반영되지만(다음 로드부턴 정상 반영) 배지 자체는
  // 그만큼 빨리 응답됨. verified 갱신도 이 안에서 비동기로 처리.
  if (!viewOnly) {
    const siteForHit = site;
    after(() => recordHit(request, siteForHit, slug));
  }

  // 2) 카운트: KV 스냅샷 + 버퍼 증분 (Neon 안 침)
  const counts = await resolveCounts(site);

  const svg = generateBadge(...buildBadgeArgs(urlObj, site, counts, isDark));

  const maxAge = viewOnly ? 30 : 5;

  return new Response(svg, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": `public, max-age=${maxAge}, s-maxage=${maxAge}, stale-while-revalidate=60`,
      "ETag": `"${counts.total}-${counts.today}"`,
    },
  });
}

/** 히트 버퍼링 + (첫 유입이면) referer 기반 사이트 인증. 인증되면 갱신된 site 반환 */
async function recordHit(request: NextRequest, site: Site, slug: string): Promise<Site> {
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown";
  const today = todayKST();
  const salt = process.env.IP_HASH_SALT || "m1k-default-salt";
  const ipHash = createHash("sha256")
    .update(`${ip}:${site.id}:${today}:${salt}`)
    .digest("hex");

  const ua = request.headers.get("user-agent") || "";
  const referer = request.headers.get("referer") || null;
  const nowKST = new Date(Date.now() + 9 * 60 * 60 * 1000);

  // 로봇·데이터센터 요청은 세지 않는다. 아래 인증(verify)은 그대로 둔다.
  if (!isBotRequest(request.headers)) await bufferHit({
    siteId: site.id,
    ipHash,
    country: request.headers.get("x-vercel-ip-country") || null,
    city: request.headers.get("x-vercel-ip-city") || null,
    device: parseDevice(ua),
    browser: parseBrowser(ua),
    os: parseOS(ua),
    referer,
    date: today,
    hourKST: nowKST.getUTCHours(),
  });

  // verify 체크 → 사이트당 1회뿐이므로 즉시 처리.
  // isNew 를 조건에 걸면 안 된다: 그날 첫 요청이 referer 없이 오면(curl·프리페치·
  // 이미지 프록시) 그게 dedup 슬롯을 먹고, 정작 사이트에서 온 진짜 방문은
  // isNew=false 라 인증 기회를 못 얻는다 — 실제로 그래서 하루 종일
  // "뱃지를 심으면 방문자 추적이 시작돼요"가 떠 있었다. verifyByReferer 는
  // 호스트가 맞을 때만 쓰고, 한 번 붙으면 site.verified 로 더 안 들어온다.
  if (!site.verified && site.url) {
    if (referer) return verifyByReferer(site, slug, referer);
    // GitHub 은 README 이미지를 camo 프록시로 대신 받아오면서 referer 를 지운다.
    // 그래서 GitHub 에 심은 뱃지는 위 경로로는 영영 인증되지 않는다.
    if (isGithubCamo(ua)) return verifyByCamo(site, slug);
  }
  return site;
}

/** referer 호스트가 사이트 호스트(또는 서브도메인)면 verified 처리 */
async function verifyByReferer(site: Site, slug: string, referer: string): Promise<Site> {
  try {
    const refererHost = new URL(referer).hostname;
    const siteHost = new URL(site.url!).hostname;
    if (refererHost !== siteHost && !refererHost.endsWith(`.${siteHost}`)) return site;
    return markVerified(site, slug);
  } catch {
    return site;
  }
}

function isGithubCamo(ua: string): boolean {
  return /github-camo/i.test(ua);
}

/**
 * GitHub 에 심은 뱃지 인증.
 *
 * camo 요청에는 referer 가 없으니 UA 만으로는 아무나 흉내낼 수 있다. 그래서 UA 는
 * 입구로만 쓰고, 실제 판단은 등록된 GitHub 페이지를 직접 읽어서 한다. camo URL 은
 * `/<hmac>/<원본 URL 을 hex 로 인코딩한 값>` 꼴이라, 페이지에서 hex 를 풀면 그 뱃지가
 * 정말 그 페이지에 박혀 있는지 확인할 수 있다.
 */
async function verifyByCamo(site: Site, slug: string): Promise<Site> {
  try {
    const siteUrl = new URL(site.url!);
    // 임의 주소를 대신 긁어주는 통로가 되지 않도록 GitHub 으로만 나간다.
    if (siteUrl.hostname !== "github.com" && siteUrl.hostname !== "www.github.com") return site;

    const res = await fetch(siteUrl.toString(), {
      headers: { "User-Agent": "m1k-badge-verifier" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return site;

    const html = await res.text();
    const badgePrefix = `https://${appHost()}/badge/${slug}`;
    const embedded = [...html.matchAll(/camo\.githubusercontent\.com\/[a-f0-9]+\/([a-f0-9]+)/g)]
      .some((m) => Buffer.from(m[1], "hex").toString("utf8").startsWith(badgePrefix));
    if (!embedded) return site;

    return markVerified(site, slug);
  } catch {
    return site;
  }
}

async function markVerified(site: Site, slug: string): Promise<Site> {
  const { db } = await import("@/lib/db");
  const { sites } = await import("@/lib/db/schema");
  const { eq } = await import("drizzle-orm");
  await db.update(sites).set({ verified: true }).where(eq(sites.id, site.id));
  const updated = { ...site, verified: true };
  await cacheSite(slug, updated);
  return updated;
}

/** KV 스냅샷 + 버퍼 증분 병합 카운트 */
async function resolveCounts(site: Site) {
  const todayStr = todayKST();
  const [snapshot, bufferedToday, bufferedTotal] = await Promise.all([
    getCountSnapshot(site.id),
    getBufferedCount(site.id, todayStr),
    getBufferedTotal(site.id),
  ]);

  const base: CountSnapshot = snapshot ?? { total: site.totalHits, today: 0, weekly: 0, monthly: 0, updatedAt: "" };

  return {
    total: base.total + bufferedTotal,
    today: base.today + bufferedToday,
    weekly: base.weekly + bufferedToday,
    monthly: base.monthly + bufferedToday,
  };
}

/** 쿼리 파라미터·사이트 설정에서 generateBadge 인자 구성 */
function buildBadgeArgs(
  urlObj: URL,
  site: Site,
  counts: { total: number; today: number; weekly: number; monthly: number },
  isDark: boolean
): Parameters<typeof generateBadge> {
  const rawType = urlObj.searchParams.get("type") ?? "total";
  const badgeType: BadgeType = (VALID_BADGE_TYPES as readonly string[]).includes(rawType)
    ? rawType as BadgeType
    : "total";
  const displayCount = counts[badgeType] ?? counts.total;

  const labelColorParam = urlObj.searchParams.get("labelColor");

  return [displayCount, {
    label: resolveBadgeLabel(urlObj, site, badgeType),
    color: resolveBadgeColor(urlObj, site),
    labelColor: labelColorParam ? `#${labelColorParam}` : undefined,
    style: (urlObj.searchParams.get("style") || site.badgeStyle || "cyworld") as "flat" | "flat-square" | "rounded" | "cyworld",
    theme: isDark ? "dark" : "light",
  }, counts.today];
}

/** 우선순위: 쿼리 label → (total이면 site.badgeLabel) → 타입 기본 라벨 */
function resolveBadgeLabel(urlObj: URL, site: Site, badgeType: BadgeType): string {
  const queryLabel = urlObj.searchParams.get("label");
  if (queryLabel) return queryLabel;
  if (badgeType === "total") return site.badgeLabel || "m1k";
  return badgeType; // today/weekly/monthly는 타입명 그대로
}

/** 우선순위: 쿼리 color → site.badgeColor → site.color → 검정 */
function resolveBadgeColor(urlObj: URL, site: Site): string {
  const queryColor = urlObj.searchParams.get("color");
  if (queryColor) return `#${queryColor}`;
  if (site.badgeColor) return `#${site.badgeColor}`;
  return site.color || "#000000";
}

function parseDevice(ua: string): string {
  if (/mobile|android|iphone/i.test(ua)) return "mobile";
  if (/tablet|ipad/i.test(ua)) return "tablet";
  return "desktop";
}

function parseBrowser(ua: string): string {
  if (/edg/i.test(ua)) return "Edge";
  if (/chrome|crios/i.test(ua)) return "Chrome";
  if (/firefox|fxios/i.test(ua)) return "Firefox";
  if (/safari/i.test(ua) && !/chrome/i.test(ua)) return "Safari";
  if (/opera|opr/i.test(ua)) return "Opera";
  return "Other";
}

function parseOS(ua: string): string {
  if (/windows/i.test(ua)) return "Windows";
  if (/macintosh|mac os/i.test(ua)) return "macOS";
  if (/iphone|ipad/i.test(ua)) return "iOS";
  if (/android/i.test(ua)) return "Android";
  if (/linux/i.test(ua)) return "Linux";
  return "Other";
}
