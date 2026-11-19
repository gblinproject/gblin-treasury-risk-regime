/**
 * Incremental index of corporate actions applied to Coinbase tokenized stocks on Base.
 *
 * Why it exists: a Coinbase tokenized stock reinvests a cash distribution by raising the token's
 * share-to-token multiplier. The holder's token balance does not change and no `Transfer` is emitted,
 * so any tool that rebuilds income from transfers sees no distribution at all. The only on-chain
 * record of the credit is the token's `MultiplierUpdated` event, and in the same transaction an
 * `Announcement` that names the corporate action and links its public record.
 *
 * WHAT IS STORED: both events exactly as emitted (block, log index, transaction, token, topics, data,
 * block timestamp), plus each token's symbol and decimals as returned by the token itself. Nothing is
 * derived at write time: the multiplier before an update is the previous update of the same token,
 * and every figure served from the index can be recomputed by anyone from the same logs.
 *
 * WHICH CONTRACTS: the tokens share a reserved address prefix (`TOKEN_PREFIX`). Logs are read by topic
 * across the chain and kept only when the emitting address carries that prefix, so a token listed
 * after this code was written is indexed without a change here.
 *
 * HOW: the same cursor discipline as the vault index. A window is stored together with the new cursor
 * in one batch, or not at all; a failed read leaves the cursor where it was.
 *
 * BUDGET: this run shares an invocation with the vault index and starts only once that index is
 * current, with its own small read budget. Corporate actions are rare, so a caught-up run reads the
 * blocks of one minute in a single window.
 */

/** Address prefix reserved for Coinbase tokenized stocks on Base. */
export const TOKEN_PREFIX = "0xb200000000000000000000";
/**
 * First block of the index. At this block every tokenized stock either did not exist yet or had a
 * multiplier of exactly 1e18, so the first update of each token starts from 1e18.
 */
export const START_BLOCK = 51_300_000;
/** Multiplier scale: 1e18 means one underlying share per token. */
export const WAD = 10n ** 18n;

/** keccak256("MultiplierUpdated(uint256)") */
export const MULTIPLIER_TOPIC = "0x4dbe4840d7465bd162f67814cea0b519567a2e0e578bcde61e7f4ced361e5a3d";
/** keccak256("Announcement(address,string,string,string)") */
export const ANNOUNCEMENT_TOPIC = "0xccebf8218a62875909564adef86a6f4df81503cb617221e793357d62f8e813f7";
const KIND_BY_TOPIC = { [MULTIPLIER_TOPIC]: "multiplier", [ANNOUNCEMENT_TOPIC]: "announcement" };

/** Public endpoints and the largest log range each accepts on its free tier. */
export const LOG_SOURCES = Object.freeze([
  { url: "https://gateway.tenderly.co/public/base", window: 1000 },
  { url: "https://base.drpc.org", window: 100 },
]);
/** Endpoints for token metadata and block headers. */
const CALL_SOURCES = ["https://base-rpc.publicnode.com", "https://mainnet.base.org", "https://base.drpc.org"];
const PRIVATE_WINDOW = 10;
const CONFIRMATIONS = 100;
/** Log reads per run: the vault index uses most of the invocation's 50 subrequests while catching up. */
const MAX_READS_PER_RUN = 6;
const TIMEOUT_MS = 12_000;
const SYNCED_LAG_BLOCKS = 12_000;
const SYNCED_MAX_AGE_MS = 40 * 60 * 1000;
const STATE_NAME = "stock_actions";

const SYMBOL_SELECTOR = "0x95d89b41";
const DECIMALS_SELECTOR = "0x313ce567";

function logSources(env) {
  const url = typeof env?.GBLIN_RPC_URL === "string" ? env.GBLIN_RPC_URL.trim() : "";
  return url ? [...LOG_SOURCES, { url, window: PRIVATE_WINDOW }] : [...LOG_SOURCES];
}

