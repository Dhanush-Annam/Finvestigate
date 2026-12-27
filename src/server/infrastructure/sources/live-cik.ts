import {bseDirectory} from "./bse.js";
import {nseDirectory} from "./nse.js";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fetchSecJson } from "./live-edgar.js";
import { INDIAN_DOMESTIC_DATA } from "./live-india.js";

type CompanyTickerEntry = {
  cik_str: number;
  ticker: string;
  title: string;
};

interface DirectoryEntry {
  cik: string;
  title: string;
  exchange?: string;
}

interface TickersCacheData {
  timestamp: number;
  entries: Record<string, DirectoryEntry>;
}

let memoryTickersCache: Map<string, DirectoryEntry> | null = null;
let lastFetchTime = 0;
const CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days disk cache for SEC company_tickers_exchange.json

const CACHE_FILE = resolve(process.cwd(), "data", "cache", "sec-directory-v3.json");



const SEC_HEADERS = {

  "Accept-Encoding": "gzip, deflate",
  "Host": "www.sec.gov",
};

async function loadDiskCache(): Promise<Map<string, DirectoryEntry> | null> {
  try {
    const raw = await readFile(CACHE_FILE, "utf8");
    const parsed = JSON.parse(raw) as TickersCacheData;
    if (Date.now() - parsed.timestamp < CACHE_TTL_MS && parsed.entries) {
      const map = new Map<string, DirectoryEntry>();
      for (const [ticker, info] of Object.entries(parsed.entries)) {
        map.set(ticker, info);
      }
      return map;
    }
  } catch (_err) {
    // Disk cache missing or expired
  }
  return null;
}

async function saveDiskCache(cacheMap: Map<string, DirectoryEntry>): Promise<void> {
  if (process.env.VERCEL || process.env.VITEST) {
    return; // Read-only serverless environment
  }
  try {
    await mkdir(resolve(process.cwd(), "data", "cache"), { recursive: true });
    const entriesObj: Record<string, DirectoryEntry> = {};
    for (const [ticker, info] of cacheMap.entries()) {
      entriesObj[ticker] = info;
    }
    const payload: TickersCacheData = {
      timestamp: Date.now(),
      entries: entriesObj,
    };
    await writeFile(CACHE_FILE, JSON.stringify(payload), "utf8");
  } catch (err: any) {
    if (err && (err.code === "EROFS" || err.code === "EACCES" || err.code === "EPERM")) {
      return; // Gracefully continue with memory cache
    }
    console.warn("Failed to write SEC tickers disk cache:", err instanceof Error ? err.message : err);
  }
}

const SMART_ALIASES: Record<string, { ticker: string; cik: string; displayName: string }> = {
  RS: {ticker:"RS",cik:"0000861884",displayName:"Reliance, Inc."},
  INTC: {ticker:"INTC",cik:"0000050863",displayName:"Intel Corporation"},
  NVDA: { ticker: "NVDA", cik: "0001045810", displayName: "NVIDIA CORP" },
  AAPL: { ticker: "AAPL", cik: "0000320193", displayName: "Apple Inc." },
  MSFT: { ticker: "MSFT", cik: "0000789019", displayName: "MICROSOFT CORP" },
  HDFC: { ticker: "HDFCBANK", cik: "BSE-500180", displayName: "HDFC Bank Limited" },
  HDFCBANK: { ticker: "HDFCBANK", cik: "BSE-500180", displayName: "HDFC Bank Limited" },
  HDB: { ticker: "HDB", cik: "0001144967", displayName: "HDFC Bank Limited (ADR)" },
  "INFY.US": {ticker:"INFY.US",cik:"0001067491",displayName:"Infosys Limited (ADR)"},
  INFY: { ticker: "INFY", cik: "BSE-500209", displayName: "Infosys Limited" },
  WIPRO: { ticker: "WIPRO", cik: "BSE-507685", displayName: "Wipro Limited" },
  WIT: { ticker: "WIT", cik: "0001123799", displayName: "Wipro Limited (ADR)" },
  ICICI: { ticker: "ICICIBANK", cik: "BSE-532174", displayName: "ICICI Bank Limited" },
  ICICIBANK: { ticker: "ICICIBANK", cik: "BSE-532174", displayName: "ICICI Bank Limited" },
  IBN: { ticker: "IBN", cik: "0001103838", displayName: "ICICI Bank Limited (ADR)" },
  ITC: { ticker: "ITC", cik: "BSE-500875", displayName: "ITC Limited" },
  LT: { ticker: "LT", cik: "BSE-500510", displayName: "Larsen & Toubro Limited" },
  BHARTIARTL: { ticker: "BHARTIARTL", cik: "BSE-532454", displayName: "Bharti Airtel Limited" },
  SBIN: { ticker: "SBIN", cik: "BSE-500112", displayName: "State Bank of India" },
  RELIANCE: { ticker: "RELIANCE", cik: "BSE-500325", displayName: "Reliance Industries Limited" },
  TCS: { ticker: "TCS", cik: "BSE-532540", displayName: "Tata Consultancy Services Ltd" },
  TATAMOTORS: { ticker: "TATAMOTORS", cik: "BSE-500570", displayName: "Tata Motors Limited" },
};

