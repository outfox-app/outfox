const STORAGE_KEY_RECENT = "outfox_recent_scans_v1";
const PAC_MIN_DOLLARS = 5000;
const PAC_PARTY_THRESHOLD = 0.55;
const FOX_RECENCY_DAYS = 365;

const state = {
  dataset: null,
  brandIndex: [],
  activeMode: null,
  barcodeStream: null,
  barcodeLoopActive: false,
  barcodeDetector: null,
  visionStream: null,
  visionWorker: null,
  vlmReady: false,
  vlmBusy: false,
  hasWebGPU: false,
  hasShaderF16: false,
  recentScans: loadRecent(),
};

const el = {
  btnModeBarcode: document.getElementById("btn-mode-barcode"),
  btnModeVision: document.getElementById("btn-mode-vision"),
  panels: {
    barcode: document.getElementById("panel-barcode"),
    vision: document.getElementById("panel-vision"),
  },
  datasetBadge: document.getElementById("dataset-badge"),
  searchInput: document.getElementById("search-input"),
  searchResults: document.getElementById("search-results"),
  barcodeVideo: document.getElementById("barcode-video"),
  barcodeGuide: document.getElementById("barcode-guide"),
  barcodePausedOverlay: document.getElementById("barcode-paused-overlay"),
  barcodePausedText: document.getElementById("barcode-paused-text"),
  barcodeStatus: document.getElementById("barcode-status"),
  visionVideo: document.getElementById("vision-video"),
  visionReticle: document.getElementById("vision-reticle"),
  visionPausedOverlay: document.getElementById("vision-paused-overlay"),
  visionPausedText: document.getElementById("vision-paused-text"),
  visionSupportNote: document.getElementById("vision-support-note"),
  visionDownloadCard: document.getElementById("vision-download-card"),
  btnLoadVlm: document.getElementById("btn-load-vlm"),
  vlmProgressWrap: document.getElementById("vlm-progress-wrap"),
  vlmProgressBar: document.getElementById("vlm-progress-bar"),
  vlmProgressText: document.getElementById("vlm-progress-text"),
  visionActionRow: document.getElementById("vision-action-row"),
  btnSnapVision: document.getElementById("btn-snap-vision"),
  visionStatus: document.getElementById("vision-status"),
  visionCandidates: document.getElementById("vision-candidates"),
  resultSection: document.getElementById("result-section"),
  recentSection: document.getElementById("recent-section"),
  recentList: document.getElementById("recent-list"),
  btnClearRecent: document.getElementById("btn-clear-recent"),
};

init();

async function init() {
  await loadDataset();
  await detectWebGPU();
  wireEvents();
  renderRecent();
}

async function loadDataset() {
  const res = await fetch("./data/corporations.json");
  if (!res.ok) throw new Error("Failed to load corporations.json");
  state.dataset = await res.json();

  if (state.dataset.is_starter_seed) {
    el.datasetBadge.textContent = "Beta - limited dataset";
  } else {
    el.datasetBadge.textContent = `Updated ${state.dataset.updated_at || ""}`;
  }
  
const footerP = document.querySelector(".app-footer p");
  if (footerP && !state.dataset.is_starter_seed) {
    footerP.innerHTML =
      'OutFox runs entirely in your browser. Political data auto-refreshed from <a href="https://www.fec.gov/" target="_blank" rel="noopener">OpenFEC</a> &amp; <a href="https://github.com/WhoAdvertisesOn/WhoAdvertisesOn" target="_blank" rel="noopener">WhoAdvertisesOn</a> (ODbL); product lookups via Open Food/Beauty/Products Facts (ODbL) &amp; openFDA.';
  }
  
  state.brandIndex = [];
  for (const company of state.dataset.companies) {
    for (const b of company.brands) {
      state.brandIndex.push({
        brandName: b.name,
        norm: normalize(b.name),
        categories: b.categories || [],
        company,
      });
    }
    state.brandIndex.push({
      brandName: company.name,
      norm: normalize(company.name),
      categories: company.brands.flatMap((b) => b.categories || []),
      company,
      isParentEntry: true,
    });
  }
}

async function detectWebGPU() {
  if (!("gpu" in navigator)) {
    el.visionSupportNote.classList.remove("hidden");
    el.visionSupportNote.innerHTML =
      "<strong>On-device AI not available on this browser.</strong> WebGPU is required (Safari 26+ on iOS or modern Chrome). Use <strong>Scan Barcode</strong> or enter manually below.";
    return;
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("No WebGPU adapter");
    state.hasWebGPU = true;
    state.hasShaderF16 = adapter.features.has("shader-f16");
    el.visionDownloadCard.classList.remove("hidden");
  } catch {
    el.visionSupportNote.classList.remove("hidden");
    el.visionSupportNote.innerHTML =
      "<strong>WebGPU adapter unavailable.</strong> Use <strong>Scan Barcode</strong> or enter manually below.";
  }
}