async function rpc(url, method, params) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const body = await r.json();
  if (body.error) throw new Error(String(body.error.message ?? "rpc error").slice(0, 120));
  return body.result;
}

function host(url) {
  try {
    return new URL(url).host;
  } catch {
    return "source";
  }
}

/** True when `address` belongs to the tokenized-stock address range. */
export function isStockToken(address) {
  const a = String(address ?? "").toLowerCase();
  return a.length === 42 && a.startsWith(TOKEN_PREFIX);
}

/** Logs of both events in [from, to]. */
export async function readWindow(source, from, to) {
  const logs = await rpc(source.url, "eth_getLogs", [{
    topics: [[MULTIPLIER_TOPIC, ANNOUNCEMENT_TOPIC]],
    fromBlock: "0x" + from.toString(16),
    toBlock: "0x" + to.toString(16),
  }]);
  if (!Array.isArray(logs)) throw new Error("malformed log answer");
  return logs;
}

export function toRow(log) {
  const topic0 = String(log.topics?.[0] ?? "").toLowerCase();
  const kind = KIND_BY_TOPIC[topic0];
  if (!kind || log.removed) return null;
  if (!isStockToken(log.address)) return null;
  return {
    block: Number(BigInt(log.blockNumber)),
    logIndex: Number(BigInt(log.logIndex)),
    tx: String(log.transactionHash).toLowerCase(),
    token: String(log.address).toLowerCase(),
    kind,
    topics: JSON.stringify(log.topics.map((t) => String(t).toLowerCase())),
    data: String(log.data).toLowerCase(),
    ts: log.blockTimestamp ? Number(BigInt(log.blockTimestamp)) : null,
  };
}

function word(data, i) {
  return BigInt("0x" + data.slice(2 + 64 * i, 2 + 64 * (i + 1)));
}

/** ABI-decodes the dynamic `string` whose head sits in word `i` of `data`. */
export function abiString(data, i) {
  const hex = data.slice(2);
  const offset = Number(word(data, i)) * 2;
  const length = Number(BigInt("0x" + hex.slice(offset, offset + 64))) * 2;
  const bytes = hex.slice(offset + 64, offset + 64 + length);
  if (bytes.length !== length) throw new Error("truncated string");
  const out = new Uint8Array(length / 2);
  for (let k = 0; k < out.length; k++) out[k] = parseInt(bytes.slice(2 * k, 2 * k + 2), 16);
  return new TextDecoder().decode(out);
}

/** Decodes `Announcement(address indexed announcer, string id, string kind, string uri)`. */
export function decodeAnnouncement(data) {
  return { id: abiString(data, 0), kind: abiString(data, 1), uri: abiString(data, 2) };
}

async function firstAnswer(urls, method, params) {
  for (const url of urls) {
    try {
      return await rpc(url, method, params);
    } catch {
      // next source
    }
  }
  return null;
}

async function chainHead(sources) {
  for (const url of [...sources.map((s) => s.url), ...CALL_SOURCES]) {
    try {
      const n = Number(BigInt(await rpc(url, "eth_blockNumber", [])));
      if (Number.isSafeInteger(n) && n > START_BLOCK) return n;
    } catch {
      // next source
    }
  }
  throw new Error("no source returned the chain head");
}

async function fillTimestamps(rows) {
  const missing = [...new Set(rows.filter((r) => r.ts === null).map((r) => r.block))];
  for (const b of missing) {
    const blk = await firstAnswer(CALL_SOURCES, "eth_getBlockByNumber", ["0x" + b.toString(16), false]);
    if (!blk?.timestamp) continue;
    const ts = Number(BigInt(blk.timestamp));
    for (const r of rows) if (r.block === b && r.ts === null) r.ts = ts;
  }
}

