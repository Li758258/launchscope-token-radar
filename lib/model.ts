// LaunchScope model: sealed DefiLlama snapshot in, ranked pre-token board out.
//
// Pricing idea: a protocol with no token is priced off the protocols in the same
// snapshot whose token already trades. For every live-token protocol we take
// mcap / TVL; a category's comparable is the median of its live peers, shrunk
// toward the global median when the category has few peers, then clamped.
// The implied launch value is
//
//   implied = TVL x comparable x growth x maturity x breadth
//
//   growth   = 1 + clamp(change_7d, -60, 120) / 100 x 0.35   (missing: 0)
//   maturity = 0.65 + 0.35 x min(age_days, 1095) / 1095       (unknown age: 365)
//   breadth  = 1 + 0.015 x min(chains - 1, 6)
//
// Every input is a snapshot field; no protocol name is special-cased. Bear and
// bull scenarios widen with low confidence, so thin data shows as a wide range
// instead of false precision. A missing token record never proves a launch.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export const MODEL_VERSION = 'launchscope-1';
export const EARLY_ROWS = 180;
export const LIVE_ROWS = 30;

const DAY_MS = 86_400_000;
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const PRODUCT_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Same product test the watchlist uses: not a wrapped, staked, bridged or versioned product. */
export function isRankable(p: SnapshotProtocol): boolean {
  return (
    isPreToken(p) &&
    !VERSIONED.test(p.name) &&
    !(p.category !== null && PRODUCT_CATEGORIES.has(p.category)) &&
    !PRODUCT_WORD.test(p.name) &&
    !EXCHANGE_PREFIX.test(p.name)
  );
}

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export interface Comparable {
  ratio: number;
  peers: number;
  scope: 'category' | 'global';
  global_ratio: number;
}

/** Category mcap/TVL median of live-token peers, shrunk toward the global median. */
export function comparables(snapshot: Snapshot): Map<string, Comparable> {
  const live = snapshot.protocols.filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX');
  // Winsorise each peer ratio at 3x: a handful of snapshot rows carry market caps
  // hundreds of times their TVL, and one broken ratio must not price a category.
  const peerRatio = (p: SnapshotProtocol): number => clamp(p.mcap_usd! / p.tvl_usd, 0.01, 3);
  const globalRatio = clamp(median(live.map(peerRatio)), 0.05, 1.5);
  const byCategory = new Map<string, number[]>();
  for (const p of live) {
    if (p.category === null) continue;
    const list = byCategory.get(p.category) ?? [];
    list.push(peerRatio(p));
    byCategory.set(p.category, list);
  }
  const out = new Map<string, Comparable>();
  for (const [category, ratios] of byCategory) {
    const n = ratios.length;
    const shrunk = n >= 3 ? (n * median(ratios) + 5 * globalRatio) / (n + 5) : globalRatio;
    out.set(category, { ratio: clamp(shrunk, 0.05, 1.5), peers: n, scope: n >= 3 ? 'category' : 'global', global_ratio: round4(globalRatio) });
  }
  out.set('__global__', { ratio: globalRatio, peers: live.length, scope: 'global', global_ratio: round4(globalRatio) });
  return out;
}

export interface Scored {
  implied: number;
  bear: number;
  bull: number;
  confidence: number;
  comparable: Comparable;
  growth_mult: number;
  maturity_mult: number;
  breadth_mult: number;
  age: number | null;
  signals: string[];
}