function wireEvents() {
  el.btnModeBarcode.addEventListener("click", () => activateMode("barcode"));
  el.btnModeVision.addEventListener("click", () => activateMode("vision"));

  el.barcodePausedOverlay.addEventListener("click", () => startBarcodeScanner());
  el.visionPausedOverlay.addEventListener("click", () => startVisionCamera());

  el.searchInput.addEventListener("input", onSearchInput);
  el.searchInput.addEventListener("keydown", onSearchKeydown);

  el.btnLoadVlm.addEventListener("click", loadVisionModel);
  el.btnSnapVision.addEventListener("click", snapAndAnalyze);

  el.btnClearRecent.addEventListener("click", () => {
    state.recentScans = [];
    saveRecent();
    renderRecent();
  });
}

function activateMode(mode) {
  state.activeMode = mode;

  el.btnModeBarcode.classList.toggle("active", mode === "barcode");
  el.btnModeVision.classList.toggle("active", mode === "vision");
  el.panels.barcode.classList.toggle("active", mode === "barcode");
  el.panels.vision.classList.toggle("active", mode === "vision");

  if (mode === "barcode") {
    stopVisionCamera("Camera paused · Tap to scan again");
    startBarcodeScanner();
  } else if (mode === "vision") {
    stopBarcodeScanner("Camera paused · Tap to scan again");
    startVisionCamera();
  }
}

/* ============================================================
   OUTFOX DETERMINISTIC SCORING ENGINE (-100 Blue to +100 Red)
   ============================================================ */
function assessCompany(company) {
  const sig = company.core_signals || {};
  const demUsd = Number(sig.pac_dem_usd || 0);
  const gopUsd = Number(sig.pac_gop_usd || 0);
  const pacTotal = demUsd + gopUsd;

  let score = 0;
  let isBipartisanPac = false;
  let pacReason = "No federal corporate PAC spending above $5,000 in the last 2 cycles.";
  const scoredReasons = [];
  const pills = [];

  if (pacTotal >= PAC_MIN_DOLLARS) {
    const gopShare = gopUsd / pacTotal;
    const demShare = demUsd / pacTotal;
    if (gopShare >= PAC_PARTY_THRESHOLD) {
      const intensity = Math.min(1, (gopShare - PAC_PARTY_THRESHOLD) / 0.35);
      score = Math.round(15 + intensity * 85);
      pacReason = `Corporate PAC gave ${Math.round(gopShare * 100)}% to Republicans (${formatUsd(gopUsd)} REP vs ${formatUsd(demUsd)} DEM).`;
      scoredReasons.push(pacReason);
    } else if (demShare >= PAC_PARTY_THRESHOLD) {
      const intensity = Math.min(1, (demShare - PAC_PARTY_THRESHOLD) / 0.35);
      score = -Math.round(15 + intensity * 85);
      pacReason = `Corporate PAC gave ${Math.round(demShare * 100)}% to Democrats (${formatUsd(demUsd)} DEM vs ${formatUsd(gopUsd)} REP).`;
      scoredReasons.push(pacReason);
    } else {
      isBipartisanPac = true;
      pacReason = `Bipartisan PAC split (${Math.round(demShare * 100)}% DEM / ${Math.round(gopShare * 100)}% REP) — excluded from score.`;
      pills.push({ label: "Bipartisan PAC", tone: "amber" });
    }
  }

  let hasSuperPac = false;
  if (sig.super_pac && sig.super_pac.amount_usd >= PAC_MIN_DOLLARS) {
    hasSuperPac = true;
    if (sig.super_pac.lean === "gop") {
      score = Math.max(score, 70);
      scoredReasons.push(`Corporate Super PAC gift: ${formatUsd(sig.super_pac.amount_usd)} to ${sig.super_pac.recipient}.`);
    } else if (sig.super_pac.lean === "dem") {
      score = Math.min(score, -70);
      scoredReasons.push(`Corporate Super PAC gift: ${formatUsd(sig.super_pac.amount_usd)} to ${sig.super_pac.recipient}.`);
    }
  }

  let foxActive = false;
  let foxExpired = false;
  if (sig.fox_last_seen) {
    const daysAgo = daysSince(sig.fox_last_seen);
    if (daysAgo <= FOX_RECENCY_DAYS) {
      foxActive = true;
      const hadDemPac = score < 0;
      score = Math.max(score, 65);
      pills.unshift({ label: "Fox News Ads", tone: "fox" });
      scoredReasons.unshift(
        `Observed advertising on Fox News (${sig.fox_last_seen}${sig.fox_show ? `, ${sig.fox_show}` : ""})${
          hadDemPac ? " — overrides Democratic PAC lean." : "."
        }`
      );
    } else {
      foxExpired = true;
      pills.push({ label: "Past Fox Ads (>12 mo)", tone: "neutral-pill" });
    }
  }

  for (const flag of company.unscored_flags || []) {
    pills.push({ label: flag.label, tone: "amber" });
  }

  const zone = score > 0 ? "red" : score < 0 ? "blue" : "neutral";
  const isNeutralFallbackEligible =
    zone === "neutral" && !isBipartisanPac && !foxActive && !hasSuperPac;

  const zoneLabel =
    zone === "red"
      ? "Conservative-Supporting"
      : zone === "blue"
      ? "Left-Supporting"
      : isBipartisanPac
      ? "Neutral (Bipartisan PAC)"
      : "Neutral";

  return {
    score,
    zone,
    zoneLabel,
    isBipartisanPac,
    isNeutralFallbackEligible,
    foxActive,
    foxExpired,
    demUsd,
    gopUsd,
    pacTotal,
    pacReason,
    scoredReasons,
    pills,
  };
}

