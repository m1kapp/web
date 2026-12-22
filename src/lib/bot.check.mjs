// node --experimental-strip-types src/lib/bot.check.mjs
import assert from "node:assert";
import { isBotRequest } from "./bot.ts";
const CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1";
const h = (o) => new Headers(o);
assert.equal(isBotRequest(h({ "user-agent": CHROME, "accept-language": "ko-KR", "x-vercel-ip-city": "Seoul" })), false);
assert.equal(isBotRequest(h({ "user-agent": CHROME, "accept-language": "en", "x-vercel-ip-city": "The%20Dalles" })), true);
assert.equal(isBotRequest(h({ "user-agent": CHROME })), true);
assert.equal(isBotRequest(h({ "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)", "accept-language": "en" })), true);
assert.equal(isBotRequest(h({ "user-agent": "HeadlessChrome/120", "accept-language": "en" })), true);
assert.equal(isBotRequest(h({ "user-agent": "github-camo (abc)" })), false);
assert.equal(isBotRequest(h({})), true);
console.log("ok");