export function score(p: SnapshotProtocol, snapshot: Snapshot, comps: Map<string, Comparable>): Scored {
  const comparable = (p.category !== null ? comps.get(p.category) : undefined) ?? comps.get('__global__')!;
  const age = ageDays(snapshot.as_of, p.listed_at);
  const growthPct = clamp(typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : 0, -60, 120);
  const growthMult = 1 + (growthPct / 100) * 0.35;
  const maturityMult = 0.65 + 0.35 * (Math.min(age ?? 365, 1095) / 1095);
  const breadthMult = 1 + 0.015 * Math.min(Math.max(p.chains.length - 1, 0), 6);
  const implied = Math.max(1, Math.round(p.tvl_usd * comparable.ratio * growthMult * maturityMult * breadthMult));

  // Confidence 0..100 from data completeness only: peer depth, age, reported
  // growth, chain count and size. It widens the scenario range, never the rank.
  let confidence = 35;
  confidence += Math.min(comparable.peers, 20);
  if (age !== null) confidence += age >= 730 ? 15 : age >= 365 ? 10 : 5;
  if (p.change_7d !== null) confidence += Math.abs(p.change_7d) > 40 ? 2 : 10;
  if (p.chains.length >= 3) confidence += 5;
  if (p.tvl_usd >= snapshot.floor_usd) confidence += 10;
  confidence = clamp(Math.round(confidence), 5, 95);
  const spread = 1.6 - confidence / 100;
  const bear = Math.max(1, Math.round(implied * (1 - 0.45 * spread)));
  const bull = Math.round(implied * (1 + 0.9 * spread));

  const signals: string[] = [];
  if (snapshot.watchlist.includes(p.slug)) signals.push('Watchlist');
  else signals.push('Early radar');
  if ((p.change_7d ?? 0) >= 10) signals.push('Momentum');
  if ((p.change_7d ?? 0) <= -10) signals.push('Cooling');
  if (age !== null && age >= 730) signals.push('Established');
  if (age !== null && age < 180) signals.push('New listing');
  if (p.chains.length >= 5) signals.push('Multi-chain');
  if (comparable.peers < 3) signals.push('Thin comparables');
  if (p.change_7d === null || age === null) signals.push('Missing data');

  return {
    implied,
    bear,
    bull,
    confidence,
    comparable,
    growth_mult: round4(growthMult),
    maturity_mult: round4(maturityMult),
    breadth_mult: round4(breadthMult),
    age,
    signals,
  };
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  implied_value_usd: number;
  bear_value_usd: number;
  bull_value_usd: number;
  confidence: number;
  comparable_ratio: number;
  comparable_peers: number;
  signals: string[];
  farm_steps: string[];
}

function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 1_000_000_000) return 250;
  if (p.tvl_usd >= 100_000_000) return 150;
  if (p.tvl_usd >= 20_000_000) return 100;
  return 50;
}

function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} of USDC into a ${n} vault on ${chain}, note the vault name and keep the shares.`;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${n} on ${chain}; borrow a small amount once so both sides of the market see the wallet.`;
  if (c.includes('dex')) return `Add $${capital} of liquidity to a main ${n} pool on ${chain} and make one swap through it.`;
  if (c.includes('yield') || c.includes('basis') || c.includes('leveraged')) return `Deposit $${capital} into a ${n} strategy on ${chain} and keep the receipt token.`;
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('options')) return `Deposit $${capital} of margin on ${n}, open one small hedged position and close it after a day.`;
  if (c.includes('rwa')) return `Mint or buy $${capital} of the ${n} yield asset on ${chain} and hold it in the same wallet.`;
  if (c.includes('stable')) return `Mint or hold $${capital} of the ${n} stable asset on ${chain} and use it in one other app.`;
  if (c.includes('prediction')) return `Fund $${capital} and take one small position on ${n}; keep the position until the market resolves.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover through ${n} on ${chain} and keep the policy active.`;
  if (c.includes('payments')) return `Route one real payment of about $${capital} through ${n} and keep the receipt.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} through ${n} on ${chain} and keep the receipt token.`;
  return `Deposit $${capital} of USDC into ${n} on ${chain} and keep the position open.`;
}