let pendingDirectory: Promise<void> | undefined;
let retryAfter = 0;

const PINNED_TICKERS = new Set(["AAPL", "NVDA", "INTC", "INFY", "TCS", "WIPRO"]);

function parseSecDirectoryPayload(raw: unknown): Map<string, DirectoryEntry> {
  const entries = new Map<string, DirectoryEntry>();
  if (!raw || typeof raw !== "object") return entries;

  // Format A: company_tickers_exchange.json -> { fields: ["cik","name","ticker","exchange"], data: [...] }
  const maybeExchange = raw as { fields?: unknown; data?: unknown };
  if (Array.isArray(maybeExchange.fields) && Array.isArray(maybeExchange.data)) {
    const idxCik = maybeExchange.fields.indexOf("cik");
    const idxName = maybeExchange.fields.indexOf("name");
    const idxTicker = maybeExchange.fields.indexOf("ticker");
    const idxExchange = maybeExchange.fields.indexOf("exchange");
    if (idxCik >= 0 && idxName >= 0 && idxTicker >= 0) {
      for (const row of maybeExchange.data) {
        if (!Array.isArray(row)) continue;
        const cikNum = Number(row[idxCik]);
        const name = typeof row[idxName] === "string" ? row[idxName].trim() : "";
        const ticker = typeof row[idxTicker] === "string" ? row[idxTicker].trim().toUpperCase() : "";
        const exchange =
          idxExchange >= 0 && typeof row[idxExchange] === "string" && row[idxExchange].trim()
            ? row[idxExchange].trim()
            : undefined;
        if (!ticker || !name || !Number.isSafeInteger(cikNum)) continue;
        entries.set(ticker, { cik: String(cikNum).padStart(10, "0"), title: name, exchange });
      }
      if (entries.size) return entries;
    }
  }

  // Format B: company_tickers.json -> Record<string, CompanyTickerEntry> or array
  for (const item of Object.values(raw as Record<string, CompanyTickerEntry>)) {
    if (!item?.ticker || !item.title || !Number.isSafeInteger(item.cik_str)) continue;
    entries.set(item.ticker.toUpperCase(), {
      cik: String(item.cik_str).padStart(10, "0"),
      title: item.title,
    });
  }
  return entries;
}

async function populateDirectory() {
  const cached = process.env.VITEST ? null : await loadDiskCache();
  if (cached) {
    memoryTickersCache = cached;
    lastFetchTime = Date.now();
    return;
  }
  const raw = await fetchSecJson<unknown>(
    "https://www.sec.gov/files/company_tickers_exchange.json", SEC_HEADERS, 8000);
  const entries = parseSecDirectoryPayload(raw);
  if (!entries.size) throw Error("Filing source unavailable.");
  memoryTickersCache = entries;
  lastFetchTime = Date.now();
  await saveDiskCache(entries);
}

async function ensureDirectory() {
  if (memoryTickersCache && Date.now()-lastFetchTime < CACHE_TTL_MS) return;
  if (Date.now() < retryAfter) return;
  pendingDirectory ??= populateDirectory().catch(() => {
    retryAfter = Date.now()+30000;
  }).finally(() => {pendingDirectory = undefined;});
  await pendingDirectory;
}

function indianListing(symbol:string){
  const item=nseDirectory.get(symbol);
  if(!item) return null;
  const alias=SMART_ALIASES[symbol];
  if(alias?.cik.startsWith("BSE-") && alias.ticker===symbol) return alias;
  return {ticker:symbol+".NS",displayName:item.displayName,cik:"NSE-"+item.isin};
}