function findSwaps(categories, excludeCompanyId) {
  if (!categories || categories.length === 0) return [];
  const catSet = new Set(categories);
  const blueMatches = [];
  const neutralFallbacks = [];
  const seenBrands = new Set();

  for (const company of state.dataset.companies) {
    if (company.id === excludeCompanyId) continue;
    const assessment = assessCompany(company);
    if (assessment.zone !== "blue" && !assessment.isNeutralFallbackEligible) continue;

    for (const brand of company.brands) {
      if (seenBrands.has(brand.name)) continue;
      const matchesCat = (brand.categories || []).some((c) => catSet.has(c));
      if (!matchesCat) continue;
      seenBrands.add(brand.name);

      const entry = {
        brandName: brand.name,
        company,
        assessment,
        categories: brand.categories,
        isNeutralFallback: assessment.zone === "neutral",
      };
      if (assessment.zone === "blue") blueMatches.push(entry);
      else neutralFallbacks.push(entry);
    }
  }

  blueMatches.sort((a, b) => a.assessment.score - b.assessment.score);
  return [...blueMatches, ...neutralFallbacks].slice(0, 3);
}

/* ============================================================
   RENDER SCORECARD (COLLAPSED SIMPLE VIEW + EXPANDABLE RECEIPTS)
   ============================================================ */
