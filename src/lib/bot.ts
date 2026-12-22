/**
 * 사람 방문이 아닌 뱃지 요청 판별. 걸리면 카운트하지 않는다.
 *
 * 실측(2026-12-21~22, juniverse): 하루 방문의 대부분이 데이터센터 도시에서 온
 * PC 요청이었다 — 링크 검사기·다지역 상태 점검·수집 로봇이 실제 브라우저처럼 페이지를 그리면서 뱃지까지 불렀다.
 */
const BOT_UA =
  /bot|crawl|spider|slurp|preview|scan|monitor|uptime|pingdom|lighthouse|headless|phantom|puppeteer|playwright|selenium|python|curl|wget|httpclient|okhttp|go-http|java\/|axios|node-fetch|undici|facebookexternalhit|embedly|whatsapp|telegram|discord|skype|google-|apis-google|mediapartners|feedfetcher|vercel/i;

// ponytail: Vercel 헤더엔 ASN 이 없어 도시명으로 대신한다. 사람은 거의 안 사는
// 하이퍼스케일러 데이터센터 소도시만 넣었다 — 대도시(도쿄·런던 등) 클라우드는 못 거른다.
// 정확도가 더 필요하면 ASN DB(ipinfo 등)로 바꾼다.
const DC_CITIES = new Set([
  "the dalles", "council bluffs", "north charleston", "moncks corner", "pryor",
  "lenoir", "ashburn", "boardman", "quincy", "prineville", "altoona",
  "papillion", "forest city", "midlothian", "new albany", "saint-ghislain", "st. ghislain",
]);

export function isBotRequest(h: Headers): boolean {
  const ua = h.get("user-agent") || "";
  if (/github-camo/i.test(ua)) return false; // README 뱃지는 camo 가 대신 받아 온다 — 사람 방문으로 센다
  if (!ua || BOT_UA.test(ua)) return true;
  if (!h.get("accept-language")) return true; // 브라우저는 이미지 요청에도 항상 보낸다
  const city = h.get("x-vercel-ip-city");
  if (city) {
    try {
      if (DC_CITIES.has(decodeURIComponent(city).toLowerCase())) return true;
    } catch {}
  }
  return false;
}
