#!/usr/bin/env python3
"""
OutFox Live Data Pipeline
-------------------------
Merges:
  1. Base company/brand catalog from docs/data/corporations.json
  2. Manual pins/overrides/new companies from data/overrides.json
  3. Live 2-cycle corporate PAC disbursements from OpenFEC API
  4. Live Fox News Channel observed ad CSVs from WhoAdvertisesOn on GitHub

Writes compiled static JSON back to docs/data/corporations.json.
"""

from __future__ import annotations

import csv
import io
import json
import os
import re
import sys
import time
import unicodedata
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import requests

ROOT = Path(__file__).resolve().parent.parent
CORPS_PATH = ROOT / "docs" / "data" / "corporations.json"
OVERRIDES_PATH = ROOT / "data" / "overrides.json"

FEC_BASE = "https://api.open.fec.gov/v1"
FEC_API_KEY = os.environ.get("FEC_API_KEY", "").strip()
GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "").strip()

WHO_ADVERTISES_REPO = "WhoAdvertisesOn/WhoAdvertisesOn"
REQUEST_TIMEOUT = 30
TRADE_FLAG_FLOOR_USD = 5000

CORP_STOPWORDS = {
    "inc", "incorporated", "llc", "lp", "ltd", "limited", "corp",
    "corporation", "co", "company", "companies", "holdings", "holding",
    "group", "brands", "brand", "products", "international", "us", "usa",
    "north", "america", "the", "and", "of", "pac", "political", "action",
    "committee", "employees", "good", "government", "fund", "federal",
    "for", "united", "states",
}

# Short/generic brand names that must ONLY match an advertiser string exactly
EXACT_ONLY_FOX_TERMS = {
    "all", "act", "ace", "axe", "ban", "bite", "brut", "dawn", "dial",
    "dove", "edge", "eos", "gain", "glad", "hello", "honest", "ivory",
    "jason", "kind", "kraft", "live", "mac", "mars", "method", "nair",
    "native", "nice", "nix", "off", "olay", "oxy", "pert", "pledge",
    "poise", "purex", "raid", "refresh", "rene", "renu", "rhode", "ritz",
    "sabra", "scope", "scott", "secret", "simple", "simply", "smartly",
    "soothe", "sprite", "sure", "target", "terra", "tide", "tone", "tums",
    "veet", "viva", "degree", "finish", "fleet", "matrix", "origins",
    "philosophy", "popular", "vital", "boston", "firefly", "caboo",
}

session = requests.Session()
session.headers.update({"User-Agent": "OutFox-DataPipeline/1.0 (GitHub Actions)"})


def normalize(text: str) -> str:
    if not text:
        return ""
    s = unicodedata.normalize("NFD", str(text))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.lower().replace("&", " and ")
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def core_tokens(text: str) -> list[str]:
    return [t for t in normalize(text).split() if t and t not in CORP_STOPWORDS]


def strip_corp_suffixes(text: str) -> str:
    return " ".join(core_tokens(text))


def contains_whole_phrase(haystack: str, needle: str) -> bool:
    if not haystack or not needle:
        return False
    return f" {needle} " in f" {haystack} "


