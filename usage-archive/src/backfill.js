'use strict';

// The non-transcript sources, ingested every cycle with the same state
// machinery: stats-cache.json (CC's own aggregates — the only usage history
// predating the ~30-day transcript retention), history.jsonl (prompt history),
// and metrics/events/*.jsonl (tool/agent/session event log).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const { coll } = require('./db');

// stats-cache mixes date-suffixed ids (claude-opus-4-5-20251101) with bare
// ones (claude-opus-4-8); metrics events add a context suffix ([1m]).
function normalizeModelId(id) {
  return id.replace(/\[1m\]$/, '').replace(/-\d{8}$/, '');
}

function statFile(abs) {
  try {
    const stat = fs.statSync(abs);

    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

async function flushOps(name, ops) {
  if (ops.length) {
    await coll(name).bulkWrite(ops, { ordered: false });
    ops.length = 0;
  }
}

// stats-cache.json is a snapshot file: whole-document re-ingest on any change.
// Its docs are keyed by date/model, so non-first roots namespace those ids as
// "<account>:<id>" (the first root keeps bare ids, as before multi-root).
async function ingestStatsCache(ctx, root) {
  const rel = `${root.prefix}stats-cache.json`;
  const abs = path.join(root.dir, 'stats-cache.json');
  const idPrefix = root.prefix ? `${root.account}:` : '';
  const stat = statFile(abs);

  if (!stat) {
    return;
  }

  ctx.seenRels.add(rel);

  const state = ctx.stateMap.get(rel);

  if (state && state.size === stat.size && state.mtimeMs === stat.mtimeMs) {
    return;
  }

  let raw;

  try {
    raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    console.error('unreadable stats-cache.json:', err.message);

    return;
  }

  await coll('statsCache').replaceOne(
    { _id: `${idPrefix}latest` },
    { account: root.account, raw, size: stat.size, mtimeMs: stat.mtimeMs, ingestedAt: new Date() },
    { upsert: true },
  );

  const byDate = new Map();
  const dayDoc = (date) => {
    if (!byDate.has(date)) {
      byDate.set(date, { account: root.account, date, models: [], activity: null });
    }

    return byDate.get(date);
  };

  for (const entry of raw.dailyModelTokens || []) {
    if (!entry || !entry.date) {
      continue;
    }

    for (const [model, tokens] of Object.entries(entry.tokensByModel || {})) {
      dayDoc(entry.date).models.push({ model, normalized: normalizeModelId(model), tokens });
    }
  }

  for (const entry of raw.dailyActivity || []) {
    if (entry && entry.date) {
      dayDoc(entry.date).activity = entry;
    }
  }

  const dailyOps = [...byDate.entries()].map(([date, doc]) => ({
    replaceOne: { filter: { _id: `${idPrefix}${date}` }, replacement: doc, upsert: true },
  }));

  await flushOps('statsDaily', dailyOps);

  const modelOps = Object.entries(raw.modelUsage || {}).map(([model, usage]) => ({
    replaceOne: {
      filter: { _id: `${idPrefix}${model}` },
      replacement: { account: root.account, model, normalized: normalizeModelId(model), usage },
      upsert: true,
    },
  }));

  await flushOps('statsModels', modelOps);

  await ctx.setState(rel, { kind: 'stats-cache', size: stat.size, mtimeMs: stat.mtimeMs, offset: stat.size, line: 0, deletedAt: null });
}

// Shared offset-tracked ingestion for the two append-only JSONL sources.
// `innerRel` is root-relative; the state key carries the root prefix.
async function ingestAppendOnly(ctx, root, innerRel, kind, buildOp) {
  const rel = root.prefix + innerRel;
  const abs = path.join(root.dir, innerRel);
  const stat = statFile(abs);

  if (!stat) {
    return;
  }

  ctx.seenRels.add(rel);

  const state = ctx.stateMap.get(rel);
  let offset = state ? state.offset : 0;
  let lineNo = state ? state.line : 0;

  if (state && stat.size < state.offset) {
    offset = 0;
    lineNo = 0;
  }

  if (stat.size <= offset) {
    return;
  }

  const buf = await ctx.readSlice(abs, offset, stat.size);
  const ops = [];
  const collName = kind === 'history' ? 'prompts' : 'ccEvents';

  const consumed = ctx.consumeLines(buf, offset, stat.mtimeMs, (line) => {
    lineNo += 1;

    let entry;

    try {
      entry = JSON.parse(line.text);
    } catch {
      ctx.stats.parseErrors += 1;

      return;
    }

    const op = buildOp(entry, line, rel);

    if (op) {
      ops.push(op);
    }
  });

  for (let i = 0; i < ops.length; i += 500) {
    await coll(collName).bulkWrite(ops.slice(i, i + 500), { ordered: false });
  }

  await ctx.setState(rel, { kind, size: stat.size, mtimeMs: stat.mtimeMs, offset: consumed, line: lineNo, deletedAt: null });
}

async function ingestHistory(ctx, root) {
  // Content-hashed _id: history.jsonl could get rewritten by CC (dedup/trim),
  // and hashing makes a from-zero re-ingest converge instead of duplicating.
  await ingestAppendOnly(ctx, root, 'history.jsonl', 'history', (entry, line) => ({
    updateOne: {
      filter: { _id: crypto.createHash('sha1').update(line.text).digest('hex') },
      update: {
        $setOnInsert: {
          account: root.account,
          display: entry.display || null,
          project: entry.project || null,
          sessionId: entry.sessionId || null,
          ts: Number.isFinite(entry.timestamp) ? new Date(entry.timestamp) : null,
          raw: entry,
        },
      },
      upsert: true,
    },
  }));
}

async function ingestMetricsEvents(ctx, root) {
  const dir = path.join(root.dir, 'metrics', 'events');
  let names;

  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  } catch {
    return;
  }

  for (const name of names) {
    await ingestAppendOnly(ctx, root, path.join('metrics', 'events', name), 'metrics', (entry, line, rel) => ({
      updateOne: {
        filter: { _id: `${rel}#${line.offset}` },
        update: {
          $setOnInsert: {
            account: root.account,
            ts: entry.ts ? new Date(entry.ts) : null,
            event: entry.event || null,
            session: entry.session || null,
            tool: entry.tool || null,
            user: entry.user || null,
            model: entry.model || null,
            modelNormalized: entry.model ? normalizeModelId(entry.model) : null,
            raw: entry,
          },
        },
        upsert: true,
      },
    }));
  }
}

async function run(ctx) {
  for (const root of config.claudeRoots) {
    await ingestStatsCache(ctx, root);
    await ingestHistory(ctx, root);
    await ingestMetricsEvents(ctx, root);
  }
}

module.exports = { run };