/** Seven concrete steps derived from the protocol's own record, each with cost and time. */
export function farmSteps(p: SnapshotProtocol, age: number | null): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const capital = capitalFor(p);
  const hold = age === null ? 45 : age < 180 ? 60 : age < 365 ? 45 : 30;
  const secondChain = p.chains.length > 1 ? ` Repeat the same action once on ${p.chains[1]} so the wallet is seen on two chains.` : '';
  const steps = [
    `Start with a fresh wallet used only for farming; fund it with $${capital} plus gas and keep the seed phrase offline. Cost: about $3 of gas to fund. Time: 10 minutes.`,
    `${actionFor(p, capital, chain)} Cost: $${capital} of capital plus roughly $${capital >= 150 ? 8 : 4} of gas. Time: 15 minutes.`,
    `Check ${p.name}'s own docs and app for a points, quests or rewards page; join only through links the protocol itself publishes. Cost: nothing to check, never pay to join. Time: 10 minutes.`,
    `Do one real action a week (deposit, swap, borrow, vote or rebalance) instead of one burst on day one.${secondChain} Cost: about $2 of gas a week. Time: 10 minutes a week.`,
    `Hold the position at least ${hold} days so the wallet appears in more than one snapshot window; set a calendar note to review it. Cost: the $${capital} stays at work and can lose value. Time: ${hold} days.`,
    `Log the wallet, dates, amounts and transaction hashes; before withdrawing, re-check the rewards page and claim only from the official link. Cost: nothing but the log. Time: 5 minutes.`,
    `Treat any token as unconfirmed: a missing token record is not a launch promise, so size the position as money you can leave locked. Cost: patience, no extra capital. Time: review monthly.`,
  ];
  return steps.map((s) => (s.length > 600 ? `${s.slice(0, 596)}...` : s));
}

export function buildBoard(snapshot: Snapshot): BoardRow[] {
  const comps = comparables(snapshot);
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => ({ p, s: score(p, snapshot, comps) }));
  scored.sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : 1));
  return scored.map(({ p, s }, i) => ({
    rank: i + 1,
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    listed_at: p.listed_at,
    age_days: s.age,
    watchlist: snapshot.watchlist.includes(p.slug),
    implied_value_usd: s.implied,
    bear_value_usd: s.bear,
    bull_value_usd: s.bull,
    confidence: s.confidence,
    comparable_ratio: round4(s.comparable.ratio),
    comparable_peers: s.comparable.peers,
    signals: s.signals,
    farm_steps: farmSteps(p, s.age),
  }));
}

export interface LiveRow {
  name: string;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number;
  ratio: number;
}

export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.category !== 'CEX')
    .sort((a, b) => b.mcap_usd! - a.mcap_usd!)
    .slice(0, LIVE_ROWS)
    .map((p) => ({ name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, ratio: round4(p.mcap_usd! / p.tvl_usd) }));
}

export function categoryTable(snapshot: Snapshot): { category: string; ratio: number; peers: number }[] {
  const comps = comparables(snapshot);
  return [...comps.entries()]
    .filter(([k]) => k !== '__global__')
    .map(([category, c]) => ({ category, ratio: round4(c.ratio), peers: c.peers }))
    .sort((a, b) => b.peers - a.peers || (a.category < b.category ? -1 : 1));
}

export function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw.as_of !== 'string' || typeof raw.source !== 'string' || typeof raw.floor_usd !== 'number') {
    throw new Error('snapshot.json lacks as_of, source or floor_usd');
  }
  if (!Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) throw new Error('snapshot.json lacks protocols or watchlist');
  const protocols = (raw.protocols as Record<string, unknown>[]).map((p) => ({
    slug: String(p.slug),
    name: String(p.name),
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
    tvl_usd: Number(p.tvl_usd),
    change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
    mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
    listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
  }));
  return { as_of: raw.as_of, source: raw.source, floor_usd: raw.floor_usd, protocols, watchlist: raw.watchlist as string[] };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `board misses watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  if (board.length < 100) return `board has ${board.length} rows, needs at least 100`;
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    if (r.rank !== i + 1) return `rank ${i + 1} is ${r.rank}`;
    if (i > 0 && r.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i}`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} implied value is not a positive integer`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
  }
  return null;
}