# =============================================================================
# OPENFEC API CLIENT WITH CACHING & RATE-LIMIT BACKOFF
# =============================================================================
class OpenFecClient:
    def __init__(self, api_key: str):
        self.api_key = api_key
        self.committee_cache: dict[str, dict[str, Any]] = {}
        self.candidate_cache: dict[str, dict[str, Any]] = {}
        self.request_count = 0

    def get(self, endpoint: str, params: dict[str, Any] | list[tuple[str, Any]]) -> dict[str, Any]:
        url = f"{FEC_BASE}{endpoint}"
        if isinstance(params, dict):
            req_params: list[tuple[str, Any]] = []
            for k, v in params.items():
                if isinstance(v, list):
                    for item in v:
                        req_params.append((k, item))
                elif v is not None:
                    req_params.append((k, v))
        else:
            req_params = list(params)
        req_params.append(("api_key", self.api_key))

        for attempt in range(5):
            time.sleep(0.22)  # Stay smoothly below OpenFEC burst limits
            self.request_count += 1
            try:
                resp = session.get(url, params=req_params, timeout=REQUEST_TIMEOUT)
                if resp.status_code == 429:
                    wait = 8 * (attempt + 1)
                    print(f"  [OpenFEC 429] Sleeping {wait}s before retry...", flush=True)
                    time.sleep(wait)
                    continue
                if resp.status_code >= 500:
                    wait = 3 * (attempt + 1)
                    print(f"  [OpenFEC {resp.status_code}] Retrying in {wait}s...", flush=True)
                    time.sleep(wait)
                    continue
                resp.raise_for_status()
                return resp.json()
            except requests.RequestException as exc:
                if attempt == 4:
                    raise RuntimeError(f"OpenFEC request failed for {endpoint}: {exc}") from exc
                time.sleep(2 * (attempt + 1))
        return {"results": [], "pagination": {"pages": 0}}

    def find_corporate_pacs(self, queries: list[str], cycles: list[int]) -> list[dict[str, Any]]:
        found: dict[str, dict[str, Any]] = {}
        for raw_q in queries:
            q_clean = re.sub(r"[.,()]", " ", raw_q).strip()
            q_tokens = core_tokens(q_clean)
            if not q_tokens:
                continue

            data = self.get(
                "/committees/",
                {
                    "q": q_clean,
                    "organization_type": "C",
                    "committee_type": ["Q", "N"],
                    "cycle": cycles,
                    "per_page": 20,
                    "sort": "-last_f1_date",
                },
            )
            for c in data.get("results", []):
                cid = c.get("committee_id")
                if not cid:
                    continue
                c_cycles = set(c.get("cycles") or [])
                if not any(yr in c_cycles for yr in cycles):
                    continue

                # Strict whole-token check so "Mars" never matches "Marsh"
                haystack_tokens = set(
                    normalize(
                        f"{c.get('name', '')} {c.get('connected_organization_name', '')}"
                    ).split()
                )
                if all(tok in haystack_tokens for tok in q_tokens):
                    found[cid] = c
                    self.committee_cache[cid] = c
        return list(found.values())

    def get_disbursements_by_recipient(self, committee_id: str, cycles: list[int]) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        page = 1
        while True:
            data = self.get(
                "/schedules/schedule_b/by_recipient_id/",
                {
                    "committee_id": committee_id,
                    "cycle": cycles,
                    "per_page": 100,
                    "page": page,
                    "sort": "-total",
                },
            )
            batch = data.get("results", [])
            rows.extend(batch)
            pages = data.get("pagination", {}).get("pages", 1)
            if page >= pages or page >= 25 or not batch:
                break
            page += 1
        return rows

    def hydrate_committees(self, committee_ids: set[str]) -> None:
        missing = sorted(cid for cid in committee_ids if cid and cid not in self.committee_cache)
        for i in range(0, len(missing), 25):
            chunk = missing[i : i + 25]
            data = self.get(
                "/committees/",
                {"committee_id": chunk, "per_page": 100},
            )
            seen = set()
            for c in data.get("results", []):
                cid = c.get("committee_id")
                if cid:
                    self.committee_cache[cid] = c
                    seen.add(cid)
            for cid in chunk:
                if cid not in seen:
                    self.committee_cache[cid] = {}

        # Resolve candidate party for Leadership PACs / committees lacking direct party field
        cand_ids: set[str] = set()
        for cid in missing:
            c = self.committee_cache.get(cid) or {}
            if not c.get("party"):
                for cand_id in (c.get("sponsor_candidate_ids") or []) + (c.get("candidate_ids") or []):
                    if cand_id and cand_id not in self.candidate_cache:
                        cand_ids.add(cand_id)

        missing_cands = sorted(cand_ids)
        for i in range(0, len(missing_cands), 25):
            chunk = missing_cands[i : i + 25]
            data = self.get(
                "/candidates/",
                {"candidate_id": chunk, "per_page": 100},
            )
            seen = set()
            for cand in data.get("results", []):
                cand_id = cand.get("candidate_id")
                if cand_id:
                    self.candidate_cache[cand_id] = cand
                    seen.add(cand_id)
            for cand_id in chunk:
                if cand_id not in seen:
                    self.candidate_cache[cand_id] = {}

    def classify_committee_party(self, committee_id: str) -> tuple[str | None, dict[str, Any]]:
        c = self.committee_cache.get(committee_id) or {}
        party = (c.get("party") or "").upper()
        if party in ("DEM", "DFL"):
            return "DEM", c
        if party == "REP":
            return "REP", c

        # Fallback to sponsoring candidate party (Leadership PACs, etc.)
        for cand_id in (c.get("sponsor_candidate_ids") or []) + (c.get("candidate_ids") or []):
            cand = self.candidate_cache.get(cand_id) or {}
            c_party = (cand.get("party") or "").upper()
            if c_party in ("DEM", "DFL"):
                return "DEM", c
            if c_party == "REP":
                return "REP", c

        return None, c

    def fetch_executive_giving(
        self, exec_cfg: dict[str, Any], cycles: list[int]
    ) -> dict[str, Any] | None:
        name = exec_cfg.get("name", "").strip()
        employer = exec_cfg.get("employer", "").strip()
        if not name:
            return None

        params: dict[str, Any] = {
            "contributor_name": name,
            "two_year_transaction_period": cycles,
            "is_individual": "true",
            "per_page": 100,
            "sort": "-contribution_receipt_date",
        }
        if employer:
            params["contributor_employer"] = employer

        data = self.get("/schedules/schedule_a/", params)
        rows = data.get("results", [])
        if not rows:
            return None

        rec_ids = {r.get("committee_id") for r in rows if r.get("committee_id")}
        self.hydrate_committees(rec_ids)

        dem = 0.0
        gop = 0.0
        for r in rows:
            if r.get("memo_code") == "X":
                continue
            amt = float(r.get("contribution_receipt_amount") or 0)
            party, _ = self.classify_committee_party(r.get("committee_id", ""))
            if party == "DEM":
                dem += amt
            elif party == "REP":
                gop += amt

        dem = max(0.0, dem)
        gop = max(0.0, gop)
        if dem + gop < 2500:
            return None

        cycle_str = "–".join(str(c) for c in cycles)
        role = exec_cfg.get("role", "Executive")
        return {
            "auto": True,
            "label": f"{role} Donations",
            "detail": (
                f"{name} ({role}) itemized individual federal giving ({cycle_str}): "
                f"${round(dem):,} DEM / ${round(gop):,} REP."
            ),
            "source_url": (
                "https://www.fec.gov/data/receipts/individual-contributions/"
                f"?contributor_name={requests.utils.quote(name)}"
            ),
        }