export async function resolveCik(tickerOrName: string): Promise<{ cik: string; displayName: string; ticker: string } | null> {
  const query = tickerOrName.trim().toUpperCase();
  if (!query) return null;

  if(query.endsWith(".BO") || query.startsWith("BSE:")){
    const key=query.replace(/^BSE:/,"").replace(/\.BO$/,"");
    const rows=bseDirectory.filter(b=>b.code===key || b.symbol===key);
    if(rows.length!==1) return null;
    const {ticker,cik,displayName}=rows[0];
    return {ticker,cik,displayName};
  }
  if(query.endsWith(".NS")) return indianListing(query.slice(0,-3));
  if(/^IN[A-Z0-9]{10}$/.test(query)){
    const hit=[...nseDirectory.values()].find(item=>item.isin===query);
    if(hit) return indianListing(hit.symbol);
    const bse=bseDirectory.find(b=>b.isin===query);
    if(bse) return resolveCik(bse.ticker);
  }
  if (query === "INFOSYS" || query === "INFOSYS LIMITED") throw Error("Choose INFY for India or INFY.US for the US ADR.");
  if (Object.hasOwn(SMART_ALIASES, query)) {
    return SMART_ALIASES[query];
  }

  try {
    await ensureDirectory();
    if (!memoryTickersCache) {
      if(indianListing(query)) throw Error("Choose "+query+".NS to open the Indian listing while the SEC directory is offline.");
      throw Error("Filing source unavailable.");
    }
    if (memoryTickersCache) {
      // Direct ticker lookup
      const direct = memoryTickersCache.get(query);
      if (direct) {
        return {
          cik: direct.cik,
          displayName: direct.title,
          ticker: query,
        };
      }

      const domestic=indianListing(query);
      if(domestic) return domestic;
      const matches = [...memoryTickersCache.entries()].filter(([,info]) =>
        /^\d{1,10}$/.test(query) ? info.cik===query.padStart(10,"0") : info.title.toUpperCase().includes(query));
      if (matches.length === 1) {
        const [ticker,info] = matches[0];
        if (ticker==="INFY") return SMART_ALIASES["INFY.US"];
        if (SMART_ALIASES[ticker]?.cik.startsWith("BSE-")) return null;
        return {ticker,cik:info.cik,displayName:info.title};
      }
      if (matches.length > 1) {
        const suggestions = matches
          .filter(([t]) => !SMART_ALIASES[t]?.cik.startsWith("BSE-"))
          .slice(0, 5)
          .map(([t]) => t);
        if (suggestions.length > 1) {
          throw Error(`Choose an exact ticker: ${suggestions.join(", ")}.`);
        }
      }
    }

    return null;
  } catch (error) {
    if(error instanceof Error && error.message.startsWith("Choose ")) throw error;
    throw Error("Filing source unavailable.", {cause:error});
  }
}

export interface SearchResultItem {
  ticker: string;
  displayName: string;
  market: "US" | "IN";
  cik: string;
  exchange?: string;
  pinned?: boolean;
  sourceType?: "curated" | "sec" | "nse" | "bse";
}

const FEATURED_TICKERS: SearchResultItem[] = [
  { ticker: "MSFT", displayName: "Microsoft Corp", market: "US", cik: "0000789019", exchange: "Nasdaq", sourceType: "sec", pinned: false },
  { ticker: "COST", displayName: "Costco Wholesale Corp", market: "US", cik: "0000909832", exchange: "Nasdaq", sourceType: "sec", pinned: false },
  { ticker: "JPM", displayName: "JPMorgan Chase & Co", market: "US", cik: "0000019617", exchange: "NYSE", sourceType: "sec", pinned: false },
  { ticker: "NVDA", displayName: "NVIDIA Corp", market: "US", cik: "0001045810", exchange: "Nasdaq", sourceType: "curated", pinned: true },
  { ticker: "AAPL", displayName: "Apple Inc.", market: "US", cik: "0000320193", exchange: "Nasdaq", sourceType: "curated", pinned: true },
  { ticker: "TCS", displayName: "Tata Consultancy Services Ltd", market: "IN", cik: "BSE-532540", exchange: "NSE/BSE", sourceType: "curated", pinned: true },
  { ticker: "INFY", displayName: "Infosys Limited", market: "IN", cik: "BSE-500209", exchange: "NSE/BSE", sourceType: "curated", pinned: true },
  { ticker: "INTC", displayName: "Intel Corp", market: "US", cik: "0000050863", exchange: "Nasdaq", sourceType: "curated", pinned: true },
  { ticker: "AMZN", displayName: "Amazon.com Inc.", market: "US", cik: "0001018724", exchange: "Nasdaq", sourceType: "sec", pinned: false },
  { ticker: "GOOGL", displayName: "Alphabet Inc.", market: "US", cik: "0001652044", exchange: "Nasdaq", sourceType: "sec", pinned: false },
  { ticker: "TSLA", displayName: "Tesla, Inc.", market: "US", cik: "0001318605", exchange: "Nasdaq", sourceType: "sec", pinned: false },
  { ticker: "INFY.US", displayName: "Infosys Limited (ADR)", market: "US", cik: "0001067491", exchange: "NYSE", sourceType: "sec", pinned: false },
];