function showCompanyResult(brandName, company, categories = [], sourceNote = "") {
  const a = assessCompany(company);
  const markerPct = Math.max(4, Math.min(96, ((a.score + 100) / 200) * 100));
  const swaps = a.zone === "red" ? findSwaps(categories, company.id) : [];

  const pillsHtml = a.pills.length
    ? `<div class="flag-pills">${a.pills
        .map((p) => `<span class="flag-pill ${p.tone}">${escapeHtml(p.label)}</span>`)
        .join("")}</div>`
    : "";

  const swapsHtml =
    a.zone === "red"
      ? `<div class="swap-box">
          <div class="swap-title">Swap Instead (${escapeHtml(formatCategory(categories[0]))})</div>
          ${
            swaps.length
              ? `<div class="swap-list">${swaps
                  .map(
                    (s, idx) => `
                  <button class="swap-btn" data-swap-idx="${idx}">
                    <div>
                      <strong>${escapeHtml(s.brandName)}</strong>
                      <small>${escapeHtml(s.company.name)}</small>
                    </div>
                    <span class="swap-tag ${s.isNeutralFallback ? "neutral" : "blue"}">
                      ${s.isNeutralFallback ? "Neutral" : "Left-Supporting"}
                    </span>
                  </button>`
                  )
                  .join("")}</div>`
              : `<p class="status-text">No left-supporting or neutral swap mapped in this aisle yet.</p>`
          }
        </div>`
      : "";

  const scoredListHtml = a.scoredReasons.length
    ? `<ul>${a.scoredReasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>`
    : `<p>${escapeHtml(a.pacReason)}</p>`;

  const pacCycles = (company.core_signals?.pac_cycles || ["2024", "2026"]).join("–");
  const fecUrl =
    company.core_signals?.fec_url ||
    `https://www.fec.gov/data/committees/?q=${encodeURIComponent(company.name)}`;

  const contextItems = [];
  if (a.foxExpired) {
    contextItems.push(
      `<li><strong>Past Fox News Ads (&gt;12 mo):</strong> Last seen ${escapeHtml(
        company.core_signals.fox_last_seen
      )} — no longer impacts active score.</li>`
    );
  }
  for (const flag of company.unscored_flags || []) {
    const link = flag.source_url
      ? ` <a class="detail-link" href="${escapeHtml(flag.source_url)}" target="_blank" rel="noopener">Source ↗</a>`
      : "";
    contextItems.push(
      `<li><strong>${escapeHtml(flag.label)}:</strong> ${escapeHtml(flag.detail)}${link}</li>`
    );
  }

  el.resultSection.classList.remove("hidden");
  el.resultSection.innerHTML = `
    <article class="scorecard">
      <div class="card-top">
        <div>
          <h2 class="brand-title">${escapeHtml(brandName)}</h2>
          <p class="parent-sub">
            Parent: <strong>${escapeHtml(company.name)}</strong>
            ${sourceNote ? ` · ${escapeHtml(sourceNote)}` : ""}
          </p>
        </div>
        <span class="status-pill ${a.zone}">${escapeHtml(a.zoneLabel)}</span>
      </div>

      <div class="spectrum-wrap">
        <div class="spectrum-bar">
          <div class="spectrum-marker" style="left: ${markerPct}%;" title="Score: ${a.score}"></div>
        </div>
        <div class="spectrum-labels">
          <span>Left</span>
          <span>Neutral</span>
          <span>Right</span>
        </div>
      </div>

      ${pillsHtml}
      ${swapsHtml}

      <details class="details-drawer">
        <summary>
          <span>See underlying details &amp; receipts</span>
          <span>▾</span>
        </summary>
        <div class="details-body">
          <div class="detail-block">
            <h4>What Drove This Rating</h4>
            ${scoredListHtml}
          </div>

          <div class="detail-block">
            <h4>Corporate PAC Receipts (${escapeHtml(pacCycles)})</h4>
            <div class="pac-row">
              <span class="dem-num">DEM: ${formatUsd(a.demUsd)}</span>
              <span class="rep-num">REP: ${formatUsd(a.gopUsd)}</span>
            </div>
            <p class="status-text">
              ${a.isBipartisanPac ? "Within 45%–55% bipartisan band (unscored). " : ""}
              <a class="detail-link" href="${escapeHtml(fecUrl)}" target="_blank" rel="noopener">View on FEC.gov ↗</a>
            </p>
          </div>

          ${
            contextItems.length
              ? `<div class="detail-block">
                  <h4>Additional Context (Not Scored)</h4>
                  <ul>${contextItems.join("")}</ul>
                </div>`
              : ""
          }
        </div>
      </details>
    </article>
  `;

  el.resultSection.querySelectorAll(".swap-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = swaps[Number(btn.dataset.swapIdx)];
      if (s) showCompanyResult(s.brandName, s.company, s.categories, "Suggested swap");
    });
  });

  addRecent({ brandName, companyId: company.id, categories, zone: a.zone });
  el.resultSection.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function showUnmappedResult(rawBrand, extraInfo = "") {
  const fecSearch = `https://www.fec.gov/data/committees/?q=${encodeURIComponent(rawBrand)}`;
  el.resultSection.classList.remove("hidden");
  el.resultSection.innerHTML = `
    <article class="scorecard unmapped">
      <div class="card-top">
        <div>
          <h2 class="brand-title">${escapeHtml(rawBrand || "Unknown Brand")}</h2>
          <p class="parent-sub">${escapeHtml(extraInfo || "Not yet linked to a parent company in OutFox")}</p>
        </div>
        <span class="status-pill unmapped">Unmapped</span>
      </div>
      <p class="status-text" style="margin-top:12px;">
        Unmapped brands are shown with a dashed border so missing data never looks Neutral.
      </p>
      <div class="control-row" style="margin-top:12px;">
        <a class="btn secondary" style="text-align:center;text-decoration:none;" href="${escapeHtml(fecSearch)}" target="_blank" rel="noopener">
          Search FEC.gov ↗
        </a>
        <button id="btn-copy-unmapped" class="btn primary">Copy Brand to Log</button>
      </div>
    </article>
  `;

  document.getElementById("btn-copy-unmapped")?.addEventListener("click", async (e) => {
    try {
      await navigator.clipboard.writeText(`Add to OutFox: ${rawBrand} ${extraInfo}`.trim());
      e.target.textContent = "Copied!";
    } catch {
      e.target.textContent = rawBrand;
    }
  });
}

/* ============================================================
   MANUAL SEARCH (BRAND NAMES + TYPED UPC BARCODES)
   ============================================================ */
function isLikelyUpc(str) {
  return /^\d{8,14}$/.test((str || "").trim());
}

function onSearchKeydown(e) {
  if (e.key !== "Enter") return;
  const q = el.searchInput.value.trim();
  if (!q) return;
  e.preventDefault();
  el.searchResults.classList.add("hidden");

  if (isLikelyUpc(q)) {
    stopBarcodeScanner("Camera paused · Tap to scan again");
    stopVisionCamera("Camera paused · Tap to scan again");
    lookupBarcode(q);
    return;
  }

  const matches = findMatches(q, 1);
  if (matches.length) {
    const m = matches[0].entry;
    showCompanyResult(m.brandName, m.company, m.categories);
  } else {
    showUnmappedResult(q);
  }
}