# =============================================================================
# WHOADVERTISESON FOX NEWS CHANNEL CSV LOADER
# =============================================================================
def parse_flexible_date(val: str) -> str | None:
    if not val:
        return None
    s = val.strip().split("T")[0].split(" ")[0]
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m-%d-%Y", "%Y/%m/%d", "%m/%d/%y"):
        try:
            return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def fetch_fox_news_observations() -> list[dict[str, str]]:
    headers = {"Accept": "application/vnd.github+json"}
    if GITHUB_TOKEN:
        headers["Authorization"] = f"Bearer {GITHUB_TOKEN}"

    tree_data = None
    branch_used = "main"
    for branch in ("main", "master"):
        resp = session.get(
            f"https://api.github.com/repos/{WHO_ADVERTISES_REPO}/git/trees/{branch}?recursive=1",
            headers=headers,
            timeout=REQUEST_TIMEOUT,
        )
        if resp.status_code == 200:
            tree_data = resp.json()
            branch_used = branch
            break

    if not tree_data:
        print("[WARN] Could not inspect WhoAdvertisesOn GitHub tree.", flush=True)
        return []

    csv_paths = [
        item["path"]
        for item in tree_data.get("tree", [])
        if item.get("type") == "blob" and item.get("path", "").lower().endswith(".csv")
    ]

    # Prefer FoxNewsChannel_ObservedAdvertisements.csv (has DateObserved + ShowName)
    preferred = [
        p for p in csv_paths
        if "foxnews" in p.lower() and "observedadvertisements" in p.lower()
    ]
    if not preferred:
        preferred = [
            p for p in csv_paths
            if "foxnews" in p.lower() and "recent" in p.lower()
        ]
    if not preferred:
        print("[WARN] No Fox News CSV found in WhoAdvertisesOn repository.", flush=True)
        return []

    target_path = preferred[0]
    raw_url = f"https://raw.githubusercontent.com/{WHO_ADVERTISES_REPO}/{branch_used}/{target_path}"
    print(f"Downloading Fox News CSV: {raw_url}", flush=True)
    resp = session.get(raw_url, timeout=REQUEST_TIMEOUT)
    resp.raise_for_status()

    text = resp.content.decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        return []

    fields_lower = {f.lower().strip(): f for f in reader.fieldnames}

    def pick_col(candidates: list[str]) -> str | None:
        for cand in candidates:
            for fl, orig in fields_lower.items():
                if cand == fl or cand in fl:
                    return orig
        return None

    adv_col = pick_col(["advertiser", "brand", "company", "sponsor", "entity", "name"])
    parent_col = pick_col(["parent", "parentcompany", "owner"])
    date_col = pick_col(["dateobserved", "date_observed", "lastseen", "last_seen", "date"])
    show_col = pick_col(["showname", "show_name", "show", "program"])

    if not adv_col:
        print(f"[WARN] Could not find advertiser column in {reader.fieldnames}", flush=True)
        return []

    observations: list[dict[str, str]] = []
    for row in reader:
        adv = (row.get(adv_col) or "").strip()
        if not adv:
            continue
        obs_date = parse_flexible_date(row.get(date_col, "")) if date_col else None
        if not obs_date:
            # RecentTopAdvertisers fallback has no per-row date; use today's date only if recent table
            if "recent" in target_path.lower():
                obs_date = date.today().isoformat()
            else:
                continue
        observations.append(
            {
                "advertiser": adv,
                "advertiser_norm": normalize(adv),
                "advertiser_clean": strip_corp_suffixes(adv),
                "parent_norm": normalize(row.get(parent_col, "")) if parent_col else "",
                "date": obs_date,
                "show": (row.get(show_col) or "").strip() if show_col else "",
            }
        )

    print(f"Loaded {len(observations):,} Fox News ad observations.", flush=True)
    return observations