/** Symbol and decimals of tokens not yet known, read from the tokens themselves. */
async function readTokens(db, rows) {
  const tokens = [...new Set(rows.map((r) => r.token))];
  if (tokens.length === 0) return [];
  const known = await db.prepare(
    `SELECT token FROM stock_tokens WHERE token IN (${tokens.map(() => "?").join(",")})`,
  ).bind(...tokens).all();
  const have = new Set((known.results ?? []).map((x) => x.token));
  const found = [];
  for (const token of tokens.filter((t) => !have.has(t))) {
    const sym = await firstAnswer(CALL_SOURCES, "eth_call", [{ to: token, data: SYMBOL_SELECTOR }, "latest"]);
    const dec = await firstAnswer(CALL_SOURCES, "eth_call", [{ to: token, data: DECIMALS_SELECTOR }, "latest"]);
    try {
      found.push({ token, symbol: abiString(sym, 0), decimals: Number(BigInt(dec)) });
    } catch {
      // left unknown; the next row of this token retries
    }
  }
  return found;
}

async function readState(db) {
  const row = await db.prepare("SELECT indexed_to, head_seen, updated_at FROM vault_index_state WHERE name = ?")
    .bind(STATE_NAME).first();
  return row ?? { indexed_to: START_BLOCK - 1, head_seen: null, updated_at: null };
}

/**
 * One indexing run. Returns a short status for the log; never throws.
 */
export async function stockActionsTick(env) {
  const db = env?.USAGE;
  if (!db) return { skipped: "no database binding" };
  try {
    const state = await readState(db);
    const sources = logSources(env);
    const head = await chainHead(sources);
    const target = head - CONFIRMATIONS;
    let cursor = state.indexed_to;
    const rows = [];
    let reads = 0;
    const errors = new Set();
    const limited = new Set();

    while (cursor < target && reads < MAX_READS_PER_RUN) {
      let stored = false;
      const usable = sources.filter((s) => !limited.has(s.url));
      if (usable.length === 0) break;
      for (const s of usable) {
        const from = cursor + 1;
        const to = Math.min(target, from + s.window - 1);
        reads += 1;
        try {
          const logs = await readWindow(s, from, to);
          for (const l of logs) {
            const r = toRow(l);
            if (r) rows.push(r);
          }
          cursor = to;
          stored = true;
          break;
        } catch (e) {
          const message = e?.message ?? "read failed";
          errors.add(`${host(s.url)}: ${message}`);
          if (message === "HTTP 429") limited.add(s.url);
          if (reads >= MAX_READS_PER_RUN) break;
        }
      }
      if (!stored && reads >= MAX_READS_PER_RUN) break;
    }

    const now = new Date().toISOString();
    const saveState = db.prepare(
      "INSERT INTO vault_index_state (name, indexed_to, head_seen, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(name) DO UPDATE SET indexed_to = MAX(indexed_to, excluded.indexed_to), head_seen = excluded.head_seen, " +
      "updated_at = excluded.updated_at",
    ).bind(STATE_NAME, cursor, head, now);

    if (cursor === state.indexed_to) {
      await saveState.run();
      return { indexed_to: cursor, head, new_rows: 0, error: errors.size ? [...errors].join("; ") : null };
    }

    await fillTimestamps(rows);
    if (rows.some((r) => r.ts === null)) {
      // A row without its block time is not stored; the window is read again next run.
      return { indexed_to: state.indexed_to, head, new_rows: 0, error: "block timestamp unavailable" };
    }
    const tokens = await readTokens(db, rows);
    const insert = db.prepare(
      "INSERT OR IGNORE INTO stock_events (block, log_index, tx, token, kind, topics, data, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertToken = db.prepare(
      "INSERT OR IGNORE INTO stock_tokens (token, symbol, decimals) VALUES (?, ?, ?)",
    );
    const statements = [
      ...rows.map((r) => insert.bind(r.block, r.logIndex, r.tx, r.token, r.kind, r.topics, r.data, r.ts)),
      ...tokens.map((t) => insertToken.bind(t.token, t.symbol, t.decimals)),
      saveState,
    ];
    await db.batch(statements);
    return { indexed_to: cursor, head, new_rows: rows.length, error: errors.size ? [...errors].join("; ") : null };
  } catch (e) {
    return { error: e?.message ?? "run failed" };
  }
}