function onSearchInput() {
  const q = el.searchInput.value.trim();
  if (!q) {
    el.searchResults.classList.add("hidden");
    return;
  }

  if (isLikelyUpc(q)) {
    el.searchResults.classList.remove("hidden");
    el.searchResults.innerHTML = `
      <button class="search-item" id="search-upc-btn">
        <div>
          <strong>Look up UPC ${escapeHtml(q)}</strong>
          <div class="search-item-meta">Search grocery, drugstore &amp; OTC databases</div>
        </div>
        <span class="dot neutral"></span>
      </button>`;
    document.getElementById("search-upc-btn").addEventListener("click", () => {
      el.searchResults.classList.add("hidden");
      stopBarcodeScanner("Camera paused · Tap to scan again");
      stopVisionCamera("Camera paused · Tap to scan again");
      lookupBarcode(q);
    });
    return;
  }

  const matches = findMatches(q, 7);
  if (!matches.length) {
    el.searchResults.classList.remove("hidden");
    el.searchResults.innerHTML = `
      <button class="search-item" id="search-unmapped-btn">
        <div>
          <strong>${escapeHtml(q)}</strong>
          <div class="search-item-meta">Not in starter database — view unmapped card</div>
        </div>
        <span class="dot unmapped"></span>
      </button>`;
    document.getElementById("search-unmapped-btn").addEventListener("click", () => {
      el.searchResults.classList.add("hidden");
      showUnmappedResult(q);
    });
    return;
  }

  el.searchResults.classList.remove("hidden");
  el.searchResults.innerHTML = matches
    .map((m, idx) => {
      const a = assessCompany(m.entry.company);
      return `
        <button class="search-item" data-match-idx="${idx}">
          <div>
            <strong>${escapeHtml(m.entry.brandName)}</strong>
            <div class="search-item-meta">${escapeHtml(m.entry.company.name)}</div>
          </div>
          <span class="dot ${a.zone}"></span>
        </button>`;
    })
    .join("");

  el.searchResults.querySelectorAll(".search-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = matches[Number(btn.dataset.matchIdx)];
      el.searchResults.classList.add("hidden");
      el.searchInput.value = m.entry.brandName;
      showCompanyResult(m.entry.brandName, m.entry.company, m.entry.categories);
    });
  });
}