def build_fox_matcher_terms(company: dict[str, Any], override: dict[str, Any]) -> tuple[set[str], set[str], set[str]]:
    """Returns (exact_terms, phrase_terms, exclude_terms)."""
    raw_terms: list[str] = []
    if override.get("fox_match_terms"):
        raw_terms.extend(override["fox_match_terms"])
    else:
        raw_terms.append(company.get("name", ""))
        raw_terms.extend(company.get("aliases", []))
        raw_terms.extend(b.get("name", "") for b in company.get("brands", []))

    exact_terms: set[str] = set()
    phrase_terms: set[str] = set()
    exclude_terms = {normalize(x) for x in override.get("fox_exclude_terms", []) if x}

    for raw in raw_terms:
        n = normalize(raw)
        c = strip_corp_suffixes(raw)
        for cand in (n, c):
            if not cand or len(cand) < 2 or cand in exclude_terms:
                continue
            exact_terms.add(cand)
            if cand not in EXACT_ONLY_FOX_TERMS and len(cand) >= 5:
                phrase_terms.add(cand)

    return exact_terms, phrase_terms, exclude_terms


def find_latest_fox_sighting(
    company: dict[str, Any],
    override: dict[str, Any],
    observations: list[dict[str, str]],
) -> dict[str, str] | None:
    if override.get("skip_fox"):
        return None

    exact_terms, phrase_terms, exclude_terms = build_fox_matcher_terms(company, override)
    latest: dict[str, str] | None = None

    for obs in observations:
        adv_n = obs["advertiser_norm"]
        adv_c = obs["advertiser_clean"]
        par_n = obs["parent_norm"]

        if adv_n in exclude_terms or adv_c in exclude_terms:
            continue

        matched = False
        if adv_n in exact_terms or adv_c in exact_terms or (par_n and par_n in exact_terms):
            matched = True
        else:
            for term in phrase_terms:
                if contains_whole_phrase(adv_n, term) or (par_n and contains_whole_phrase(par_n, term)):
                    matched = True
                    break

        if matched:
            if latest is None or obs["date"] > latest["date"]:
                latest = obs

    return latest