function fresh(updatedAt) {
  const t = Date.parse(updatedAt ?? "");
  return Number.isFinite(t) && Date.now() - t <= SYNCED_MAX_AGE_MS;
}

function coverage(state) {
  const lag = state.head_seen ? Math.max(0, state.head_seen - state.indexed_to) : null;
  return {
    from_block: START_BLOCK,
    indexed_to_block: state.indexed_to,
    head_seen: state.head_seen,
    lag_blocks: lag,
    synced: lag !== null && lag <= SYNCED_LAG_BLOCKS && fresh(state.updated_at),
    updated_at: state.updated_at,
  };
}

/**
 * Every applied multiplier update, oldest first, each paired with the `Announcement` emitted in the
 * same transaction. `multiplier_before` is the previous update of the same token, or 1e18 for the
 * first one.
 */
export async function listActions(db) {
  const r = await db.prepare(
    "SELECT e.block, e.log_index, e.tx, e.token, e.kind, e.data, e.ts, t.symbol, t.decimals " +
    "FROM stock_events e LEFT JOIN stock_tokens t ON t.token = e.token ORDER BY e.block ASC, e.log_index ASC",
  ).all();
  const rows = r.results ?? [];
  const announcementByTx = new Map();
  for (const x of rows) {
    if (x.kind !== "announcement") continue;
    try {
      const a = decodeAnnouncement(x.data);
      // An action's own announcement carries its plain id; a preliminary notice carries a suffix.
      if (!a.id.includes(":")) announcementByTx.set(`${x.tx}:${x.token}`, a);
    } catch {
      // undecodable announcement: the action is still listed, without it
    }
  }
  const last = new Map();
  const actions = [];
  for (const x of rows) {
    if (x.kind !== "multiplier") continue;
    const after = word(x.data, 0);
    const before = last.get(x.token) ?? WAD;
    last.set(x.token, after);
    const a = announcementByTx.get(`${x.tx}:${x.token}`) ?? null;
    actions.push({
      token: x.token,
      symbol: x.symbol ?? null,
      decimals: x.decimals ?? null,
      block: x.block,
      log_index: x.log_index,
      tx: x.tx,
      timestamp: x.ts,
      multiplier_before: before.toString(),
      multiplier_after: after.toString(),
      announcement: a ? { id: a.id, kind: a.kind, record: a.uri } : null,
    });
  }
  return actions;
}

const METHOD =
  "eth_getLogs on public Base endpoints for MultiplierUpdated and Announcement, kept only for contracts in " +
  "the tokenized-stock address range and stored exactly as emitted, from a block at which every multiplier " +
  "was 1e18. multiplier_before is the token's previous update; both values can be checked with multiplier() " +
  "at block - 1 and at block.";

/**
 * GET /stocks/corporate-actions — every corporate action applied on-chain to a Coinbase tokenized stock
 * on Base, newest first. Optional `token` filter (address or symbol).
 */
export async function stockCorporateActions(env, { token = null, limit = 50 } = {}) {
  const db = env?.USAGE;
  if (!db) return { error: "index unavailable" };
  const state = await readState(db);
  let actions = await listActions(db);
  if (token) {
    const t = String(token).toLowerCase();
    actions = actions.filter((a) => a.token === t || String(a.symbol ?? "").toLowerCase() === t);
  }
  actions.reverse();
  return {
    scope: "Coinbase tokenized stocks on Base (address prefix " + TOKEN_PREFIX + ")",
    event: "MultiplierUpdated(uint256 multiplier)",
    units: "multipliers are 1e18-scaled underlying shares per token",
    coverage: coverage(state),
    count: actions.length,
    actions: actions.slice(0, limit),
    method: METHOD,
  };
}