function findMatches(query, limit = 5) {
  const normQ = normalize(query);
  if (!normQ) return [];
  const scored = [];
  const seen = new Set();

  for (const entry of state.brandIndex) {
    const key = `${entry.company.id}:${entry.brandName}`;
    if (seen.has(key)) continue;

    let score = 0;
    if (entry.norm === normQ) score = 1.0;
    else if (entry.norm.startsWith(normQ)) score = 0.92;
    else if (entry.norm.includes(normQ) || normQ.includes(entry.norm)) score = 0.84;
    else if (entry.categories.some((c) => c.includes(normQ))) score = 0.72;
    else score = similarity(normQ, entry.norm);

    if (score >= 0.56) {
      seen.add(key);
      scored.push({ entry, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/* ============================================================
   BARCODE SCANNING (FOOD + TOILETRIES + HOUSEHOLD + OTC MEDS)
   ============================================================ */
async function startBarcodeScanner() {
  if (state.barcodeStream) return;
  el.barcodePausedOverlay.classList.add("hidden");
  el.barcodeGuide.classList.remove("hidden");
  el.barcodeStatus.textContent = "Starting barcode camera...";

  try {
    if (!state.barcodeDetector) {
      const mod = await import(
        "https://fastly.jsdelivr.net/npm/barcode-detector@3/dist/es/ponyfill.min.js"
      );
      state.barcodeDetector = new mod.BarcodeDetector({
        formats: ["upc_a", "upc_e", "ean_13", "ean_8"],
      });
    }
    state.barcodeStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } },
      audio: false,
    });
    el.barcodeVideo.srcObject = state.barcodeStream;
    await el.barcodeVideo.play();
    el.barcodeStatus.textContent = "Scanning — align barcode inside box...";
    state.barcodeLoopActive = true;
    scanBarcodeLoop();
  } catch (err) {
    el.barcodeStatus.textContent = `Camera error: ${err.message}. Enter a brand or UPC below.`;
    stopBarcodeScanner("Tap to retry camera");
  }
}

function stopBarcodeScanner(overlayMsg = "Camera paused · Tap to scan again") {
  state.barcodeLoopActive = false;
  if (state.barcodeStream) {
    state.barcodeStream.getTracks().forEach((t) => t.stop());
    state.barcodeStream = null;
  }
  el.barcodeVideo.srcObject = null;
  el.barcodeGuide.classList.add("hidden");
  el.barcodePausedText.textContent = overlayMsg;
  el.barcodePausedOverlay.classList.remove("hidden");
}

async function scanBarcodeLoop() {
  while (state.barcodeLoopActive && state.barcodeStream) {
    try {
      if (el.barcodeVideo.readyState >= 2) {
        const codes = await state.barcodeDetector.detect(el.barcodeVideo);
        if (codes.length > 0) {
          const code = codes[0].rawValue;
          if (navigator.vibrate) navigator.vibrate(120);
          stopBarcodeScanner("Barcode detected · Tap to scan again");
          await lookupBarcode(code);
          return;
        }
      }
    } catch {
      // Ignore single-frame decode hiccups
    }
    await new Promise((r) => setTimeout(r, 140));
  }
}

async function lookupOpenFactsEndpoint(host, label, cleanCode) {
  try {
    const res = await fetch(
      `https://${host}/api/v2/product/${encodeURIComponent(cleanCode)}.json?fields=product_name,brands,categories_tags`
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (data.status !== 1 || !data.product) return null;

    const brandStr = (data.product.brands || "").split(",")[0].trim();
    const productName = data.product.product_name || brandStr || cleanCode;
    return {
      source: label,
      brandStr,
      productName,
      categoriesTags: data.product.categories_tags || [],
    };
  } catch {
    return null;
  }
}

async function lookupOpenFdaOtc(cleanCode) {
  // US OTC drug UPC-A (12 digits starting with 3) or EAN-13 (starting with 03) embeds a 10-digit NDC
  let ndc10 = null;
  if (cleanCode.length === 12 && cleanCode.startsWith("3")) {
    ndc10 = cleanCode.slice(1, 11);
  } else if (cleanCode.length === 13 && cleanCode.startsWith("03")) {
    ndc10 = cleanCode.slice(2, 12);
  }
  if (!ndc10) return null;

  const candidates = [
    `${ndc10.slice(0, 4)}-${ndc10.slice(4, 8)}-${ndc10.slice(8, 10)}`,
    `${ndc10.slice(0, 5)}-${ndc10.slice(5, 8)}-${ndc10.slice(8, 10)}`,
    `${ndc10.slice(0, 5)}-${ndc10.slice(5, 9)}-${ndc10.slice(9, 10)}`,
  ];
  const query = candidates.map((c) => `packaging.package_ndc:"${c}"`).join("+OR+");

  try {
    const res = await fetch(
      `https://api.fda.gov/drug/ndc.json?search=${query}&limit=1`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const item = data.results?.[0];
    if (!item) return null;

    return {
      source: "openFDA OTC",
      brandStr: item.labeler_name || item.brand_name || "",
      productName: item.brand_name || item.generic_name || cleanCode,
      categoriesTags: ["otc-medicine", ...(item.pharm_class || [])],
    };
  } catch {
    return null;
  }
}

async function lookupBarcode(code) {
  const cleanCode = code.replace(/\D/g, "");
  el.barcodeStatus.textContent = `Looking up UPC ${cleanCode}...`;

  let found = null;

  // Check openFDA first for US OTC medicine UPCs (prefix 3 / 03)
  if (
    (cleanCode.length === 12 && cleanCode.startsWith("3")) ||
    (cleanCode.length === 13 && cleanCode.startsWith("03"))
  ) {
    found = await lookupOpenFdaOtc(cleanCode);
  }

  // Cascade across Open Food Facts, Open Beauty Facts (toiletries), and Open Products Facts
  if (!found) {
    const endpoints = [
      ["world.openfoodfacts.org", "Open Food Facts"],
      ["world.openbeautyfacts.org", "Open Beauty Facts"],
      ["world.openproductsfacts.org", "Open Products Facts"],
    ];
    for (const [host, label] of endpoints) {
      found = await lookupOpenFactsEndpoint(host, label, cleanCode);
      if (found) break;
    }
  }

  if (!found) {
    el.barcodeStatus.textContent = `UPC ${cleanCode} not found in public product databases.`;
    showUnmappedResult(`UPC ${cleanCode}`, "Not found in public barcode databases");
    return;
  }

  el.barcodeStatus.textContent = `Detected (${found.source}): ${found.productName}`;

  const matches =
    findMatches(found.brandStr, 3).length > 0
      ? findMatches(found.brandStr, 3)
      : findMatches(found.productName, 3);

  if (matches.length > 0 && matches[0].score >= 0.72) {
    const m = matches[0].entry;
    const detectedCats = inferCategories(found.categoriesTags, m.categories);
    showCompanyResult(found.productName, m.company, detectedCats, `UPC ${cleanCode}`);
  } else {
    const label = found.brandStr
      ? `${found.productName} (${found.brandStr})`
      : found.productName;
    showUnmappedResult(label, `Scanned via ${found.source} · UPC ${cleanCode}`);
  }
}

function inferCategories(tags = [], fallback = []) {
  const joined = (tags || []).join(" ").toLowerCase();
  const map = [
    ["chips", ["chip", "tortilla", "snack"]],
    ["soda", ["soda", "cola", "carbonated", "soft-drink"]],
    ["cereal", ["cereal", "oat", "granola"]],
    ["ice-cream", ["ice-cream", "gelato", "frozen-dessert"]],
    ["dairy-alt", ["oat-milk", "almond-milk", "soy-milk", "plant-milk", "yogurt"]],
    ["pasta-sauce", ["pasta-sauce", "marinara", "tomato-sauce"]],
    ["crackers", ["cracker", "biscuit"]],
    ["coffee", ["coffee", "espresso"]],
    ["chocolate", ["chocolate", "candy"]],
    ["soup", ["soup", "broth"]],
    ["otc-medicine", ["otc-medicine", "analgesic", "nsaid", "antihistamine", "cough", "cold"]],
    ["personal-care", ["shampoo", "soap", "deodorant", "lotion", "toothpaste", "body-wash"]],
    ["household", ["detergent", "cleaner", "paper-towel", "tissue", "dish"]],
  ];
  for (const [cat, words] of map) {
    if (words.some((w) => joined.includes(w))) return [cat];
  }
  return fallback;
}

/* ============================================================
   CAMERA SCAN (BETA) — AUTO-START & AUTO-STOP ON DETECT
   ============================================================ */
function loadVisionModel() {
  if (!state.hasWebGPU) return;
  el.btnLoadVlm.disabled = true;
  el.vlmProgressWrap.classList.remove("hidden");

  state.visionWorker = new Worker("./vision-worker.js", { type: "module" });
  state.visionWorker.addEventListener("message", onWorkerMessage);
  state.visionWorker.postMessage({
    type: "load",
    hasShaderF16: state.hasShaderF16,
  });
}

function onWorkerMessage(e) {
  const msg = e.data;
  if (msg.type === "progress") {
    const pct = Math.round(msg.progress || 0);
    el.vlmProgressBar.style.width = `${pct}%`;
    el.vlmProgressText.textContent = msg.file
      ? `Downloading ${msg.file} (${pct}%)...`
      : `Loading model (${pct}%)...`;
  } else if (msg.type === "ready") {
    state.vlmReady = true;
    el.visionDownloadCard.classList.add("hidden");
    el.visionActionRow.classList.remove("hidden");
    if (state.activeMode === "vision") {
      if (!state.visionStream) startVisionCamera();
      else el.btnSnapVision.disabled = false;
    }
    el.visionStatus.textContent = "Model ready. Center the brand logo and tap Identify Package.";
  } else if (msg.type === "result") {
    state.vlmBusy = false;
    handleVisionOutput(msg.text);
  } else if (msg.type === "error") {
    state.vlmBusy = false;
    el.btnLoadVlm.disabled = false;
    el.btnSnapVision.disabled = !state.visionStream || !state.vlmReady;
    el.vlmProgressText.textContent = `Error: ${msg.message}`;
    el.visionStatus.textContent = `Error: ${msg.message}`;
  }
}

async function startVisionCamera() {
  if (state.visionStream) return;
  el.visionPausedOverlay.classList.add("hidden");
  el.visionReticle.classList.remove("hidden");
  el.visionCandidates.classList.add("hidden");
  el.visionStatus.textContent = "Starting camera...";

  try {
    state.visionStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1024 } },
      audio: false,
    });
    el.visionVideo.srcObject = state.visionStream;
    await el.visionVideo.play();

    if (state.vlmReady) {
      el.visionActionRow.classList.remove("hidden");
      el.btnSnapVision.disabled = false;
      el.visionStatus.textContent = "Center the brand logo in the square and tap Identify Package.";
    } else if (state.hasWebGPU) {
      el.visionStatus.textContent = "Camera active. Download the offline AI model below to identify packages.";
    } else {
      el.visionStatus.textContent = "Camera active, but WebGPU is unavailable on this browser. Enter manually below.";
    }
  } catch (err) {
    el.visionStatus.textContent = `Camera error: ${err.message}. Enter manually below.`;
    stopVisionCamera("Tap to retry camera");
  }
}

