// Reads MultiplierUpdated and Announcement logs of every Coinbase tokenized stock from START_BLOCK up to
// a fixed block, with the same row format as src/stockactions.mjs, and writes the SQL that seeds the index.
//
//   node tools/backfill-stock-actions.mjs <out.sql> [logs.json]
//   npx wrangler d1 execute gblin-usage --remote --file tools/stock-actions.sql
//   npx wrangler d1 execute gblin-usage --remote --file <out.sql>
//
// Public endpoints refuse a topic-only log query over a long range, so the seed reads by address: the
// token list comes from the public Coinbase tokenized-stock catalog, in groups of ten addresses per
// query. The scheduled run then continues from the stored cursor by topic across the whole address
// prefix, so a token listed later is still indexed. The public endpoint keeps a limited history window;
// for older blocks pass a JSON file of eth_getLogs results already collected from an archive endpoint
// ({ "to": <last block covered>, "logs": [...] }): its logs are kept and the scan starts after "to". Rows use INSERT OR IGNORE and the cursor only moves
// forward, so seeding over an index the scheduled run has already started is harmless.
import { readFileSync, writeFileSync } from "node:fs";
import {
  ANNOUNCEMENT_TOPIC,
  MULTIPLIER_TOPIC,
  START_BLOCK,
  abiString,
  isStockToken,
  toRow,
} from "../src/stockactions.mjs";

const CATALOG = "https://api.coinbase.com/v1/tokenized-stocks";
const SOURCE = "https://base-rpc.publicnode.com";
const WINDOW = 50_000;
const GROUP = 10;
const CONFIRMATIONS = 100;

const out = process.argv[2];
const prior = process.argv[3] ? JSON.parse(readFileSync(process.argv[3], "utf8")) : null;
if (!out) {
  console.error("usage: node tools/backfill-stock-actions.mjs <out.sql> [logs.json]");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, params) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const r = await fetch(SOURCE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.ok) {
        const body = await r.json();
        if (!body.error) return body.result;
      }
    } catch {
      // retried below
    }
    await sleep(2000 * (attempt + 1));
  }
  throw new Error(`${method} failed after retries`);
}

const catalog = await (await fetch(CATALOG)).json();
const tokens = (catalog.tokens ?? []).map((t) => String(t.contract_address).toLowerCase()).filter(isStockToken);
if (tokens.length === 0) throw new Error("empty token catalog");
const groups = [];
for (let i = 0; i < tokens.length; i += GROUP) groups.push(tokens.slice(i, i + GROUP));

const head = Number(BigInt(await rpc("eth_blockNumber", [])));
const target = head - CONFIRMATIONS;
const rows = [];
let scanFrom = START_BLOCK;
if (prior) {
  for (const l of prior.logs) {
    if (Number(BigInt(l.blockNumber)) < START_BLOCK) continue;
    const r = toRow(l);
    if (r) rows.push(r);
  }
  scanFrom = Number(prior.to) + 1;
}
for (let from = scanFrom; from <= target; from += WINDOW) {
  const to = Math.min(target, from + WINDOW - 1);
  for (const address of groups) {
    const logs = await rpc("eth_getLogs", [{
      address,
      topics: [[MULTIPLIER_TOPIC, ANNOUNCEMENT_TOPIC]],
      fromBlock: "0x" + from.toString(16),
      toBlock: "0x" + to.toString(16),
    }]);
    for (const l of logs) {
      const r = toRow(l);
      if (r) rows.push(r);
    }
    await sleep(150);
  }
  console.error(`block ${to}, ${rows.length} rows`);
}

for (const b of [...new Set(rows.filter((r) => r.ts === null).map((r) => r.block))]) {
  const blk = await rpc("eth_getBlockByNumber", ["0x" + b.toString(16), false]);
  for (const r of rows) if (r.block === b && r.ts === null) r.ts = Number(BigInt(blk.timestamp));
}
if (rows.some((r) => r.ts === null)) throw new Error("rows without a block timestamp");

const meta = [];
for (const token of [...new Set(rows.map((r) => r.token))]) {
  const symbol = abiString(await rpc("eth_call", [{ to: token, data: "0x95d89b41" }, "latest"]), 0);
  const decimals = Number(BigInt(await rpc("eth_call", [{ to: token, data: "0x313ce567" }, "latest"])));
  meta.push({ token, symbol, decimals });
}

const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const lines = rows.map(
  (r) =>
    `INSERT OR IGNORE INTO stock_events (block, log_index, tx, token, kind, topics, data, ts) VALUES ` +
    `(${r.block}, ${r.logIndex}, ${q(r.tx)}, ${q(r.token)}, ${q(r.kind)}, ${q(r.topics)}, ${q(r.data)}, ${r.ts});`,
);
for (const m of meta) {
  lines.push(`INSERT OR IGNORE INTO stock_tokens (token, symbol, decimals) VALUES (${q(m.token)}, ${q(m.symbol)}, ${m.decimals});`);
}
lines.push(
  `INSERT INTO vault_index_state (name, indexed_to, head_seen, updated_at) VALUES ('stock_actions', ${target}, ${head}, ${q(new Date().toISOString())}) ` +
    `ON CONFLICT(name) DO UPDATE SET indexed_to = MAX(indexed_to, excluded.indexed_to), head_seen = excluded.head_seen, updated_at = excluded.updated_at;`,
);
writeFileSync(out, lines.join("\n") + "\n");
const kinds = rows.reduce((m, r) => ((m[r.kind] = (m[r.kind] ?? 0) + 1), m), {});
console.log(JSON.stringify({ from: START_BLOCK, prior_to: prior?.to ?? null, to: target, tokens: tokens.length, rows: rows.length, kinds, symbols: meta.length }));