export async function searchCompanies(query: string): Promise<SearchResultItem[]> {
  const cleanQ = query.trim().toUpperCase();
  if (!cleanQ) {
    return FEATURED_TICKERS.slice(0, 8);
  }

  const results: SearchResultItem[] = [];
  const added = new Set<string>();

  // 1. Check Indian domestic companies first
  for (const [sym, data] of Object.entries(INDIAN_DOMESTIC_DATA)) {
    if (sym.includes(cleanQ) || data.displayName.toUpperCase().includes(cleanQ)) {
      results.push({
        ticker: sym,
        displayName: data.displayName,
        market: "IN",
        cik: `BSE-${data.bseScrip}`,
        exchange: "NSE/BSE",
        pinned: true,
        sourceType: "curated",
      });
      added.add(sym);
    }
  }

  // 2. Check featured list
  for (const item of FEATURED_TICKERS) {
    if (!added.has(item.ticker)) {
      if (item.ticker.includes(cleanQ) || item.displayName.toUpperCase().includes(cleanQ)) {
        results.push(item);
        added.add(item.ticker);
      }
    }
  }

  // Keep common tickers available even when the SEC directory is offline.
  if (!cleanQ.endsWith(".NS") && !cleanQ.endsWith(".BO") && !cleanQ.startsWith("BSE:") && !results.some(item => item.ticker === cleanQ) && cleanQ.length >= 1) {
    await ensureDirectory();

  }
  const direct = memoryTickersCache?.get(cleanQ);
  if (direct && !added.has(cleanQ) && !SMART_ALIASES[cleanQ]?.cik.startsWith("BSE-")) {
    results.unshift({
      ticker: cleanQ,
      displayName: direct.title,
      market: "US",
      cik: direct.cik,
      exchange: direct.exchange,
      pinned: PINNED_TICKERS.has(cleanQ),
      sourceType: PINNED_TICKERS.has(cleanQ) ? "curated" : "sec",
    });
    added.add(cleanQ);
  }
  const cik = /^\d{1,10}$/.test(cleanQ) ? cleanQ.padStart(10,"0") : null;
  if (memoryTickersCache) {
    for (const [sym, info] of memoryTickersCache.entries()) {
      // Rank all candidates before limiting so late exact names remain visible.
      if (!added.has(sym) && !SMART_ALIASES[sym]?.cik.startsWith("BSE-")) {
        if (info.cik === cik || sym.startsWith(cleanQ) || info.title.toUpperCase().includes(cleanQ)) {
          results.push({
            ticker: sym,
            displayName: info.title,
            market: "US",
            cik: info.cik,
            exchange: info.exchange,
            pinned: PINNED_TICKERS.has(sym),
            sourceType: PINNED_TICKERS.has(sym) ? "curated" : "sec",
          });
          added.add(sym);
        }
      }
    }
  }

  const raw=cleanQ.replace(/\.NS$/,"");
  const indian:SearchResultItem[]=[];
  for(const [sym,entry] of nseDirectory){
    if(!raw || !(sym.startsWith(raw) || entry.displayName.toUpperCase().includes(raw) || entry.isin===raw)) continue;
    const listing=indianListing(sym)!;
    if(!added.has(listing.ticker)) {
      indian.push({
        ...listing,
        market:"IN",
        exchange:"NSE",
        pinned:PINNED_TICKERS.has(listing.ticker),
        sourceType:PINNED_TICKERS.has(listing.ticker)?"curated":"nse",
      });
    }
  }
  const bseQuery=cleanQ.replace(/^BSE:/,"").replace(/\.BO$/,"");
  const explicit=cleanQ.endsWith(".BO")||cleanQ.startsWith("BSE:");
  const exactBse=new Set<string>();
  for(const b of bseDirectory){
    const exact=[b.code,b.isin,b.symbol].includes(bseQuery);
    if(!bseQuery || (!exact&&!b.displayName.toUpperCase().includes(bseQuery)&&!b.symbol.startsWith(bseQuery))) continue;
    if(!explicit && !exact && nseDirectory.get(b.symbol)?.isin===b.isin) continue;
    if(exact) exactBse.add(b.ticker);
    indian.push({
      ticker:b.ticker,
      displayName:b.displayName,
      cik:b.cik,
      market:"IN",
      exchange:"BSE",
      pinned:false,
      sourceType:"bse",
    });
  }
  if(!memoryTickersCache && !results.length && !indian.length) throw Error("Filing source unavailable.");
  const score=(item:SearchResultItem)=>item.ticker===cleanQ?6:
    exactBse.has(item.ticker)?(explicit?7:4):item.displayName.toUpperCase()===raw?5:
    item.market==="IN" && item.ticker.replace(/\.NS$/,"")===raw?4:
    item.displayName.toUpperCase().startsWith(raw)?3:item.ticker.startsWith(raw)?2:1;
  return [...results,...indian].sort((a,b)=>score(b)-score(a)).slice(0,10);
}