function stopVisionCamera(overlayMsg = "Camera paused · Tap to scan again") {
  if (state.visionStream) {
    state.visionStream.getTracks().forEach((t) => t.stop());
    state.visionStream = null;
  }
  el.visionVideo.srcObject = null;
  el.visionReticle.classList.add("hidden");
  el.btnSnapVision.disabled = true;
  el.visionPausedText.textContent = overlayMsg;
  el.visionPausedOverlay.classList.remove("hidden");
}

async function snapAndAnalyze() {
  if (!state.vlmReady || state.vlmBusy || !state.visionStream) return;
  state.vlmBusy = true;
  el.btnSnapVision.disabled = true;
  el.visionCandidates.classList.add("hidden");
  el.visionStatus.textContent = "Reading package on-device...";

  const video = el.visionVideo;
  const side = Math.min(video.videoWidth, video.videoHeight);
  const sx = (video.videoWidth - side) / 2;
  const sy = (video.videoHeight - side) / 2;

  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  canvas.getContext("2d").drawImage(video, sx, sy, side, side, 0, 0, 512, 512);

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  state.visionWorker.postMessage({ type: "analyze", imageBlob: blob });
}

function handleVisionOutput(rawText) {
  const cleaned = (rawText || "").replace(/\s+/g, " ").trim();
  const brandMatch = cleaned.match(/brand\s*:\s*([^|;\n]+)/i);
  const catMatch = cleaned.match(/category\s*:\s*([^|;\n]+)/i);
  const detectedBrand = (brandMatch ? brandMatch[1] : cleaned).replace(/["'.]/g, "").trim();
  const detectedCategoryHint = catMatch ? catMatch[1].trim() : "";

  if (!detectedBrand) {
    el.visionStatus.textContent = "Could not read a brand — center the logo and try again.";
    el.btnSnapVision.disabled = !state.visionStream;
    return;
  }

  // Auto-stop camera once a brand/product is detected
  stopVisionCamera("Product detected · Tap to scan again");
  if (navigator.vibrate) navigator.vibrate(100);

  el.visionStatus.textContent = `Detected: "${detectedBrand}"${
    detectedCategoryHint ? ` (${detectedCategoryHint})` : ""
  }`;

  const matches = findMatches(detectedBrand, 3);
  if (matches.length > 0 && matches[0].score >= 0.78) {
    const m = matches[0].entry;
    showCompanyResult(m.brandName, m.company, m.categories, "Camera Scan (Beta)");
    if (matches.length > 1) renderVisionCandidates(matches.slice(1));
  } else if (matches.length > 0) {
    el.visionStatus.textContent = `Detected "${detectedBrand}". Did you mean:`;
    renderVisionCandidates(matches);
  } else {
    showUnmappedResult(detectedBrand, "Detected by Camera Scan (Beta)");
  }
}

function renderVisionCandidates(matches) {
  el.visionCandidates.classList.remove("hidden");
  el.visionCandidates.innerHTML = matches
    .map(
      (m, idx) =>
        `<button class="chip" data-cand-idx="${idx}">${escapeHtml(m.entry.brandName)}</button>`
    )
    .join("");
  el.visionCandidates.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = matches[Number(btn.dataset.candIdx)].entry;
      showCompanyResult(m.brandName, m.company, m.categories, "Camera Scan (Beta)");
    });
  });
}