# =============================================================================
# MAIN PIPELINE ORCHESTRATION
# =============================================================================
def load_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def main() -> int:
    if not FEC_API_KEY:
        print("ERROR: FEC_API_KEY environment variable is not set.", file=sys.stderr)
        print("Get a free key at https://api.data.gov/signup/ and save it as a repo secret.", file=sys.stderr)
        return 1

    base_data = load_json(CORPS_PATH, {"companies": []})
    overrides = load_json(OVERRIDES_PATH, {"cycles": [2024, 2026], "companies": {}, "extra_companies": []})
    cycles: list[int] = [int(c) for c in overrides.get("cycles", [2024, 2026])]
    company_overrides: dict[str, dict[str, Any]] = overrides.get("companies", {})

    # Merge any extra companies defined in overrides.json
    companies_by_id = {c["id"]: c for c in base_data.get("companies", [])}
    for extra in overrides.get("extra_companies", []):
        if extra.get("id") and extra["id"] not in companies_by_id:
            companies_by_id[extra["id"]] = extra
            base_data["companies"].append(extra)

    companies: list[dict[str, Any]] = base_data.get("companies", [])
    print(f"Processing {len(companies)} companies for cycles {cycles}...", flush=True)

    fec = OpenFecClient(FEC_API_KEY)
    fox_observations = fetch_fox_news_observations()

    # Pass 1: Resolve corporate PAC committee IDs and collect raw recipient disbursements
    company_pac_data: dict[str, dict[str, Any]] = {}
    all_recipient_ids: set[str] = set()

    for comp in companies:
        cid = comp["id"]
        ov = company_overrides.get(cid, {})
        if ov.get("skip_fec"):
            company_pac_data[cid] = {"pac_ids": [], "rows": []}
            continue

        pac_ids: list[str] = list(ov.get("fec_committee_ids", []))
        if not pac_ids:
            queries = ov.get("fec_queries") or [strip_corp_suffixes(comp["name"])]
            matched_pacs = fec.find_corporate_pacs(queries, cycles)
            pac_ids = [p["committee_id"] for p in matched_pacs if p.get("committee_id")]

        all_rows: list[dict[str, Any]] = []
        for pac_id in pac_ids:
            all_rows.extend(fec.get_disbursements_by_recipient(pac_id, cycles))

        for r in all_rows:
            if r.get("recipient_id"):
                all_recipient_ids.add(r["recipient_id"])

        company_pac_data[cid] = {"pac_ids": pac_ids, "rows": all_rows}
        print(
            f"  {comp['name']}: {len(pac_ids)} PAC(s) {pac_ids} -> {len(all_rows)} recipient rows",
            flush=True,
        )

    # Pass 2: Batch-hydrate all unique recipient committees & sponsoring candidates once
    print(f"Hydrating {len(all_recipient_ids)} unique FEC recipient committees...", flush=True)
    fec.hydrate_committees(all_recipient_ids)

    # Pass 3: Aggregate party splits, Fox News sightings, and unscored context flags
    summary_rows: list[str] = []
    today_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    for comp in companies:
        cid = comp["id"]
        ov = company_overrides.get(cid, {})
        pac_info = company_pac_data[cid]
        pac_ids = pac_info["pac_ids"]

        dem_usd = 0.0
        gop_usd = 0.0
        trade_usd = 0.0
        trade_names: set[str] = set()

        for r in pac_info["rows"]:
            amt = float(r.get("total") or 0)
            rec_id = r.get("recipient_id", "")
            party, rec_meta = fec.classify_committee_party(rec_id)
            if party == "DEM":
                dem_usd += amt
            elif party == "REP":
                gop_usd += amt
            elif rec_meta.get("organization_type") == "T" and amt > 0:
                trade_usd += amt
                if rec_meta.get("name"):
                    trade_names.add(rec_meta["name"].title())

        dem_int = max(0, round(dem_usd))
        gop_int = max(0, round(gop_usd))

        # Match live Fox News ads
        fox_hit = find_latest_fox_sighting(comp, ov, fox_observations)
        fox_last_seen = fox_hit["date"] if fox_hit else ov.get("manual_fox_last_seen")
        fox_show = (
            f"{fox_hit['show']} (ad: {fox_hit['advertiser']})"
            if fox_hit and fox_hit.get("show")
            else (f"Ad: {fox_hit['advertiser']}" if fox_hit else ov.get("manual_fox_show"))
        )

        # Direct FEC committee page link if PAC found, else FEC search page
        if pac_ids:
            fec_url = f"https://www.fec.gov/data/committee/{pac_ids[0]}/?cycle={max(cycles)}"
        else:
            fec_url = f"https://www.fec.gov/data/committees/?q={requests.utils.quote(comp['name'])}"

        core_signals: dict[str, Any] = {
            "pac_cycles": [str(c) for c in cycles],
            "pac_committee_ids": pac_ids,
            "pac_dem_usd": dem_int,
            "pac_gop_usd": gop_int,
            "fox_last_seen": fox_last_seen,
            "fox_show": fox_show,
            "fec_url": fec_url,
        }
        if ov.get("super_pac"):
            core_signals["super_pac"] = ov["super_pac"]

        comp["core_signals"] = core_signals

        # Preserve human-authored flags; regenerate auto flags cleanly
        manual_flags = [
            f for f in comp.get("unscored_flags", []) if not f.get("auto")
        ]
        # Replace manual flags if explicitly overridden in overrides.json
        if "unscored_flags" in ov:
            manual_flags = list(ov["unscored_flags"])

        auto_flags: list[dict[str, Any]] = []
        if trade_usd >= TRADE_FLAG_FLOOR_USD:
            sample_groups = ", ".join(sorted(trade_names)[:3])
            auto_flags.append(
                {
                    "auto": True,
                    "label": "Trade Group PACs",
                    "detail": (
                        f"Corporate PAC gave ${round(trade_usd):,} to industry trade association PACs "
                        f"({sample_groups}) in {'–'.join(str(c) for c in cycles)}."
                    ),
                    "source_url": fec_url,
                }
            )

        for exec_cfg in ov.get("watched_executives", []):
            flag = fec.fetch_executive_giving(exec_cfg, cycles)
            if flag:
                auto_flags.append(flag)

        comp["unscored_flags"] = manual_flags + auto_flags

        summary_rows.append(
            f"| {comp['name']} | {', '.join(pac_ids) or '—'} | ${dem_int:,} | ${gop_int:,} | {fox_last_seen or '—'} |"
        )

    output = {
        "is_starter_seed": False,
        "updated_at": today_iso,
        "cycles": [str(c) for c in cycles],
        "sources": {
            "fec": "OpenFEC API (https://api.open.fec.gov/)",
            "fox_ads": f"WhoAdvertisesOn (https://github.com/{WHO_ADVERTISES_REPO}, ODbL v1.0)",
        },
        "companies": companies,
    }

    CORPS_PATH.parent.mkdir(parents=True, exist_ok=True)
    with CORPS_PATH.open("w", encoding="utf-8") as f:
        json.dump(output, f, indent=2, ensure_ascii=False)
        f.write("\n")

    print(f"\nDone! Updated {CORPS_PATH} using {fec.request_count} OpenFEC API calls.", flush=True)

    # Write audit table to GitHub Actions Step Summary when running in CI
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as sf:
            sf.write(f"## OutFox Live Data Refresh ({today_iso})\n\n")
            sf.write(
                f"- **Companies processed:** {len(companies)}\n"
                f"- **FEC Cycles:** {', '.join(str(c) for c in cycles)}\n"
                f"- **OpenFEC API requests:** {fec.request_count}\n"
                f"- **Fox News observations scanned:** {len(fox_observations):,}\n\n"
            )
            sf.write("| Company | PAC IDs | DEM $ | REP $ | Latest Fox Ad |\n")
            sf.write("| :--- | :--- | ---: | ---: | :--- |\n")
            sf.write("\n".join(summary_rows) + "\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
