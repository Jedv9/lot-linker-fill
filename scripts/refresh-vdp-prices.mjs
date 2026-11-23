/**
 * Overlay each pack.price with the live VDP Total Sale Price.
 * Does not add $479+$38. Missing totals are flagged, never invented.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import { header, isBlockedHttp, isRetryableHttp, retryDelayMs, sleep } from "./http-retry.mjs";

const require = createRequire(import.meta.url);
const vdpPrice = require("../vdp-price.js");

const MAX_RETRIES = 8;

const VDP_HEADERS = {
  accept: "text/html,application/xhtml+xml",
  "accept-language": "en-US,en;q=0.9",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
};

export async function fetchVdpHtml(url, { fetchFn = fetch } = {}) {
  let lastStatus = 0;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetchFn(url, { headers: VDP_HEADERS });
    lastStatus = res.status;
    const html = await res.text();
    if (isBlockedHttp(lastStatus)) {
      console.log(`VDP HTTP ${lastStatus} ${url} — runner blocked; leaving Total Sale Price missing`);
      return "";
    }
    if (!isRetryableHttp(lastStatus, html) && html.length > 1500) return html;
    if (attempt === MAX_RETRIES) break;
    const headers = typeof res.headers?.entries === "function" ? Object.fromEntries(res.headers.entries()) : {};
    const delay = retryDelayMs(headers, attempt, { baseMs: 15000, capMs: 90000 });
    console.log(`VDP HTTP ${lastStatus} ${url} — wait ${delay}ms (Retry-After=${header(headers, "retry-after") || "none"})`);
    await sleep(delay);
  }
  console.log(`VDP give up ${url} (last HTTP ${lastStatus}); leaving Total Sale Price missing`);
  return "";
}

export async function overlayLiveTotals(packs, { fetchFn = fetch, onProgress } = {}) {
  return vdpPrice.overlayLiveTotals(packs, {
    fetchFn: async (url) => fetchVdpHtml(url, { fetchFn }),
    onProgress,
    gapMs: 2500,
  });
}

const VDP_EXTRACTOR_SRC = fs.readFileSync(new URL("../vdp-price.js", import.meta.url), "utf8");

async function extractRenderedVdp(page, url, timeoutMs = 12000) {
  let lastStatus = 0;
  for (let attempt = 0; attempt <= 6; attempt++) {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    lastStatus = resp?.status?.() || 0;
    if (isBlockedHttp(lastStatus)) {
      return { found: false, total: 0, reason: `http-${lastStatus}`, httpStatus: lastStatus, tried: ["goto"] };
    }
    if (lastStatus === 429 || lastStatus === 503) {
      const delay = retryDelayMs(resp?.headers?.() || {}, attempt, { baseMs: 8000, capMs: 60000 });
      console.log(`VDP HTTP ${lastStatus} ${url} — wait ${delay}ms`);
      await sleep(delay);
      continue;
    }
    await page
      .waitForFunction(() => /Total Sale Price/i.test(document.body?.innerText || ""), { timeout: timeoutMs })
      .catch(() => {});
    await page.addScriptTag({ content: VDP_EXTRACTOR_SRC });
    const extracted = await page.evaluate((httpStatus) => {
      return window.LotLinkerVdpPrice.extractFromDocument(document, {
        html: document.documentElement.outerHTML,
        title: document.title,
        ddc: window.DDC || window.__inventory || null,
        innerText: document.body?.innerText || "",
        httpStatus,
      });
    }, lastStatus);
    if (extracted?.found) return extracted;
    if (attempt < 6 && lastStatus !== 200) {
      await sleep(retryDelayMs({}, attempt, { baseMs: 4000, capMs: 20000 }));
      continue;
    }
    return extracted && typeof extracted === "object" ? extracted : { found: false, reason: "no-script-result" };
  }
  return { found: false, total: 0, reason: `http-${lastStatus || 429}`, httpStatus: lastStatus, tried: ["goto"] };
}

export async function overlayLiveTotalsFromBrowser(ctx, packs, { concurrency = 1, timeoutMs = 12000, onProgress } = {}) {
  const rows = Array.isArray(packs) ? packs : [];
  const out = new Array(rows.length);
  let found = 0;
  let missing = 0;
  let next = 0;

  async function worker() {
    const page = await ctx.newPage();
    try {
      while (true) {
        const i = next;
        next += 1;
        if (i >= rows.length) return;
        const pk = rows[i] || {};
        if (typeof onProgress === "function") onProgress({ i, total: rows.length, stock: pk.stock });
        if (!pk.vdpUrl) {
          out[i] = vdpPrice.applyLiveTotal(pk, { found: false, reason: "no-vdp-url" });
          missing += 1;
          continue;
        }
        try {
          const extracted = await extractRenderedVdp(page, pk.vdpUrl, timeoutMs);
          const priced = vdpPrice.applyLiveTotal(pk, extracted);
          if (priced.priceMissing) missing += 1;
          else found += 1;
          out[i] = priced;
          console.log(
            `VDP ${i + 1}/${rows.length} ${pk.stock || ""} ${priced.priceMissing ? priced.priceMissingReason : priced.price}`
          );
        } catch (e) {
          out[i] = vdpPrice.applyLiveTotal(pk, { found: false, reason: "tab-error" });
          missing += 1;
          console.log(`VDP ${i + 1}/${rows.length} ${pk.stock || ""} tab-error ${e.message || e}`);
        }
      }
    } finally {
      await page.close();
    }
  }

  const n = Math.max(1, Math.min(concurrency || 2, rows.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return { packs: out, found, missing };
}

async function main() {
  const doc = JSON.parse(fs.readFileSync("packs.json", "utf8"));
  const result = await overlayLiveTotals(doc.packs, {
    onProgress: ({ i, total, stock }) => {
      if (i % 5 === 0 || i + 1 === total) console.log(`VDP total ${i + 1}/${total} ${stock || ""}`);
    },
  });
  doc.packs = result.packs;
  doc.priceNote = "price is the live VDP Total Sale Price; never computed as asking + fees";
  doc.vdpPricesAt = new Date().toISOString();
  doc.vdpPriceFound = result.found;
  doc.vdpPriceMissing = result.missing;
  fs.writeFileSync("packs.json", JSON.stringify(doc));
  console.log(`Updated packs.json — ${result.found} live Total Sale Price, ${result.missing} missing of ${result.packs.length}`);
  const sample = result.packs.filter((p) => !p.priceMissing).slice(0, 5);
  for (const p of sample) {
    console.log(`  ${p.stock}  ${p.year} ${p.make} ${p.model}  our=${p.price}  vdpTotal=${p.totalSalePrice}  source=${p.priceSource}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