/* ============================================================
   RECENT SCANS & HELPERS
   ============================================================ */
function addRecent(item) {
  state.recentScans = [
    item,
    ...state.recentScans.filter((r) => r.brandName !== item.brandName),
  ].slice(0, 8);
  saveRecent();
  renderRecent();
}

function renderRecent() {
  if (!state.recentScans.length) {
    el.recentSection.classList.add("hidden");
    return;
  }
  el.recentSection.classList.remove("hidden");
  el.recentList.innerHTML = state.recentScans
    .map(
      (r, idx) => `
      <button class="recent-chip" data-recent-idx="${idx}">
        <span class="dot ${r.zone}"></span>
        <span>${escapeHtml(r.brandName)}</span>
      </button>`
    )
    .join("");

  el.recentList.querySelectorAll(".recent-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const r = state.recentScans[Number(btn.dataset.recentIdx)];
      const company = state.dataset.companies.find((c) => c.id === r.companyId);
      if (company) showCompanyResult(r.brandName, company, r.categories);
    });
  });
}

function loadRecent() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY_RECENT) || "[]");
  } catch {
    return [];
  }
}

function saveRecent() {
  try {
    localStorage.setItem(STORAGE_KEY_RECENT, JSON.stringify(state.recentScans));
  } catch {
    // Ignore storage quota errors
  }
}

function normalize(str) {
  return (str || "").toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

function similarity(a, b) {
  if (!a || !b) return 0;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return 1 - dp[a.length][b.length] / Math.max(a.length, b.length);
}

function daysSince(isoDate) {
  const ms = Date.now() - new Date(isoDate).getTime();
  return Math.floor(ms / (1000 * 60 * 60 * 24));
}

function formatUsd(n) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(n || 0);
}

function formatCategory(cat) {
  if (!cat) return "same aisle";
  return cat.replace(/-/g, " ");
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
