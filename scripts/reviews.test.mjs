import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const original = '[{"name":"Existing reviewer","text":"Existing review"}]\n';
const src = new URL("./scrape-reviews-puppeteer.ts", import.meta.url);

function runScraper(t, scenario) {
  const root = mkdtempSync(join(tmpdir(), "reviews-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "scripts", "scrape.ts");
  const output = join(root, "src", "data", "reviews.json");
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "src", "data"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  copyFileSync(src, script);
  writeFileSync(output, original);

  const mock = `
    const scenario = ${JSON.stringify(scenario)};
    const review = { name: "Test reviewer", text: "Test review", date: "1 Jan 2026", rating: 5 };
    export async function scraper() {
      if (scenario === "http" || scenario === "partial") {
        console.error(scenario === "http" ? "Scraper Error:" : "Error fetching page:", new Error("Failed to fetch: 403 Forbidden"));
      }
      if (scenario === "http") return 0;
      if (scenario === "empty") return [];
      return [{ author: { name: scenario === "invalid" ? "Anonymous" : review.name }, review, time: { published: review.date } }];
    }
    export default {
      async launch() {
        return {
          close: async () => {},
          newPage: async () => {
            let onResponse;
            return {
              on: (_, callback) => { onResponse = callback; },
              setViewport: async () => {},
              setUserAgent: async () => {},
              goto: async () => ({
                ok: () => scenario !== "http",
                status: () => scenario === "http" ? 403 : 200,
              }),
              evaluateHandle: async () => ({ asElement: () => null }),
              waitForSelector: async () => {},
              evaluate: async (fn, arg) => {
                if (arg === "Accept all" || arg === "Accept" || arg === "I agree" || arg === "Reject all") return false;
                if (!/items\\.map|parseRatingInPage/.test(fn.toString())) return;
                if (scenario === "partial") {
                  onResponse({ url: () => "https://www.google.com/maps/rpc/listugcposts", status: () => 403 });
                }
                if (scenario === "empty") return [];
                return [scenario === "invalid" ? { ...review, name: "Anonymous" } : review];
              },
              close: async () => {},
            };
          },
        };
      },
    };
  `;
  const moduleUrl = "data:text/javascript," + encodeURIComponent(mock);
  const register = `
    import { registerHooks } from "node:module";
    globalThis.setTimeout = (fn) => { queueMicrotask(fn); };
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "puppeteer" || specifier === "google-maps-review-scraper") {
          return { url: ${JSON.stringify(moduleUrl)}, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
    });
  `;
  const env = { ...process.env };
  delete env.GOOGLE_MAPS_REVIEW_URL;
  if (scenario !== "unconfigured") env.GOOGLE_MAPS_REVIEW_URL = "https://www.google.com/maps/place/Test";
  const result = spawnSync(process.execPath, [
    "--experimental-strip-types", "--import", "data:text/javascript," + encodeURIComponent(register), script,
  ], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  return { ...result, bytes: readFileSync(output, "utf8") };
}

for (const [scenario, message] of [
  ["http", /HTTP 403/], ["partial", /HTTP 403/], ["empty", /no reviews/i],
  ["invalid", /no valid reviews/i],
]) {
  test(`${scenario} exits nonzero and preserves existing reviews`, (t) => {
    const result = runScraper(t, scenario);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.bytes, original);
  });
}

test("a successful fetch updates the review file", (t) => {
  const result = runScraper(t, "ok");
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.bytes);
  assert.equal((Array.isArray(data) ? data : data.reviews)[0].name, "Test reviewer");
});
