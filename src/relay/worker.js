// Council guest relay — Cloudflare Worker (thin layer only).
//
//   Guest page  GET  /            product entry page, name + invite code
//               GET  /preview     public topic/phase preview only (no names,
//                                 statements, tally detail, conclusion or PDF)
//               POST /entry       invite-code checked, deduped by dedupeKey
//               GET  /board?code= board snapshot + recent entry status
//   VM / agent  Bearer POLL_TOKEN:
//               GET  /pull?cursor unacked entries, oldest first
//               POST /ack         mark applied (seq ids and/or dedupe keys)
//               POST /state       write board snapshot JSON
//               POST /config      set {joinCode, meetingId}
//               GET  /health      ok + unacked count
//
// No meeting logic here: seat numbers, speaking order and vote tallying
// are decided by the workspace, which pushes the result back via /state.
// Fail closed: no POLL_TOKEN secret -> agent routes 401; no join code
// configured -> guest writes/reads 403 and nothing is stored.

const ACK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PULL_LIMIT = 200;
const DEFAULT_PULL_LIMIT = 50;
const KINDS = new Set(["seat", "statement", "vote", "skip"]);

function jsonResponse(body, status = 200) {
  const raw = JSON.stringify(body);
  return new Response(raw, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(new TextEncoder().encode(raw).length),
      "cache-control": "no-store",
    },
  });
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length === 0 || b.length === 0) return false;
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ba.length ^ bb.length;
  const len = Math.max(ba.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ba[i % ba.length] ?? 0) ^ (bb[i % bb.length] ?? 0);
  }
  return diff === 0;
}

function isAuthorized(request, env) {
  if (!env.POLL_TOKEN) return false; // fail closed when secret unset
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/.exec(header);
  return match !== null && timingSafeEqual(match[1], env.POLL_TOKEN);
}

async function kvGet(env, key) {
  const row = await env.DB.prepare("SELECT value FROM kv WHERE key = ?")
    .bind(key).first();
  return row ? row.value : null;
}

async function kvSet(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO kv (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).bind(key, value).run();
}

/**
 * Config 原子讀寫：meetingId + joinCode + changedAt 打包成單一 kv 值一次寫入，
 * 條目驗碼與蓋 meetingId 用同一個 config 物件，永遠不會新碼配舊場次（防串場）。
 * 舊版分開的 join_code/meeting_id 只作讀取 fallback，寫入不再碰。
 */
async function readConfig(env) {
  const raw = await kvGet(env, "config_v2");
  if (raw) {
    try {
      const c = JSON.parse(raw);
      if (c && typeof c === "object") {
        return {
          meetingId: c.meetingId ? String(c.meetingId) : null,
          joinCode: typeof c.joinCode === "string" ? c.joinCode : "",
          changedAt: Number(c.changedAt) || null,
        };
      }
    } catch { /* fall through to legacy */ }
  }
  const [meetingId, joinCode, changedAt] = await Promise.all([
    kvGet(env, "meeting_id"), kvGet(env, "join_code"), kvGet(env, "config_changed_at"),
  ]);
  return {
    meetingId: meetingId || null,
    joinCode: joinCode || "",
    changedAt: changedAt ? Number(changedAt) : null,
  };
}

function inviteOk(config, code) {
  if (!config.joinCode) return false; // not configured: fail closed
  return timingSafeEqual(typeof code === "string" ? code : "", config.joinCode);
}

/** 邀請碼限速防暴力：同一 IP（雜湊後存）10 分鐘錯碼 30 次就鎖 429。 */
const CODE_FAIL_LIMIT = 30;
const CODE_FAIL_WINDOW_MS = 10 * 60 * 1000;
async function codeAttemptIpHash(request) {
  const ip = request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function ensureCodeAttemptsTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS code_attempts (
       ip_hash TEXT NOT NULL, attempted_at INTEGER NOT NULL)`,
  ).run();
}
async function codeRateLimited(env, request) {
  await ensureCodeAttemptsTable(env);
  const ipHash = await codeAttemptIpHash(request);
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM code_attempts WHERE ip_hash = ? AND attempted_at >= ?",
  ).bind(ipHash, Date.now() - CODE_FAIL_WINDOW_MS).first();
  return { limited: (row?.n ?? 0) >= CODE_FAIL_LIMIT, ipHash };
}
async function recordCodeFail(env, ipHash) {
  await env.DB.prepare(
    "INSERT INTO code_attempts (ip_hash, attempted_at) VALUES (?, ?)",
  ).bind(ipHash, Date.now()).run();
  await env.DB.prepare(
    "DELETE FROM code_attempts WHERE attempted_at < ?",
  ).bind(Date.now() - CODE_FAIL_WINDOW_MS).run();
}

async function readBoardState(env) {
  const [config, rawState, updatedAt, rawLastConclusion, syncSeenAt] =
    await Promise.all([
      readConfig(env),
      kvGet(env, "board"),
      kvGet(env, "board_updated_at"),
      kvGet(env, "last_conclusion"),
      kvGet(env, "sync_seen_at"),
    ]);
  const meetingId = config.meetingId;
  const configChangedAt = config.changedAt;
  let state = null;
  if (rawState) {
    try { state = JSON.parse(rawState); } catch { state = null; }
  }
  // A snapshot from the previous meeting must never pose as the new topic.
  if (state && state.meetingId !== undefined && state.meetingId !== null &&
      String(state.meetingId) !== String(meetingId || "")) {
    state = null;
  }
  let lastConclusion = null;
  if (rawLastConclusion) {
    try { lastConclusion = JSON.parse(rawLastConclusion); } catch { lastConclusion = null; }
  }
  return {
    meetingId: meetingId || null,
    state,
    updatedAt: updatedAt ? Number(updatedAt) : null,
    configChangedAt: configChangedAt || null,
    syncSeenAt: syncSeenAt ? Number(syncSeenAt) : null,
    lastConclusion,
  };
}

function publicPreview(board) {
  const state = board.state || {};
  return {
    ok: true,
    meetingId: board.meetingId,
    topic: typeof state.topic === "string" ? state.topic : null,
    // 主題譯文跟著快照同步帶入，公開預覽只多給主題的另一語言版本。
    topicEn: typeof state.i18n?.en?.topic === "string" ? state.i18n.en.topic : null,
    topicZh: typeof state.i18n?.zh?.topic === "string" ? state.i18n.zh.topic : null,
    phase: typeof state.phase === "string" ? state.phase : null,
    round: Number.isInteger(state.round) ? state.round : null,
    durationMin: Number.isInteger(state.durationMin) ? state.durationMin : null,
    expectedHumans: Number.isInteger(state.expectedHumans)
      ? state.expectedHumans : null,
    arrivedHumans: Number.isInteger(state.arrivedHumans)
      ? state.arrivedHumans : null,
    updatedAt: board.updatedAt,
    syncSeenAt: board.syncSeenAt,
    hasLastConclusion: Boolean(board.lastConclusion),
  };
}

async function handlePreview(_request, env) {
  return jsonResponse(publicPreview(await readBoardState(env)));
}

async function handleEntry(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }
  const rate = await codeRateLimited(env, request);
  if (rate.limited) {
    return jsonResponse({ ok: false, error: "邀請碼錯誤次數過多，請稍後再試或跟議長拿新碼" }, 429);
  }
  const config = await readConfig(env);
  if (!inviteOk(config, body?.inviteCode)) {
    await recordCodeFail(env, rate.ipHash);
    return jsonResponse({ ok: false, error: "邀請碼不正確" }, 403);
  }
  const dedupeKey = body?.dedupeKey;
  const kind = body?.kind;
  const actorName = typeof body?.actorName === "string" ? body.actorName.trim() : "";
  const content = typeof body?.content === "string" ? body.content.trim() : "";
  const choice = typeof body?.choice === "string" ? body.choice.trim() : "";
  // 清單勾選表決：混合模式立場段＋條件式認同的條件（必填才計票）。
  const stance = typeof body?.stance === "string" ? body.stance.trim() : "";
  const condition = typeof body?.condition === "string" ? body.condition.trim() : "";
  // Guest device identity hash (SHA-256 of a key kept on the device).
  // Seat persistence: same hash = same guest, reclaim the same seat
  // after refresh / reconnect instead of being kicked or re-numbered.
  const guestHash = typeof body?.guestHash === "string"
    ? body.guestHash.trim().toLowerCase() : "";
  // 身分只認雜湊：guestHash 必填且須為 SHA-256（64 位十六進位），不用名字判定。
  if (!/^[0-9a-f]{64}$/.test(guestHash)) {
    return jsonResponse({ ok: false, error: "guestHash 必填且須為 SHA-256 雜湊" }, 400);
  }
  if (typeof dedupeKey !== "string" || dedupeKey.length < 8 || dedupeKey.length > 128) {
    return jsonResponse({ ok: false, error: "dedupeKey required" }, 400);
  }
  if (!KINDS.has(kind)) {
    return jsonResponse({ ok: false, error: "kind must be seat|statement|skip|vote" }, 400);
  }
  if (!actorName || actorName.length > 60) {
    return jsonResponse({ ok: false, error: "請填寫名字" }, 400);
  }
  if (kind === "statement" && (!content || content.length > 4000)) {
    return jsonResponse({ ok: false, error: "發言內容不可空白（上限 4000 字）" }, 400);
  }
  if (kind === "skip" && choice && !/^[1-3]$/.test(choice)) {
    return jsonResponse({ ok: false, error: "跳過輪次不正確（1-3）" }, 400);
  }
  if (kind === "vote" && (!choice || choice.length > 200)) {
    return jsonResponse({ ok: false, error: "請選擇投票選項" }, 400);
  }
  if (kind === "vote" && stance.length > 200) {
    return jsonResponse({ ok: false, error: "立場選項不正確" }, 400);
  }
  if (kind === "vote" && condition.length > 300) {
    return jsonResponse({ ok: false, error: "條件上限 300 字" }, 400);
  }
  // 條件式認同必填條件：主段或立場段勾到，沒寫條件不收、不計票。
  if (kind === "vote" && choice !== "棄權" &&
      (choice === "條件式認同" || stance === "條件式認同") && !condition) {
    return jsonResponse({ ok: false, error: "勾了條件式認同必須寫明條件" }, 400);
  }
  // 驗碼與蓋場次用同一個 config 物件：條目 meetingId 與邀請碼永遠同一場。
  const meetingId = config.meetingId;
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO entries
       (dedupe_key, kind, actor_name, content, choice, guest_hash, meeting_id, created_at, stance, condition)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(dedupeKey, kind, actorName, content || null, choice || null,
         guestHash, meetingId || null, Date.now(),
         kind === "vote" ? stance || null : null,
         kind === "vote" ? condition || null : null).run();
  const stored = (r?.meta?.changes ?? 0) > 0;
  return jsonResponse({ ok: true, duplicate: !stored });
}

async function handleBoard(request, env) {
  const url = new URL(request.url);
  const rate = await codeRateLimited(env, request);
  if (rate.limited) {
    return jsonResponse({ ok: false, error: "邀請碼錯誤次數過多，請稍後再試或跟議長拿新碼" }, 429);
  }
  const config = await readConfig(env);
  if (!inviteOk(config, url.searchParams.get("code") || "")) {
    await recordCodeFail(env, rate.ipHash);
    return jsonResponse({ ok: false, error: "邀請碼不正確" }, 403);
  }
  const board = await readBoardState(env);
  const since = board.configChangedAt || 0;
  const stats = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(MAX(seq), 0) AS max_seq,
            COALESCE(SUM(CASE WHEN acked_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS acked
     FROM entries WHERE created_at >= ?`,
  ).bind(since).first();
  // Cheap version check lets the guest page poll every 2s while active
  // without re-downloading the whole snapshot when nothing changed.
  const version = [
    board.meetingId || "", board.updatedAt || 0,
    stats?.total ?? 0, stats?.max_seq ?? 0, stats?.acked ?? 0,
  ].join(":");
  if (url.searchParams.get("v") === version) {
    return jsonResponse({
      ok: true, unchanged: true, meetingId: board.meetingId,
      updatedAt: board.updatedAt, syncSeenAt: board.syncSeenAt, version,
    });
  }
  const { results } = await env.DB.prepare(
    `SELECT seq, kind, actor_name, content, choice, stance, condition, created_at, acked_at
     FROM entries WHERE created_at >= ? ORDER BY seq DESC LIMIT 100`,
  ).bind(since).all();
  const entries = (results || []).reverse().map((row) => ({
    seq: row.seq,
    kind: row.kind,
    actorName: row.actor_name,
    content: row.content,
    choice: row.choice,
    stance: row.stance || "",
    condition: row.condition || "",
    createdAt: row.created_at,
    status: row.acked_at ? "applied" : "pending",
  }));
  const lastConclusion = board.lastConclusion &&
    String(board.lastConclusion.meetingId || "") !== String(board.meetingId || "")
    ? board.lastConclusion : null;
  return jsonResponse({
    ok: true,
    meetingId: board.meetingId,
    state: board.state,
    updatedAt: board.updatedAt,
    syncSeenAt: board.syncSeenAt,
    version,
    entries,
    lastConclusion,
  });
}

async function handlePull(request, env) {
  if (!isAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }
  await kvSet(env, "sync_seen_at", String(Date.now()));
  const url = new URL(request.url);
  const cursorParam = url.searchParams.get("cursor");
  const cursor = cursorParam === null || cursorParam === "" ? 0 : Number(cursorParam);
  if (!Number.isInteger(cursor) || cursor < 0) {
    return jsonResponse({ ok: false, error: "cursor must be a non-negative integer" }, 400);
  }
  let limit = Number(url.searchParams.get("limit") ?? DEFAULT_PULL_LIMIT);
  if (!Number.isFinite(limit)) limit = DEFAULT_PULL_LIMIT;
  limit = Math.min(Math.max(Math.trunc(limit), 1), MAX_PULL_LIMIT);
  const { results } = await env.DB.prepare(
    `SELECT seq, dedupe_key, kind, actor_name, content, choice, stance, condition, guest_hash, meeting_id, created_at
     FROM entries WHERE seq > ? AND acked_at IS NULL ORDER BY seq ASC LIMIT ?`,
  ).bind(cursor, limit).all();
  const entries = (results || []).map((row) => ({
    seq: row.seq,
    dedupeKey: row.dedupe_key,
    kind: row.kind,
    actorName: row.actor_name,
    content: row.content,
    choice: row.choice,
    stance: row.stance || "",
    condition: row.condition || "",
    guestHash: row.guest_hash || "",
    meetingId: row.meeting_id || null,
    createdAt: row.created_at,
  }));
  return jsonResponse({
    ok: true,
    entries,
    next_cursor: entries.length ? String(entries[entries.length - 1].seq) : String(cursor),
  });
}

async function handleAck(request, env) {
  if (!isAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }
  const ids = Array.isArray(body?.ids) ? body.ids : [];
  const cursor = body?.cursor === undefined || body?.cursor === null
    ? null : Number(body.cursor);
  if (ids.length === 0 && (cursor === null || !Number.isInteger(cursor) || cursor < 0)) {
    return jsonResponse(
      { ok: false, error: "ack requires ids[] and/or a non-negative integer cursor" }, 400);
  }
  const now = Date.now();
  let acked = 0;
  const seqIds = ids.filter((x) => Number.isInteger(Number(x)) && String(x).trim() !== ""
    && /^\d+$/.test(String(x).trim())).map((x) => Number(x));
  const keyIds = ids.filter((x) => !/^\d+$/.test(String(x).trim())).map(String);
  if (seqIds.length > 0) {
    const ph = seqIds.map(() => "?").join(", ");
    const r = await env.DB.prepare(
      `UPDATE entries SET acked_at = ? WHERE acked_at IS NULL AND seq IN (${ph})`,
    ).bind(now, ...seqIds).run();
    acked += r?.meta?.changes ?? 0;
  }
  if (keyIds.length > 0) {
    const ph = keyIds.map(() => "?").join(", ");
    const r = await env.DB.prepare(
      `UPDATE entries SET acked_at = ? WHERE acked_at IS NULL AND dedupe_key IN (${ph})`,
    ).bind(now, ...keyIds).run();
    acked += r?.meta?.changes ?? 0;
  }
  if (cursor !== null && Number.isInteger(cursor) && cursor >= 0) {
    const r = await env.DB.prepare(
      "UPDATE entries SET acked_at = ? WHERE acked_at IS NULL AND seq <= ?",
    ).bind(now, cursor).run();
    acked += r?.meta?.changes ?? 0;
  }
  // Idempotent: re-acking already-acked rows changes nothing, still 200.
  return jsonResponse({ ok: true, acked });
}

async function handleState(request, env) {
  if (!isAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }
  const state = body && typeof body === "object" && "state" in body ? body.state : body;
  if (!state || typeof state !== "object") {
    return jsonResponse({ ok: false, error: "state object required" }, 400);
  }
  const raw = JSON.stringify(state);
  if (raw.length > 200000) {
    return jsonResponse({ ok: false, error: "state too large (<=200k chars)" }, 400);
  }
  const configuredMeetingId = (await readConfig(env)).meetingId;
  if (state.meetingId !== undefined && state.meetingId !== null &&
      configuredMeetingId &&
      String(state.meetingId) !== String(configuredMeetingId)) {
    // A slow sync run from the previous meeting must not overwrite the
    // new meeting's topic/board after the room has switched.
    return jsonResponse({ ok: false, error: "stale meeting snapshot" }, 409);
  }
  const now = Date.now();
  await kvSet(env, "board", raw);
  await kvSet(env, "board_updated_at", String(now));
  await kvSet(env, "sync_seen_at", String(now));
  if (state.phase === "closed") {
    await kvSet(env, "last_conclusion", JSON.stringify({
      meetingId: state.meetingId ?? configuredMeetingId ?? null,
      topic: typeof state.topic === "string" ? state.topic : null,
      resultSummary: typeof state.resultSummary === "string"
        ? state.resultSummary : null,
      announcement: typeof state.announcement === "string"
        ? state.announcement : null,
      voteOptions: Array.isArray(state.voteOptions) ? state.voteOptions : [],
      tally: state.tally && typeof state.tally === "object" ? state.tally : null,
      actionItems: Array.isArray(state.actionItems) ? state.actionItems : [],
      pdfUrl: typeof state.pdfUrl === "string" ? state.pdfUrl : null,
      pdfFilename: typeof state.pdfFilename === "string" ? state.pdfFilename : null,
      i18n: state.i18n && typeof state.i18n === "object" ? state.i18n : null,
      closedAt: now,
    }));
  }
  return jsonResponse({ ok: true, updatedAt: now });
}

async function handleConfig(request, env) {
  if (!isAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid json" }, 400);
  }
  const joinCode = typeof body?.joinCode === "string" ? body.joinCode.trim() : "";
  const meetingId = body?.meetingId === undefined || body?.meetingId === null
    ? "" : String(body.meetingId).trim();
  if (joinCode.length < 4 || joinCode.length > 128) {
    return jsonResponse({ ok: false, error: "joinCode required (4-128 chars)" }, 400);
  }
  if (!meetingId || meetingId.length > 128) {
    return jsonResponse({ ok: false, error: "meetingId required" }, 400);
  }
  const previous = await readConfig(env);
  const switched = previous.meetingId !== meetingId;
  // 原子切換：meetingId+joinCode+changedAt 單一 kv 值一次寫完，
  // 切換瞬間進來的條目只會拿到完整的新組或完整的舊組，不會混搭串場。
  await kvSet(env, "config_v2", JSON.stringify({
    meetingId,
    joinCode,
    changedAt: switched ? Date.now() : (previous.changedAt || Date.now()),
  }));
  if (previous.meetingId && switched) {
    // Same fixed URL, new meeting: clear the old board immediately so the
    // entry page shows "new topic preparing" instead of the old topic.
    // last_conclusion is kept for code holders of the new meeting.
    await kvSet(env, "board", "");
    await kvSet(env, "board_updated_at", String(Date.now()));
  }
  // Never echo the join code back.
  return jsonResponse({ ok: true, meetingId });
}

async function handleHealth(request, env) {
  if (!isAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS unacked FROM entries WHERE acked_at IS NULL",
  ).first();
  const config = await readConfig(env);
  return jsonResponse({
    ok: true,
    unacked: row?.unacked ?? 0,
    meetingId: config.meetingId,
    configured: Boolean(config.joinCode),
    time: Date.now(),
  });
}

export async function cleanupAcked(env, now = Date.now()) {
  const r = await env.DB.prepare(
    "DELETE FROM entries WHERE acked_at IS NOT NULL AND acked_at < ?",
  ).bind(now - ACK_RETENTION_MS).run();
  return r?.meta?.changes ?? 0;
}

const GUEST_PAGE = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="robots" content="noindex">
<title>MCP 議會來賓席</title>
<style>
  :root { color-scheme: light dark; --keyboard-inset: 0px;
          --role-chair: #64748b; --role-speaker: #b45309;
          --role-guest: #2563eb; --role-grok: #db2777;
          --role-gemini: #7c3aed; --role-gpt: #059669;
          --role-claude: #ea580c; --role-deepseek: #0891b2; }
  /* 明暗切換：預設跟系統，右上角 icon 可手動切換（data-theme 蓋過系統）。 */
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) { --role-chair: #94a3b8; --role-speaker: #f59e0b;
            --role-guest: #60a5fa; --role-grok: #f472b6;
            --role-gemini: #a78bfa; --role-gpt: #34d399;
            --role-claude: #fb923c; --role-deepseek: #22d3ee; }
  }
  :root[data-theme="dark"] { color-scheme: dark;
            --role-chair: #94a3b8; --role-speaker: #f59e0b;
            --role-guest: #60a5fa; --role-grok: #f472b6;
            --role-gemini: #a78bfa; --role-gpt: #34d399;
            --role-claude: #fb923c; --role-deepseek: #22d3ee; }
  :root[data-theme="light"] { color-scheme: light; }
  body { font-family: system-ui, "Noto Sans TC", sans-serif; margin: 0;
         background: Canvas; color: CanvasText;
         padding: 20px 16px calc(110px + env(safe-area-inset-bottom)); line-height: 1.6; }
  .topTools { display: flex; justify-content: flex-end; gap: 8px; margin-bottom: 10px; }
  .topTools button { margin-top: 0; min-height: 38px; padding: 6px 14px;
             border-radius: 999px; font-weight: 800;
             border: 1.5px solid color-mix(in srgb, currentColor 30%, transparent);
             background: transparent; color: inherit; }
  .topTools #themeBtn { width: 42px; padding: 6px 0; font-size: 1.05rem; }
  main { max-width: 720px; margin: 0 auto; }
  h1 { font-size: 1.5rem; margin: 0 0 4px; }
  .sub { opacity: .75; margin: 0 0 20px; }
  section { border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
            border-radius: 12px; padding: 16px; margin-bottom: 16px; }
  h2 { font-size: 1.05rem; margin: 0 0 10px; }
  label { display: block; font-size: .95rem; font-weight: 700; margin: 12px 0 5px; }
  input, textarea { width: 100%; box-sizing: border-box; padding: 13px 14px;
    border-radius: 12px; border: 1.5px solid color-mix(in srgb, currentColor 32%, transparent);
    font: inherit; font-size: 17px; background: transparent; color: inherit; }
  input { min-height: 54px; }
  input:focus, textarea:focus { outline: 3px solid color-mix(in srgb, var(--role-guest) 38%, transparent);
    border-color: var(--role-guest); }
  button { font: inherit; min-height: 50px; padding: 11px 18px; border-radius: 12px; border: 0;
           cursor: pointer; margin-top: 12px; touch-action: manipulation; }
  .primary { background: #b45309; color: #fff; }
  .choice { margin: 6px 8px 0 0; border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
            background: transparent; color: inherit; }
  .msg { min-height: 1.6em; margin-top: 10px; font-size: .95rem; }
  .err { color: #dc2626; }
  ul { margin: 6px 0; padding-left: 1.2em; }
  .meta { opacity: .7; font-size: .88rem; }
  .stmt { margin: 9px 0; padding: 10px 12px; border-radius: 10px;
          border-left: 6px solid var(--role, var(--role-guest));
          background: color-mix(in srgb, var(--role, var(--role-guest)) 10%, transparent); }
  .stmtText { display: block; margin-top: 5px; white-space: pre-wrap;
              overflow-wrap: anywhere; }
  .speakerTag { display: inline-flex; align-items: center; gap: 7px;
                padding: 2px 10px 2px 8px; border-radius: 999px; font-weight: 800;
                border: 1.5px solid var(--role, var(--role-guest));
                background: color-mix(in srgb, var(--role, var(--role-guest)) 16%, transparent); }
  .speakerTag::before { content: ""; width: 9px; height: 9px; flex: none;
                        border-radius: 999px; background: var(--role, var(--role-guest)); }
  .stmt.skipStmt { opacity: .72; font-style: italic; }
  button:disabled { opacity: .45; cursor: default; }
  .secHead { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .secHead h2 { margin: 0; }
  .secHead .meta { flex: 1; }
  .toggle { margin-top: 0; padding: 6px 14px;
            border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
            background: transparent; color: inherit; }
  /* 點擊式提示：說明不常駐，只留「？」圖示，點開才顯示一行說明。 */
  .helpBtn { margin-top: 0; width: 32px; height: 32px; min-height: 32px;
             padding: 0; border-radius: 999px; flex: none;
             border: 1.5px solid color-mix(in srgb, currentColor 35%, transparent);
             background: transparent; color: inherit;
             font-weight: 800; font-size: .95rem; line-height: 1; }
  .helpBtn[aria-expanded="true"] { border-color: #b45309; color: #b45309;
             background: color-mix(in srgb, #b45309 12%, transparent); }
  .helpText { flex-basis: 100%; margin: 2px 0 0; padding: 8px 12px;
              border-radius: 12px; font-size: .92rem; line-height: 1.55;
              background: color-mix(in srgb, currentColor 7%, transparent); }
  .helpText[hidden] { display: none; }
  .heroTitleRow { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .heroTitleRow h1 { margin: 0; }
  #skipBtn { border: 1.5px solid color-mix(in srgb, currentColor 38%, transparent);
             background: transparent; color: inherit; }
  .roundGroup { border-left: 6px solid var(--rc, #b45309); border-radius: 8px;
                padding: 8px 12px; margin: 12px 0;
                background: color-mix(in srgb, var(--rc, #b45309) 12%, transparent); }
  .roundHead { font-weight: 700; color: var(--rc, inherit); margin: 2px 0 6px; }
  /* 每區編號標示：一眼知道現在看的是哪一區、進行到哪一步。 */
  .secNo { display: inline-flex; align-items: center; justify-content: center;
           width: 1.6em; height: 1.6em; border-radius: 999px; flex: none;
           background: #b45309; color: #fff; font-size: .85rem; font-weight: 700; }
  .topicLine { font-size: 1.15rem; font-weight: 700; margin: 2px 0 6px; }
  .phaseChip { display: inline-block; padding: 2px 12px; border-radius: 999px;
               font-weight: 700; font-size: .92rem;
               background: color-mix(in srgb, #b45309 18%, transparent); }
  .seatChips { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 2px;
               padding: 0; list-style: none; }
  .seatChip { display: inline-flex; align-items: center; gap: 7px;
              padding: 5px 13px 5px 10px; border-radius: 999px; font-size: .95rem;
              border: 2px solid var(--role, var(--role-guest));
              background: color-mix(in srgb, var(--role, var(--role-guest)) 12%, transparent); }
  .seatChip::before { content: ""; width: 9px; height: 9px; flex: none;
                      border-radius: 999px; background: var(--role, var(--role-guest)); }
  .seatChip.mine { font-weight: 800;
                   box-shadow: 0 0 0 2px color-mix(in srgb, var(--role-guest) 35%, transparent); }
  .roleLegend { display: flex; flex-wrap: wrap; gap: 6px 12px; margin: 10px 0 2px;
                font-size: .88rem; opacity: .88; }
  .roleLegend span { display: inline-flex; align-items: center; gap: 5px; }
  .roleLegend i { width: 10px; height: 10px; border-radius: 999px;
                  background: var(--role); display: inline-block; }
  /* 發言紀錄限高內捲：紀錄再長也只佔這一格，不拉長整頁。 */
  .recordWrap { max-height: 56vh; overflow-y: auto; overscroll-behavior: contain;
                -webkit-overflow-scrolling: touch; padding-right: 4px; }
  .tallyLine { display: flex; justify-content: space-between; gap: 12px;
               padding: 3px 2px; font-size: .98rem; }
  /* 表決是自己的分頁，不再固定在畫面下方；點「表決」分頁就看到。 */
  #voteSection { border-width: 2px; }
  #voteSection.voteLive { border-color: #b45309; }
  /* 分頁切換：入座／議程／紀錄／發言／表決一次只顯示一區，頁面不拉長。
     分頁列固定在上方，捲到哪都點得到；輪到你／票決中亮提示點。 */
  .tabBar { position: sticky; top: calc(8px + env(safe-area-inset-top));
            z-index: 30; display: grid; grid-template-columns: repeat(5, 1fr);
            gap: 6px; padding: 6px; margin-bottom: 16px; border-radius: 16px;
            background: Canvas;
            border: 1.5px solid color-mix(in srgb, currentColor 22%, transparent);
            box-shadow: 0 8px 24px rgba(0, 0, 0, .16); }
  .tabBar button { margin-top: 0; min-height: 52px; padding: 8px 2px;
                   border-radius: 12px; background: transparent; color: inherit;
                   font-weight: 700; font-size: 1rem; position: relative; }
  .tabBar button.active { background: #b45309; color: #fff; }
  .tabBadge { position: absolute; top: 6px; right: calc(50% - 22px);
              width: 10px; height: 10px; border-radius: 999px;
              background: #dc2626; }
  section[data-tab-panel][hidden] { display: none; }
  #voteSection .choice { padding: 12px 22px; font-weight: 700; }
  .viewChip { border: 1px solid #2563eb; color: #2563eb; border-radius: 999px;
    padding: 2px 12px; font-size: .85rem; font-weight: 700; }
  .checkItem { display: flex; align-items: center; gap: 12px; cursor: pointer;
    border: 2px solid color-mix(in srgb, currentColor 25%, transparent);
    border-radius: 14px; padding: 14px 16px; margin: 8px 0; font-size: 1.05rem; }
  .checkItem.checked { border-color: #b45309; font-weight: 700; }
  .checkItem input[type="checkbox"] { width: 24px; height: 24px; flex: none;
    accent-color: #b45309; }
  .checkItem.abstainItem { border-style: dashed; opacity: .85; }
  .checkItem.abstainItem.checked { border-color: #dc2626; opacity: 1; }
  .checkItem.abstainItem input[type="checkbox"] { accent-color: #dc2626; }
  .voteGroupLabel { font-weight: 700; margin: 14px 0 2px; }
  #voteCondition { width: 100%; box-sizing: border-box; border: 2px solid #b45309;
    border-radius: 14px; padding: 12px 14px; font-size: 1.05rem; margin-top: 6px; }
  /* 棄票：跟選項分開一列、虛線框，一眼分得出不是表決選項。 */
  #voteSection .choice.abstain { display: block; margin-top: 12px;
    border-style: dashed; font-weight: 600; opacity: .85; }
  #voteSection .choice.abstain.confirm { border-style: solid; opacity: 1;
    border-color: #b45309; color: #b45309; }
  .hero { margin-bottom: 16px; }
  .eyebrow { color: #b45309; font-weight: 800; letter-spacing: .04em;
             margin: 0 0 2px; font-size: .92rem; }
  .hero h1 { font-size: 2rem; line-height: 1.2; }
  .previewCard { border: 2px solid #b45309; border-radius: 16px;
                 padding: 16px; margin: 14px 0;
                 background: color-mix(in srgb, #b45309 8%, transparent); }
  .previewLabel { font-size: .9rem; font-weight: 800; color: #b45309;
                  margin: 0 0 4px; }
  .previewTopic { font-size: 1.28rem; font-weight: 800; line-height: 1.45;
                  margin: 0; overflow-wrap: anywhere; }
  .previewMeta { margin: 8px 0 0; }
  .steps { display: grid; gap: 8px; margin: 14px 0 0; padding: 0;
           list-style: none; }
  .steps li { display: flex; gap: 10px; align-items: flex-start;
              border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
              border-radius: 12px; padding: 10px 12px; }
  .steps b { display: block; }
  .syncLine { font-size: .9rem; opacity: .78; margin: 10px 0 0; }
  .alertBox { border: 2px solid #b45309; border-radius: 14px;
              padding: 14px 16px; margin-bottom: 16px; font-weight: 800;
              background: color-mix(in srgb, #b45309 14%, transparent); }
  .conclusion { border: 2px solid #0f766e; }
  .pdfBtn { display: inline-block; margin-top: 12px; padding: 12px 20px;
            border-radius: 999px; background: #0f766e; color: #fff;
            font-weight: 800; text-decoration: none; }
  .roundToggle { width: 100%; margin: 0; padding: 4px 0; text-align: left;
                 background: transparent; color: inherit; font-weight: 800;
                 display: flex; justify-content: space-between; gap: 12px; }
  .agendaList { margin: 8px 0; padding-left: 1.3em; }
  details.boardDetails { margin-top: 10px; }
  details.boardDetails summary { cursor: pointer; font-weight: 700;
                                 min-height: 44px; display: flex;
                                 align-items: center; }
  /* 發言輸入：2 行高的小框，字大、行距寬，草稿與字數隨打隨顯示。 */
  .speechHead { display: flex; align-items: end; justify-content: space-between;
                gap: 12px; margin-top: 4px; }
  .speechHead label { margin-bottom: 0; font-size: 1.05rem; }
  .speechCount { flex: none; font-size: .92rem; font-variant-numeric: tabular-nums;
                 opacity: .78; }
  .speechCount.nearLimit { color: #b45309; font-weight: 800; opacity: 1; }
  .speechCount.atLimit { color: #dc2626; font-weight: 800; opacity: 1; }
  #speech { display: block; min-height: 92px;
            max-height: 38dvh; padding: 12px 16px; border-width: 2px;
            border-color: color-mix(in srgb, var(--role-guest) 58%, transparent);
            border-radius: 16px; font-size: 18px; line-height: 1.65;
            resize: vertical; overflow-y: auto; scroll-margin-bottom: 132px;
            background: color-mix(in srgb, var(--role-guest) 5%, transparent); }
  .speechMeta { display: flex; flex-wrap: wrap; justify-content: space-between;
                gap: 4px 14px; margin-top: 7px; font-size: .92rem; }
  .draftStatus { font-weight: 700; color: var(--role-guest); }
  /* 三顆按鈕併排：送出發言／跳過本輪／提醒，同一列不換行。 */
  .speakActions { display: grid; grid-template-columns: 1.3fr 1fr .85fr;
                  gap: 8px; margin-top: 12px; }
  .speakActions button { margin-top: 0; min-height: 56px; padding: 10px 4px;
                         border-radius: 14px; font-size: 1.02rem;
                         font-weight: 800; white-space: nowrap; }
  #speakBtn { background: var(--role-guest); color: #fff; }
  #reminderToggle { border: 1.5px solid color-mix(in srgb, currentColor 38%, transparent);
                    background: transparent; color: inherit; }
  #reminderToggle[aria-pressed="true"] { border-color: #b45309; color: #b45309;
                    background: color-mix(in srgb, #b45309 10%, transparent); }
  /* 鍵盤彈出時把送出／跳過固定在鍵盤上方，不被遮住；離開輸入框就回原位。 */
  body.typing .speakActions { position: fixed; z-index: 40; left: 50%;
    transform: translateX(-50%); width: min(720px, calc(100% - 24px));
    bottom: calc(10px + env(safe-area-inset-bottom) + var(--keyboard-inset));
    padding: 10px; border-radius: 18px; background: Canvas;
    border: 1.5px solid color-mix(in srgb, var(--role-guest) 45%, transparent);
    box-shadow: 0 12px 34px rgba(0, 0, 0, .28); }
  body.typing #speakSection { padding-bottom: 104px; }
  @media (max-width: 380px) {
    .speakActions { gap: 8px; }
    .speakActions button { padding-inline: 10px; font-size: 1rem; }
  }
  @media (min-width: 640px) {
    .steps { grid-template-columns: repeat(3, 1fr); }
    .steps li { display: block; }
    .steps .secNo { margin-bottom: 8px; }
  }
</style>
</head>
<body>
<main>
  <div class="topTools">
    <button id="langBtn" type="button" aria-label="Switch to English">EN</button>
    <button id="themeBtn" type="button" aria-label="切換明暗模式" aria-pressed="false"><span aria-hidden="true" id="themeIcon">☾</span></button>
  </div>
  <header class="hero">
    <p class="eyebrow" data-i18n="MCP 多子代理議會">MCP 多子代理議會</p>
    <div class="heroTitleRow">
      <h1 data-i18n="議會來賓席">議會來賓席</h1>
      <span class="viewChip" data-i18n="參與者視角">參與者視角</span>
      <button class="helpBtn" type="button" data-help aria-expanded="false" data-i18n-aria="說明：議會怎麼進行" aria-label="說明：議會怎麼進行">?</button>
      <p class="helpText" hidden data-i18n="AI 主席控場，議長與來賓同桌討論、最後票決。每人最多發言 3 次，主席裁決不投票。這個網址固定不換，每場只換邀請碼與主題；發言、席次、結論與 PDF 需要本場邀請碼。">AI 主席控場，議長與來賓同桌討論、最後票決。每人最多發言 3 次，主席裁決不投票。這個網址固定不換，每場只換邀請碼與主題；發言、席次、結論與 PDF 需要本場邀請碼。</p>
    </div>
    <div class="previewCard" aria-label="本場主題預覽">
      <p class="previewLabel" data-i18n="本場主題預覽">本場主題預覽</p>
      <p class="previewTopic" id="previewTopic">正在讀取本場主題…</p>
      <p class="previewMeta" id="previewMeta"></p>
      <p class="syncLine" id="syncStatus" role="status">連線中…</p>
    </div>
    <ol class="steps" aria-label="入座三步驟">
      <li><span class="secNo" aria-hidden="true">1</span><span><b data-i18n="填名字與邀請碼">填名字與邀請碼</b></span></li>
      <li><span class="secNo" aria-hidden="true">2</span><span><b data-i18n="入座等議長開始">入座等議長開始</b></span></li>
      <li><span class="secNo" aria-hidden="true">3</span><span><b data-i18n="輪到發言、最後投票">輪到發言、最後投票</b></span></li>
    </ol>
  </header>
  <div class="alertBox" id="alertBox" role="alert" hidden></div>
  <nav class="tabBar" aria-label="看板分頁">
    <button type="button" data-tab-btn="seat" aria-selected="true" data-i18n="入座">入座</button>
    <button type="button" data-tab-btn="agenda" aria-selected="false" data-i18n="議程">議程</button>
    <button type="button" data-tab-btn="record" aria-selected="false" data-i18n="紀錄">紀錄</button>
    <button type="button" data-tab-btn="speak" aria-selected="false"><span data-i18n="發言">發言</span><span class="tabBadge" id="badgeSpeak" hidden></span></button>
    <button type="button" data-tab-btn="vote" aria-selected="false"><span data-i18n="表決">表決</span><span class="tabBadge" id="badgeVote" hidden></span></button>
  </nav>

  <section aria-label="1 入座" id="seatSection" data-tab-panel="seat">
    <div class="secHead">
      <span class="secNo" aria-hidden="true">1</span>
      <h2 data-i18n="入座">入座</h2>
      <span class="meta" id="seatSummary"></span>
      <button class="helpBtn" type="button" data-help aria-expanded="false" data-i18n-aria="說明：入座" aria-label="說明：入座">?</button>
      <p class="helpText" hidden data-i18n="同一組邀請碼可多人進來，系統依序配號。入座後刷新或斷線重連會自動認回原席次，不會被踢掉；重置只清表單，不清席次。">同一組邀請碼可多人進來，系統依序配號。入座後刷新或斷線重連會自動認回原席次，不會被踢掉；重置只清表單，不清席次。</p>
      <button class="toggle" id="seatToggle" type="button" hidden>收合</button>
    </div>
    <div id="seatBody">
    <label for="name" data-i18n="你的名字">你的名字</label>
    <input id="name" autocomplete="name" maxlength="60" data-i18n-ph="例如：小明" placeholder="例如：小明">
    <label for="code" data-i18n="邀請碼">邀請碼</label>
    <input id="code" autocomplete="one-time-code" maxlength="128" data-i18n-ph="請輸入邀請碼" placeholder="請輸入邀請碼">
    <button class="primary" id="seatBtn" data-i18n="入座">入座</button>
    <button id="resetBtn" type="button" data-i18n="重置表單">重置表單</button>
    <div class="msg" id="seatMsg" role="status"></div>
    </div>
  </section>

  <section aria-label="2 議程與席次" id="agendaSection" data-tab-panel="agenda" hidden>
    <div class="secHead">
      <span class="secNo" aria-hidden="true">2</span>
      <h2 data-i18n="議程・席次">議程・席次</h2>
      <span class="meta" id="boardSummary"></span>
    </div>
    <div id="board"><p class="meta">入座後顯示主題、階段與席次。</p></div>
  </section>

  <section aria-label="結論與 PDF" id="conclusionSection" class="conclusion" data-tab-panel="agenda" hidden>
    <div class="secHead">
      <h2 id="conclusionTitle" data-i18n="結論與 PDF">結論與 PDF</h2>
      <span class="meta" id="conclusionSummary"></span>
    </div>
    <div id="conclusionBody"></div>
  </section>

  <section aria-label="3 發言紀錄" id="recordSection" data-tab-panel="record" hidden>
    <div class="secHead">
      <span class="secNo" aria-hidden="true">3</span>
      <h2 data-i18n="發言紀錄">發言紀錄</h2>
      <span class="meta" id="recordSummary"></span>
      <button class="helpBtn" type="button" data-help aria-expanded="false" data-i18n-aria="說明：發言紀錄" aria-label="說明：發言紀錄">?</button>
      <p class="helpText" hidden data-i18n="紀錄依輪次分色塊，舊輪次收折、點標題展開；這一區限高捲動，不會拉長整頁。看顏色知道誰說話：主席灰、議長金、來賓藍，AI 各一色。">紀錄依輪次分色塊，舊輪次收折、點標題展開；這一區限高捲動，不會拉長整頁。看顏色知道誰說話：主席灰、議長金、來賓藍，AI 各一色。</p>
      <button class="toggle" id="recordToggle" type="button">收合</button>
    </div>
    <div id="recordBody">
      <div class="recordWrap" id="recordWrap">
        <div id="recordBox"><p class="meta">尚無發言。</p></div>
      </div>
    </div>
  </section>

  <section aria-label="4 發言" id="speakSection" data-tab-panel="speak" hidden>
    <div class="secHead">
      <span class="secNo" aria-hidden="true">4</span>
      <h2 data-i18n="發言">發言</h2>
      <span class="meta" id="speakSummary"></span>
      <button class="helpBtn" type="button" data-help aria-expanded="false" data-i18n-aria="說明：發言" aria-label="說明：發言">?</button>
      <p class="helpText" hidden data-i18n="輪到你可發言或跳過本輪；還沒輪到先按跳過會排隊。草稿自動保留，最多 4,000 字。提醒開著時，輪到你或開始票決會震動＋標題閃爍。">輪到你可發言或跳過本輪；還沒輪到先按跳過會排隊。草稿自動保留，最多 4,000 字。提醒開著時，輪到你或開始票決會震動＋標題閃爍。</p>
    </div>
    <p class="meta" id="turnHint">入座後，輪到你就可以發言或跳過本輪。</p>
    <div class="speechHead">
      <label for="speech" data-i18n="想說的話">想說的話</label>
      <span class="speechCount" id="speechCount" aria-live="polite">0 / 4,000 字</span>
    </div>
    <textarea id="speech" rows="2" maxlength="4000" enterkeyhint="enter"
      autocomplete="off" autocapitalize="sentences" spellcheck="true"
      aria-describedby="draftStatus"
      data-i18n-ph="寫下你的意見（草稿自動保留）" placeholder="寫下你的意見（草稿自動保留）"></textarea>
    <div class="speechMeta">
      <span class="draftStatus" id="draftStatus" role="status">尚未輸入</span>
    </div>
    <div class="speakActions" id="speakActions">
      <button class="primary" id="speakBtn" type="button" disabled data-i18n="送出發言">送出發言</button>
      <button id="skipBtn" type="button" disabled aria-label="跳過本輪發言">跳過本輪</button>
      <button id="reminderToggle" type="button" aria-pressed="true" aria-label="輪到你或開始票決時提醒">提醒：開</button>
    </div>
    <div class="msg" id="speakMsg" role="status"></div>
    <div class="msg" id="skipMsg" role="status"></div>
  </section>

  <section aria-label="5 表決" id="voteSection" data-tab-panel="vote" hidden>
    <div class="secHead">
      <span class="secNo" aria-hidden="true">5</span>
      <h2 data-i18n="表決">表決</h2>
      <span class="meta" id="voteSummary">尚未開始</span>
      <button class="helpBtn" type="button" data-help aria-expanded="false" data-i18n-aria="說明：表決" aria-label="說明：表決">?</button>
      <p class="helpText" hidden data-i18n="主席不投票；棄票計入票數，送出後不能改。">主席不投票；棄票計入票數，送出後不能改。</p>
    </div>
    <p class="meta" id="modeLine"></p>
    <div id="tallyBox"></div>
    <div id="voteBox"><p class="meta">投票開始後，選項會出現在這裡。</p></div>
    <div class="msg" id="voteMsg" role="status"></div>
  </section>
</main>
<script>
"use strict";
var $ = function (id) { return document.getElementById(id); };
var polling = null;
var pollTimer = null;
var refreshing = false;
var inviteLinkCode = "";
var lastBoardVersion = "";
var lastPreviewSignature = "";
var lastBoardUpdatedAt = null;
var lastSyncOkAt = null;
var titleFlashTimer = null;
var baseTitle = document.title;
/* 清單勾選表決狀態：輪詢重畫不丟勾選與條件草稿。 */
var votePick = null, voteStancePick = null, voteAbstain = false;
var voteConditionDraft = "", voteRenderSig = "", lastBoardData = null;

/* 中英切換＋明暗切換：選擇存本機；介面文字以中文為鍵翻譯，
 * 會議內容（主題／黑板／發言／結論）用快照同步帶來的譯文顯示。 */
var lang = "zh";
try { lang = localStorage.getItem("council-guest-lang") === "en" ? "en" : "zh"; } catch (e) {}
var EN = {
  "MCP 多子代理議會": "MCP Multi-Agent Council",
  "議會來賓席": "Council Guest Seat",
  "說明：議會怎麼進行": "Help: how the council works",
  "AI 主席控場，議長與來賓同桌討論、最後票決。每人最多發言 3 次，主席裁決不投票。這個網址固定不換，每場只換邀請碼與主題；發言、席次、結論與 PDF 需要本場邀請碼。":
    "An AI chair moderates; the speaker and guests discuss, then vote. Max 3 statements each; the chair doesn't vote. This URL never changes — only the invite code and topic change per session. Statements, seats, conclusion and PDF need this session's invite code.",
  "本場主題預覽": "Session topic preview",
  "填名字與邀請碼": "Name + invite code",
  "入座等議長開始": "Take a seat, wait for start",
  "輪到發言、最後投票": "Speak in turn, vote at the end",
  "入座": "Seat", "議程": "Agenda", "紀錄": "Record", "發言": "Speak", "表決": "Vote",
  "說明：入座": "Help: seating",
  "同一組邀請碼可多人進來，系統依序配號。入座後刷新或斷線重連會自動認回原席次，不會被踢掉；重置只清表單，不清席次。":
    "One invite code works for everyone; seats are assigned in order. Refreshing or reconnecting restores your seat — you won't be kicked. Reset clears the form only, not your seat.",
  "你的名字": "Your name", "例如：小明": "e.g. Alex",
  "邀請碼": "Invite code", "請輸入邀請碼": "Enter invite code",
  "重置表單": "Reset form",
  "議程・席次": "Agenda · Seats",
  "結論與 PDF": "Conclusion & PDF",
  "發言紀錄": "Statements",
  "說明：發言紀錄": "Help: statements",
  "紀錄依輪次分色塊，舊輪次收折、點標題展開；這一區限高捲動，不會拉長整頁。看顏色知道誰說話：主席灰、議長金、來賓藍，AI 各一色。":
    "Grouped by round in color blocks; old rounds collapse, tap a heading to expand. Colors show who is speaking: chair gray, speaker gold, guest blue, each AI its own color.",
  "說明：發言": "Help: speaking",
  "輪到你可發言或跳過本輪；還沒輪到先按跳過會排隊。草稿自動保留，最多 4,000 字。提醒開著時，輪到你或開始票決會震動＋標題閃爍。":
    "Speak or skip when it's your turn; skipping early queues it. Drafts auto-save, max 4,000 characters. With reminders on, your turn or voting vibrates and flashes the title.",
  "想說的話": "Your statement",
  "寫下你的意見（草稿自動保留）": "Write your view (draft auto-saves)",
  "送出發言": "Send statement",
  "說明：表決": "Help: voting",
  "主席不投票；棄票計入票數，送出後不能改。":
    "The chair doesn't vote; abstentions count and can't be changed after sending.",
  "等候室": "Lobby", "討論中": "Discussing", "票決中": "Voting", "已散會": "Closed",
  "收合": "Collapse", "展開": "Expand",
  "正在讀取本場主題…": "Loading session topic…",
  "連線中…": "Connecting…",
  "議長開場後主題顯示在這裡": "Topic appears here once the speaker opens",
  "原邀請碼可看結論與 PDF": "Original code shows conclusion & PDF",
  "填名字與邀請碼入座": "Enter name + code to sit",
  "第 {n} 輪": "Round {n}",
  "討論 {n} 分鐘": "{n} min discussion",
  "來賓 {a}/{b} 人": "Guests {a}/{b}",
  "邀請碼不正確或已換新碼・主題預覽仍會更新":
    "Invite code incorrect or rotated · topic preview still updates",
  "連線正常・議會同步於 {t}": "Connected · synced {t}",
  "等待議會同步・上次同步 {t}": "Waiting for sync · last {t}",
  "議會同步較久未更新・上次同步 {t}": "Sync is stale · last {t}",
  "連線正常・等待議會同步": "Connected · waiting for sync",
  "已入座：{name}": "Seated: {name}",
  "・{n} 號": " · No.{n}",
  "入座後顯示主題、階段與席次。": "Topic, phase and seats appear after seating.",
  "議會尚未開始，請稍候。": "The council hasn't started yet — please wait.",
  "現在輪到 {name}": "Now speaking: {name}",
  "・來賓": " · Guest",
  "（你）": " (you)",
  "{n} 號 ": "No.{n} ",
  "議程": "Agenda",
  "公開黑板（主席摘要）": "Public board (chair summary)",
  "尚無發言。": "No statements yet.",
  "共 {n} 則・舊輪次收折": "{n} statements · old rounds collapsed",
  "・第 {n} 輪展開": " · round {n} open",
  "主席開場": "Chair opening",
  "・進行中": " · live",
  "・共 {n} 則": " · {n} statements",
  "{label}發言紀錄{action}": "{label} statements {action}",
  "入座後，輪到你就可以發言或跳過本輪。":
    "After seating, speak or skip when it's your turn.",
  "你已跳過第 {n} 輪，等下一位接續。": "You skipped round {n} — waiting for the next speaker.",
  "你這一輪已經發言，等下一輪再輪到你。": "You've spoken this round — wait for the next.",
  "已進入票決，請點「表決」分頁投票。": "Voting has started — tap the Vote tab.",
  "討論開始後，輪到你就可以發言或跳過本輪。":
    "Once discussion starts, speak or skip on your turn.",
  "看板更新輪次中，稍等幾秒就可以跳過。": "Updating round info — skip available in a few seconds.",
  "現在輪到你（第 {n} 輪）：可以發言，或跳過本輪。":
    "Your turn (round {n}): speak, or skip this round.",
  "現在輪到 {name}（第 {n} 輪）。先按跳過會排隊。":
    "Now speaking: {name} (round {n}). Skipping now queues it.",
  "第 {n} 輪進行中。": "Round {n} in progress.",
  "跳過本輪": "Skip round", "確定跳過？": "Skip for sure?",
  "已跳過": "Skipped", "已發言": "Spoken",
  "已進入表決": "Voting started",
  "等討論開始": "Waiting to start",
  "本場結論與 PDF": "Session conclusion & PDF",
  "上一場結論與 PDF": "Previous conclusion & PDF",
  "上一場紀錄": "Previous record",
  "棄票": "Abstain", "{n} 票": "{n} votes",
  "下載結論 PDF": "Download conclusion PDF",
  "已下載結論 PDF": "Conclusion PDF downloaded",
  "PDF 產生失敗，請再按一次": "PDF failed — tap again",
  "開啟議長存檔 PDF": "Open speaker's archived PDF",
  "你已棄票": "You abstained",
  "你已投票：{choice}": "You voted: {choice}",
  "票決中・請投票": "Voting · please vote",
  "已散會・表決結束": "Closed · voting ended",
  "討論中・表決還沒開始": "Discussing · voting not started",
  "尚未開始": "Not started",
  "這場已散會，表決結束。": "This session is closed; voting has ended.",
  "投票開始後，選項會出現在這裡。": "Options appear here once voting starts.",
  "棄票（不選任何選項）": "Abstain (choose none)",
  "確定棄票？再按一次送出": "Abstain? Tap again to send",
  "送出中…": "Sending…",
  "已投票：{choice}": "Voted: {choice}",
  "棄票會算進票數、送出後不能改，再按一次確定。":
    "Abstaining counts and can't be changed — tap again to confirm.",
  "已棄票，計入票數。": "Abstained — counted.",
  "提醒：開": "Alerts: on", "提醒：關": "Alerts: off",
  "尚未輸入": "Nothing typed",
  "草稿已自動保留": "Draft auto-saved",
  "{n} / 4,000 字": "{n} / 4,000 chars",
  "輪到你發言了": "Your turn to speak",
  "開始票決了": "Voting has started",
  "請先填名字與邀請碼。": "Enter your name and invite code first.",
  "入座送出中…": "Seating…",
  "已入座，等待議長開始。刷新不會被踢掉。":
    "Seated — waiting for the speaker to start. Refreshing won't kick you.",
  "表單已重置，席次保留。": "Form reset — your seat is kept.",
  "請先入座再發言。": "Take a seat before speaking.",
  "發言不可空白。": "Statement can't be empty.",
  "發言送出中…": "Sending statement…",
  "發言已送出。": "Statement sent.",
  "再按一次確定跳過：這一輪不能再發言，草稿保留到下一輪。":
    "Tap again to skip: no speaking this round; draft kept for the next.",
  "跳過送出中…": "Sending skip…",
  "已跳過本輪。": "Round skipped.",
  "主席": "Chair", "議長": "Speaker", "來賓": "Guest",
  "主席灰色、議長金色、來賓藍色，AI 角色各有顏色":
    "Chair gray, speaker gold, guest blue, each AI its own color",
  "切換明暗模式": "Toggle dark mode",
  "新場次主題準備中…": "New session topic coming…",
  "議長尚未開場": "Speaker hasn't opened a session yet",
  "連線正常": "Connected",
  "・議會同步於 {t}": " · synced {t}",
  "・等待議會下一輪同步（狀態可能延遲）": " · waiting for next sync (may lag)",
  "・等待議會同步": " · waiting for sync",
  "新場次已開始，填新邀請碼入座後這裡會顯示議程與席次。":
    "New session started — agenda and seats appear after you sit with the new code.",
  "新場次尚無發言。": "No statements in the new session yet.",
  "尚無發言": "No statements",
  "新場次已開始，請輸入新邀請碼。上一場未送出的發言已保留在發言框，請確認後再送。":
    "New session — enter the new invite code. Your unsent statement from last session is kept in the box; review before sending.",
  "新場次已開始，請輸入新邀請碼入座。名字與裝置身分保留，舊席次與舊票已清除。":
    "New session — enter the new invite code. Name and device identity kept; old seat and vote cleared.",
  "輪到你發言了（第 {n} 輪）：可以發言，或跳過本輪。":
    "Your turn to speak (round {n}): speak, or skip this round.",
  "票決開始了：請點上方「表決」分頁投下你的一票。":
    "Voting has started — tap the Vote tab to cast your vote.",
  "【輪到你發言】議會來賓席": "[Your turn] Council Guest Seat",
  "【請投票】議會來賓席": "[Please vote] Council Guest Seat",
  "MCP 多子代理議會・結論紀錄": "MCP Multi-Agent Council · Conclusion Record",
  "主席宣布": "Chair announcement", "會議總結": "Meeting summary",
  "票決結果": "Vote result", "公開黑板摘要": "Public board summary",
  "第 {n} 輪：{item}": "Round {n}: {item}",
  "（第 {n} 輪）": " (round {n})", "（開場）": " (opening)",
  "本紀錄由固定來賓頁依議會快照產生；主席裁決不投票。":
    "Generated by the fixed guest page from the council snapshot; the chair does not vote.",
  "PDF 產生中…": "Building PDF…", "結論": "Conclusion",
  "議會結論": "Council conclusion",
  "・現在輪到 {name}": " · now speaking: {name}",
  "現在輪到 {name}": "Now speaking: {name}",
  "・來賓": " · Guest",
  "邀請碼不正確或已換新碼。若是同一場，輸入新碼按「入座」認回原席次；若已換新場次，請用新邀請碼。":
    "Invite code incorrect or rotated. Same session: enter the new code and tap Seat to reclaim your seat; new session: use the new code.",
  "連線中斷，自動重試中・席次與草稿保留在這台裝置":
    "Connection lost, retrying · seat and draft kept on this device",
  "・已達上限": " · limit reached",
  "・還可輸入 {n} 字": " · {n} chars left",
  "送出中，草稿先保留": "Sending — draft kept for now",
  "棄票，不選任何選項": "Abstain, choose no option",
  "參與者視角": "Participant view",
  "認同": "Agree", "反對": "Disagree", "條件式認同": "Conditional agree",
  "規劃模式（多數決選方案）・已鎖定": "Planning mode (majority picks a plan) · locked",
  "議題模式（認同／反對／條件式認同）・已鎖定": "Issue mode (agree / disagree / conditional) · locked",
  "混合模式（方案＋立場兩段表決）・已鎖定": "Mixed mode (plan + stance) · locked",
  "決策模式等主控確認鎖定，參與者不能改。": "Decision mode awaits host confirmation; participants can't change it.",
  "方案段（勾一個）": "Plan (check one)",
  "立場段（勾一個）": "Stance (check one)",
  "勾一個": "Check one",
  "棄票（獨立一格，不選任何選項）": "Abstain (separate box, choose none)",
  "條件（必填）": "Condition (required)",
  "寫明條件，條件成立才算共識": "State the condition — consensus only when it holds",
  "勾了條件式認同必須寫明條件，沒寫不能送出。": "Conditional agree requires a written condition.",
  "請先勾選一個選項，或勾棄票。": "Check an option first, or check abstain.",
  "混合模式兩段都要勾，或勾棄票。": "Mixed mode needs both ballots, or abstain.",
  "送出我的一票": "Cast my vote",
  "立場段票數": "Stance tally",
  "條件清單（成立才算共識）": "Conditions (consensus only when met)",
  "行動清單": "Action items",
  "注入作廢": "Injection voided",
  "（沙盒防注入：此發言已作廢扣額度，原文不公開。）":
    "(Sandbox: this statement was voided for prompt injection; original not shown.)",
  "提醒已開：輪到你或開始票決時震動並閃爍標題。":
    "Alerts on: vibrates and flashes the title on your turn or voting.",
  "提醒已關：只顯示頁面上的輪到提示。":
    "Alerts off: only on-page turn hints.",
  "表單已重置，席次保留——你還是原來那一席。":
    "Form reset — seat kept, you're still in the same seat.",
  "表單已重置。": "Form reset.",
  "邀請碼已自動填入，正在一鍵入座…": "Invite code filled — seating you…",
  "邀請碼已自動填入，填上你的名字按「入座」就好。":
    "Invite code filled — add your name and tap Seat.",
  "已認回你的身分，正在確認原席次…": "Identity restored — confirming your seat…",
  "已認回原席次，刷新不會被踢掉。": "Seat restored — refreshing won't kick you.",
  "連線不穩，席次保留在議會，恢復後自動認回。":
    "Unstable connection — your seat is kept and will be restored automatically.",
  "請先寫下想說的話": "Write something first",
  "送出跳過中…": "Sending skip…",
  "已送出跳過第 {n} 輪：輪到你自動跳過，下一位接續。重按或刷新不會重複。":
    "Skip sent for round {n}: auto-skips on your turn. Re-tapping or refreshing won't duplicate.",
  "連線不穩，跳過已存本機，恢復後自動補送，不會重複跳過。":
    "Unstable connection — skip saved locally, will resend automatically without duplicating.",
  "請先填寫你的名字。": "Enter your name first.",
  "請先填寫你的名字": "Enter your name first",
  "請先填寫邀請碼": "Enter the invite code first",
  "送出失敗，請確認名字與邀請碼": "Send failed — check name and invite code",
  "邀請碼錯誤次數過多，請稍後再試或跟議長拿新碼":
    "Too many wrong codes — wait a bit or get a new code from the speaker",
  "邀請碼不正確": "Invite code incorrect",
  "請填寫名字": "Enter your name",
  "發言內容不可空白（上限 4000 字）": "Statement can't be empty (max 4,000 chars)",
  "跳過輪次不正確（1-3）": "Invalid skip round (1-3)",
  "請選擇投票選項": "Choose a voting option",
  "請先填寫邀請碼。": "Enter the invite code first.",
  "一鍵入座中…": "Seating you…", "入座中…": "Seating…",
  "已入座，座位號由議會安排。刷新或斷線重連會自動認回這一席。":
    "Seated — the council assigns your number. Refreshing or reconnecting restores this seat.",
  "（草稿已保留，連線恢復自動補送，不重複）":
    " (draft kept; auto-resends when connection returns, no duplicates)"
};
function T(zh, vars) {
  var out = lang === "en" ? (EN[zh] || zh) : zh;
  if (vars) {
    Object.keys(vars).forEach(function (k) {
      out = out.split("{" + k + "}").join(String(vars[k]));
    });
  }
  return out;
}
function applyI18n() {
  document.documentElement.lang = lang === "en" ? "en" : "zh-Hant";
  document.title = T("議會來賓席");
  baseTitle = document.title;
  document.querySelectorAll("[data-i18n]").forEach(function (el) {
    el.textContent = T(el.getAttribute("data-i18n"));
  });
  document.querySelectorAll("[data-i18n-ph]").forEach(function (el) {
    el.setAttribute("placeholder", T(el.getAttribute("data-i18n-ph")));
  });
  document.querySelectorAll("[data-i18n-aria]").forEach(function (el) {
    el.setAttribute("aria-label", T(el.getAttribute("data-i18n-aria")));
  });
  var lb = $("langBtn");
  if (lb) {
    lb.textContent = lang === "en" ? "中文" : "EN";
    lb.setAttribute("aria-label", lang === "en" ? "切換成中文" : "Switch to English");
  }
  var tb = $("themeBtn");
  if (tb) tb.setAttribute("aria-label", T("切換明暗模式"));
}
/* 內容譯文：快照 i18n.en / i18n.zh，缺譯文就顯示原文。 */
function localized(state, field, fallback) {
  var pack = state && state.i18n && state.i18n[lang];
  var v = pack && pack[field];
  return typeof v === "string" && v ? v : fallback;
}
function localizedList(state, field, fallbackList) {
  var pack = state && state.i18n && state.i18n[lang];
  var v = pack && pack[field];
  return Array.isArray(v) && v.length === (fallbackList || []).length ? v : fallbackList;
}
/* 輪詢間隔：討論／票決中 2 秒（看板有版本檢查，沒變化只回小回應）；
 * 等候室／散會 5 秒；分頁隱藏 15 秒，回到前景立刻刷新。 */
var POLL_ACTIVE_MS = 2000;
var POLL_IDLE_MS = 5000;
var POLL_HIDDEN_MS = 15000;

/* 席次持久：身分存在這台裝置的 localStorage，刷新／斷線重連都還在。
 * guestKey 只留在裝置上，送出的只有它的 SHA-256 雜湊（guestHash）；
 * 議會靠雜湊比對認人——雜湊相同認回原席次，不被踢、不重複配號。
 * 入座的 dedupeKey 由「邀請碼＋guestKey」雜湊決定，重按／重送都是同一筆。
 * 發言／投票先寫進本機 outbox 再送，送出成功才清；刷新或斷線後
 * 用同一個 dedupeKey 補送，雜湊比對去重，不會重複發言或重複計票。 */
var STORE_KEY = "councilGuest.v1";
var store = loadStore();
var guestHashCache = null;

function loadStore() {
  try {
    var raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      var v = JSON.parse(raw);
      if (v && typeof v === "object" && v.guestKey) {
        v.outbox = Array.isArray(v.outbox) ? v.outbox : [];
        v.lastSkip = v.lastSkip || null;
        v.lastMeetingId = v.lastMeetingId || null;
        v.reminderEnabled = v.reminderEnabled !== false;
        v.lastReminderKey = v.lastReminderKey || "";
        return v;
      }
    }
  } catch (e) { /* fall through to fresh identity */ }
  return {
    guestKey: crypto.randomUUID(),
    name: "", code: "", seatedCode: "", draft: "",
    outbox: [], lastVote: null, lastSkip: null,
    lastMeetingId: null, reminderEnabled: true, lastReminderKey: ""
  };
}
function saveStore() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) {}
}
saveStore();

/* 一鍵入座連結：邀請碼放在 #code= 後面（fragment 不會送到伺服器、
 * 不進伺服器紀錄）；讀到後立刻從網址列清除，避免轉貼時外流。
 * 也相容 ?code=，同樣讀完立刻清除。預設分開給邀請碼的方式保留。 */
(function readInviteLink() {
  try {
    var hash = new URLSearchParams(location.hash.replace(/^#/, ""));
    var query = new URLSearchParams(location.search);
    inviteLinkCode = (hash.get("code") || hash.get("invite") ||
                      query.get("code") || query.get("invite") || "").trim();
    if (inviteLinkCode) {
      store.code = inviteLinkCode;
      saveStore();
      history.replaceState(null, "", location.pathname);
    }
  } catch (e) { inviteLinkCode = ""; }
})();

function sha256Hex(text) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
    .then(function (buf) {
      return Array.from(new Uint8Array(buf)).map(function (b) {
        return b.toString(16).padStart(2, "0");
      }).join("");
    });
}
function guestHash() {
  if (!guestHashCache) guestHashCache = sha256Hex(store.guestKey);
  return guestHashCache;
}

function creds() {
  return { name: $("name").value.trim(), code: $("code").value.trim() };
}
function setMsg(id, text, isErr) {
  var el = $(id); el.textContent = text; el.className = "msg" + (isErr ? " err" : "");
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// One dedupeKey per submission; network failures retry with the SAME key,
// so a retry can never create a duplicate seat / statement / vote.
async function sendEntry(kind, extra, fixedKey, fixedCreds) {
  var c = fixedCreds || creds();
  if (!c.name) throw new Error(T("請先填寫你的名字"));
  if (!c.code) throw new Error(T("請先填寫邀請碼"));
  var hash = await guestHash();
  var payload = Object.assign({
    dedupeKey: fixedKey || ("g-" + hash.slice(0, 16) + "-" + crypto.randomUUID()),
    kind: kind, actorName: c.name, inviteCode: c.code, guestHash: hash
  }, extra || {});
  var lastErr = null;
  for (var attempt = 0; attempt < 4; attempt++) {
    try {
      var resp = await fetch("/entry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
      var data = await resp.json().catch(function () { return {}; });
      if (resp.ok && data.ok) return data;
      if (resp.status >= 400 && resp.status < 500) {
        throw new Error(T(data.error || "送出失敗，請確認名字與邀請碼"));
      }
      lastErr = new Error("連線不穩，正在重試…");
    } catch (e) {
      if (e && /邀請碼|名字|發言|投票|跳過|請/.test(e.message) && attempt === 0 && !(e instanceof TypeError)) throw e;
      lastErr = e;
    }
    await sleep(800 * (attempt + 1));
  }
  throw lastErr || new Error("送出失敗，請稍後再試");
}

/* 入座：dedupeKey 是「邀請碼＋身分」的雜湊，刷新後自動重送也好、
 * 手動再按也好，都是同一筆，議會認回原席次。 */
async function seatEntry(c) {
  var key = "seat-" + (await sha256Hex(c.code + ":" + store.guestKey)).slice(0, 48);
  return sendEntry("seat", {}, key, c);
}

/* 發言／投票 outbox：先存本機再送，成功才清；刷新後補送同一筆。 */
async function sendQueued(kind, extra, fixedKey) {
  var c = creds();
  var hash = await guestHash();
  var key = fixedKey || ("g-" + hash.slice(0, 16) + "-" + crypto.randomUUID());
  var item = store.outbox.filter(function (x) { return x.dedupeKey === key; })[0];
  if (!item) {
    item = {
      dedupeKey: key,
      kind: kind, extra: extra || {}, name: c.name, code: c.code,
      meetingId: lastMeetingId || store.lastMeetingId || null
    };
    store.outbox.push(item);
    saveStore();
  }
  try {
    var data = await sendEntry(kind, item.extra, item.dedupeKey, c);
    store.outbox = store.outbox.filter(function (x) { return x.dedupeKey !== item.dedupeKey; });
    saveStore();
    return data;
  } catch (e) {
    // 邀請碼錯誤這類明確拒絕不留佇列；連線問題留著，恢復後自動補送。
    if (/邀請碼不正確|請填寫|不可空白|請選擇|跳過輪次/.test(e.message)) {
      store.outbox = store.outbox.filter(function (x) { return x.dedupeKey !== item.dedupeKey; });
      saveStore();
    }
    throw e;
  }
}
var flushing = false;
async function flushOutbox() {
  if (flushing || !store.outbox.length) return;
  flushing = true;
  try {
    var items = store.outbox.slice();
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      try {
        await sendEntry(item.kind, item.extra, item.dedupeKey,
                        { name: item.name, code: item.code });
        store.outbox = store.outbox.filter(function (x) { return x.dedupeKey !== item.dedupeKey; });
        saveStore();
      } catch (e) { /* 留在佇列，下一輪輪詢再補送 */ }
    }
  } finally { flushing = false; }
}

function el(tag, text) {
  var n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  return n;
}
function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (var i = 0; i < keys.length; i++) {
    if (obj[keys[i]] !== undefined && obj[keys[i]] !== null && obj[keys[i]] !== "") return obj[keys[i]];
  }
  return undefined;
}
function asList(v) { return Array.isArray(v) ? v : []; }

/* 棄票：後端 choice 固定「棄權」，畫面一律顯示「棄票」，計入票數。 */
function tallyLabel(label) { return label === "棄權" ? T("棄票") : label; }
function optionDisplayMap(state) {
  var raw = asList(state && state.voteOptions).map(function (o) {
    return typeof o === "string" ? o : String(pick(o, ["label", "text", "name", "choice"]) || "");
  });
  var disp = localizedList(state, "voteOptions", raw);
  var map = {};
  raw.forEach(function (label, i) { if (label) map[label] = disp[i] || label; });
  return map;
}

function voteOptions(state) {
  if (!state) return [];
  var raw = pick(state, ["voteOptions", "options", "choices"]) ||
            pick(state.voting || {}, ["options", "choices"]) ||
            pick(state.vote || {}, ["options", "choices"]);
  return asList(raw).map(function (o) {
    if (typeof o === "string") return { label: o, count: null };
    return {
      label: String(pick(o, ["label", "text", "name", "choice", "id"]) || ""),
      count: pick(o, ["count", "votes", "tally"])
    };
  }).filter(function (o) { return o.label; });
}

var lastMeetingId = null;
/* 看板狀態：階段／輪次／現在輪到誰／我的席次，跳過按鈕與收折都看它。 */
var boardInfo = { phase: null, round: null, turnSeatNo: null, turnName: null,
                  mySeatNo: null, iAmSeated: false, myActed: null };
var seatCollapsed = false;
var seatTouched = false;
/* 發言紀錄收折：預設展開但限高內捲；進票決自動收起讓表決成重點，
 * 使用者手動展開／收合後不再自動改。 */
var recordCollapsed = false;
var recordTouched = false;
var roundOpenState = {};
var lastConclusionData = null;
/* 看板分頁：入座／議程／紀錄／發言／表決一次只顯示一區，頁面不拉長。
 * 選過的分頁存本機，刷新回同一區；階段切換（開始討論／票決／散會）
 * 自動跳到對應分頁，打字中不跳、不打斷輸入，改亮分頁提示點。 */
var TAB_IDS = ["seat", "agenda", "record", "speak", "vote"];
var activeTab = "seat";
var conclusionAvailable = false;
var lastPhaseForTab = null;
function setActiveTab(tab) {
  if (TAB_IDS.indexOf(tab) < 0) return;
  activeTab = tab;
  store.activeTab = tab;
  saveStore();
  document.querySelectorAll("[data-tab-btn]").forEach(function (btn) {
    var on = btn.getAttribute("data-tab-btn") === tab;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });
  document.querySelectorAll("[data-tab-panel]").forEach(function (panel) {
    panel.hidden = panel.getAttribute("data-tab-panel") !== tab;
  });
  var cs = $("conclusionSection");
  if (cs) cs.hidden = !(tab === "agenda" && conclusionAvailable);
  if (tab === "speak") $("badgeSpeak").hidden = true;
  if (tab === "vote") $("badgeVote").hidden = true;
}
document.querySelectorAll("[data-tab-btn]").forEach(function (btn) {
  btn.addEventListener("click", function () {
    setActiveTab(btn.getAttribute("data-tab-btn"));
  });
});
/* 點擊式提示：「？」點開才顯示後面的說明，再點收起。 */
document.querySelectorAll("[data-help]").forEach(function (btn) {
  btn.addEventListener("click", function () {
    var text = btn.nextElementSibling;
    if (!text || !text.classList.contains("helpText")) return;
    var open = text.hidden;
    text.hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  });
});
function maybeAutoTab(phase, votedChoice) {
  var myTurn = phase === "discussing" && boardInfo.mySeatNo !== null &&
               boardInfo.turnSeatNo !== null &&
               Number(boardInfo.turnSeatNo) === Number(boardInfo.mySeatNo) &&
               !boardInfo.myActed;
  var voteTurn = phase === "voting" && boardInfo.iAmSeated && !votedChoice;
  $("badgeSpeak").hidden = !myTurn || activeTab === "speak";
  $("badgeVote").hidden = !voteTurn || activeTab === "vote";
  var prev = lastPhaseForTab;
  if (phase) lastPhaseForTab = phase;
  if (!phase || phase === prev) return;
  var ae = document.activeElement;
  if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA")) return;
  if (phase === "voting" && boardInfo.iAmSeated) setActiveTab("vote");
  else if (phase === "closed") setActiveTab("agenda");
  else if (phase === "discussing" && boardInfo.iAmSeated && prev === "locked") {
    setActiveTab("speak");
  }
}
function setRecordCollapsed(v) {
  recordCollapsed = v;
  $("recordBody").hidden = v;
  $("recordToggle").textContent = v ? T("展開") : T("收合");
}
var skipConfirm = false;
var skipConfirmTimer = null;
var ROUND_COLORS = ["#b45309", "#0f766e", "#6d28d9", "#be123c"];
var PHASE_LABELS = { locked: "等候室", discussing: "討論中",
                     voting: "票決中", closed: "已散會" };
/* 角色顏色：主席灰、議長金、來賓藍，五個 AI 角色各一色。
 * 新快照帶 role/type/actorName；舊快照沒有時用 kind 與名字推定，
 * 來賓名字剛好跟 AI 一樣時，新快照的 actorName 會優先判定為來賓。 */
var AI_ROLES = ["Grok", "Gemini", "GPT", "Claude", "DeepSeek"];
var ROLE_COLORS = {
  chair: "var(--role-chair)", speaker: "var(--role-speaker)",
  guest: "var(--role-guest)", Grok: "var(--role-grok)",
  Gemini: "var(--role-gemini)", GPT: "var(--role-gpt)",
  Claude: "var(--role-claude)", DeepSeek: "var(--role-deepseek)"
};
function roleInfo(kind, role, type, actorName, name) {
  var label = String(name || actorName || role || "");
  if (kind === "chair" || type === "chair" || /^主席/.test(label)) {
    return { key: "chair", label: /^主席\s/.test(label) ? T("主席") + " " + label.replace(/^主席\s*/, "") : (label || T("主席")), color: ROLE_COLORS.chair };
  }
  if (kind === "user" || role === "user" || type === "speaker" ||
      label === "議長" || label === "議長席") {
    return { key: "speaker", label: T("議長"), color: ROLE_COLORS.speaker };
  }
  if (type === "guest" || actorName) {
    return { key: "guest", label: String(actorName || label), color: ROLE_COLORS.guest };
  }
  if (AI_ROLES.indexOf(role) >= 0) {
    return { key: role, label: role, color: ROLE_COLORS[role] };
  }
  if (AI_ROLES.indexOf(label) >= 0) {
    return { key: label, label: label, color: ROLE_COLORS[label] };
  }
  return { key: "guest", label: label, color: ROLE_COLORS.guest };
}
function roleLegend() {
  var box = el("div");
  box.className = "roleLegend";
  box.setAttribute("aria-label", T("角色顏色：主席灰色、議長金色、來賓藍色，AI 角色各有顏色"));
  [["chair", "主席"], ["speaker", "議長"], ["guest", "來賓"],
   ["Grok", "Grok"], ["Gemini", "Gemini"], ["GPT", "GPT"],
   ["Claude", "Claude"], ["DeepSeek", "DeepSeek"]].forEach(function (item) {
    var span = el("span");
    var dot = el("i");
    dot.style.setProperty("--role", ROLE_COLORS[item[0]]);
    span.appendChild(dot);
    span.appendChild(document.createTextNode(T(item[1])));
    box.appendChild(span);
  });
  return box;
}

function formatClock(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString(lang === "en" ? "en-US" : "zh-TW",
    { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
function setSyncStatus(text) {
  var elx = $("syncStatus");
  if (elx) elx.textContent = text;
}
function syncStatusText() {
  if (!lastSyncOkAt) return T("連線中…");
  var ageSec = lastBoardUpdatedAt
    ? Math.max(0, Math.round((Date.now() - lastBoardUpdatedAt) / 1000)) : null;
  var base = T("連線正常");
  if (lastBoardUpdatedAt) {
    base += T("・議會同步於 {t}", { t: formatClock(lastBoardUpdatedAt) });
    if (ageSec !== null && ageSec > 150) {
      base += T("・等待議會下一輪同步（狀態可能延遲）");
    } else if (ageSec !== null && ageSec > 75) {
      base += T("・等待議會同步");
    }
  }
  return base;
}

/* 換場次：同一固定網址自動換新主題。舊席次／舊票／舊跳過／舊草稿清掉，
 * 名字與裝置身分保留；一鍵連結帶入的新邀請碼不被清掉。 */
function resetForNewMeeting(newMeetingId, keepCode) {
  var oldStatements = store.outbox.filter(function (x) {
    return x.kind === "statement" && x.extra && x.extra.content;
  });
  store.seatedCode = "";
  store.lastVote = null;
    votePick = null; voteStancePick = null; voteAbstain = false;
    voteConditionDraft = ""; voteRenderSig = "";
  store.lastSkip = null;
  store.lastReminderKey = "";
  store.outbox = [];
  store.draft = oldStatements.length
    ? String(oldStatements[oldStatements.length - 1].extra.content) : "";
  store.code = keepCode || "";
  store.lastMeetingId = newMeetingId;
  saveStore();
  lastBoardVersion = "";
  boardInfo = { phase: null, round: null, turnSeatNo: null, turnName: null,
                mySeatNo: null, iAmSeated: false, myActed: null };
  seatTouched = false;
  recordTouched = false;
  roundOpenState = {};
  $("code").value = store.code;
  $("speech").value = store.draft;
  updateSpeechUI();
  $("seatSummary").textContent = "";
  setSeatCollapsed(false);
  setRecordCollapsed(false);
  $("board").textContent = "";
  $("board").appendChild(el("p", T("新場次已開始，填新邀請碼入座後這裡會顯示議程與席次。")));
  $("recordBox").textContent = "";
  $("recordBox").appendChild(el("p", T("新場次尚無發言。")));
  $("recordSummary").textContent = T("尚無發言");
  conclusionAvailable = false;
  $("conclusionSection").hidden = true;
  lastPhaseForTab = null;
  setActiveTab("seat");
  setMsg("seatMsg", store.draft
    ? T("新場次已開始，請輸入新邀請碼。上一場未送出的發言已保留在發言框，請確認後再送。")
    : T("新場次已開始，請輸入新邀請碼入座。名字與裝置身分保留，舊席次與舊票已清除。"));
  setMsg("speakMsg", "");
  setMsg("skipMsg", "");
  setMsg("voteMsg", "");
  updateSkipBtn();
}
function noteMeetingId(meetingId, keepCode) {
  if (meetingId === null || meetingId === undefined || meetingId === "") return false;
  var id = String(meetingId);
  if (store.lastMeetingId && String(store.lastMeetingId) !== id) {
    resetForNewMeeting(id, keepCode || inviteLinkCode || "");
    lastMeetingId = id;
    return true;
  }
  if (!store.lastMeetingId) {
    store.lastMeetingId = id;
    saveStore();
  }
  lastMeetingId = id;
  return false;
}

function renderPreview(data) {
  if (!data || !data.ok) return;
  var signature = JSON.stringify(data);
  var switched = noteMeetingId(data.meetingId, inviteLinkCode);
  if (signature === lastPreviewSignature && !switched) {
    setSyncStatus(syncStatusText());
    return;
  }
  lastPreviewSignature = signature;
  lastSyncOkAt = Date.now();
  if (data.syncSeenAt || data.updatedAt) {
    lastBoardUpdatedAt = data.syncSeenAt || data.updatedAt;
  }
  var phaseLabel = PHASE_LABELS[data.phase] ? T(PHASE_LABELS[data.phase]) : (data.phase || "");
  $("previewTopic").textContent =
    (lang === "en" ? (data.topicEn || data.topic) : (data.topicZh || data.topic)) ||
    (data.meetingId ? T("新場次主題準備中…") : T("議長尚未開場"));
  var meta = [];
  if (phaseLabel) meta.push(phaseLabel);
  if (data.phase === "discussing" && data.round) meta.push(T("第 {n} 輪", { n: data.round }));
  if (data.durationMin) meta.push(T("討論 {n} 分鐘", { n: data.durationMin }));
  if (data.expectedHumans !== null && data.expectedHumans !== undefined) {
    meta.push(T("來賓 {a}/{b} 人", { a: data.arrivedHumans || 0, b: data.expectedHumans }));
  }
  if (data.phase === "closed") {
    meta.push(T("原邀請碼可看結論與 PDF"));
  } else if (data.topic) {
    meta.push(T("填名字與邀請碼入座"));
  } else {
    meta.push(T("議長開場後主題顯示在這裡"));
  }
  $("previewMeta").textContent = meta.join("・");
  setSyncStatus(syncStatusText());
}

function stopTitleFlash() {
  if (titleFlashTimer) {
    clearInterval(titleFlashTimer);
    titleFlashTimer = null;
  }
  document.title = baseTitle;
}
function startTitleFlash(text) {
  stopTitleFlash();
  var on = false;
  document.title = text;
  titleFlashTimer = setInterval(function () {
    on = !on;
    document.title = on ? baseTitle : text;
  }, 1000);
}
/* 輪到發言／開始票決提醒：同一場同一輪只震動一次，刷新不重複吵；
 * 提醒橫幅在輪到期間一直顯示，標題閃爍到回到頁面或完成動作為止。 */
function updateReminder(votedChoice) {
  var box = $("alertBox");
  var myTurn = boardInfo.phase === "discussing" &&
               boardInfo.mySeatNo !== null && boardInfo.turnSeatNo !== null &&
               Number(boardInfo.turnSeatNo) === Number(boardInfo.mySeatNo) &&
               !boardInfo.myActed;
  var voteTurn = boardInfo.phase === "voting" && boardInfo.iAmSeated && !votedChoice;
  if (!myTurn && !voteTurn) {
    box.hidden = true;
    box.textContent = "";
    stopTitleFlash();
    return;
  }
  var text = myTurn
    ? T("輪到你發言了（第 {n} 輪）：可以發言，或跳過本輪。", { n: boardInfo.round || "" })
    : T("票決開始了：請點上方「表決」分頁投下你的一票。");
  box.hidden = false;
  box.textContent = text;
  var key = [lastMeetingId || store.lastMeetingId || "", boardInfo.phase,
             boardInfo.round || "", boardInfo.turnSeatNo || ""].join(":");
  if (store.lastReminderKey !== key) {
    store.lastReminderKey = key;
    saveStore();
    if (store.reminderEnabled) {
      try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) {}
      startTitleFlash(myTurn ? T("【輪到你發言】議會來賓席") : T("【請投票】議會來賓席"));
    }
  }
}

/* 結論 PDF 在來賓裝置本機產生：工作區存檔連結是相對路徑，外部頁打不開；
 * 用快照裡的結論、票數、黑板與發言在瀏覽器畫布排版成 PDF 直接下載。 */
function conclusionPdfLines(data) {
  var lines = [];
  function para(text, size, bold, before) {
    lines.push({ text: String(text || ""), size: size || 19,
                 bold: !!bold, before: before || 0 });
  }
  para(T("MCP 多子代理議會・結論紀錄"), 16, true, 0);
  para(data.topic, 30, true, 14);
  if (data.announcement) {
    para(T("主席宣布"), 22, true, 28);
    para(data.announcement, 19, false, 6);
  }
  if (data.resultSummary) {
    para(T("會議總結"), 22, true, 28);
    para(data.resultSummary, 19, false, 6);
  }
  if (data.tally) {
    para(T("票決結果"), 22, true, 28);
    Object.keys(data.tally).forEach(function (label) {
      para((data.optionMap && data.optionMap[label] || tallyLabel(label)) + "：" + T("{n} 票", { n: data.tally[label] }), 19, true, 4);
    });
    if (data.tally["棄權"] === undefined) para(T("棄票") + "：" + T("{n} 票", { n: 0 }), 19, true, 4);
  }
  if (data.actionItems && data.actionItems.length) {
    para(T("行動清單"), 22, true, 28);
    data.actionItems.forEach(function (a) {
      para((a.done ? "☑ " : "☐ ") + (a.ownerName || "") + "：" + (a.title || "") +
        (a.dueText ? "（" + a.dueText + "）" : ""), 18, false, 4);
    });
  }
  if (data.agenda && data.agenda.length) {
    para(T("議程"), 22, true, 28);
    data.agenda.forEach(function (item, i) {
      para(T("第 {n} 輪：{item}", { n: i + 1, item: item }), 18, false, 4);
    });
  }
  if (data.compressedBoard) {
    para(T("公開黑板摘要"), 22, true, 28);
    para(data.compressedBoard, 18, false, 6);
  }
  if (data.statements && data.statements.length) {
    para(T("發言紀錄"), 22, true, 28);
    data.statements.forEach(function (st) {
      var round = Number(st.round);
      para((st.name || "") + (round > 0 ? T("（第 {n} 輪）", { n: round }) : T("（開場）")),
           18, true, 18);
      para(st.injectionFlag
        ? T("（沙盒防注入：此發言已作廢扣額度，原文不公開。）")
        : (st._disp || st.content || ""), 18, false, 4);
    });
  }
  para(T("本紀錄由固定來賓頁依議會快照產生；主席裁決不投票。"), 15, false, 30);
  return lines;
}
function wrapPdfLine(ctx, text, size, bold, maxWidth) {
  ctx.font = (bold ? "700 " : "400 ") + size + "px system-ui, 'Noto Sans TC', sans-serif";
  var out = [];
  String(text).split("\\n").forEach(function (paragraph) {
    if (!paragraph.trim()) { out.push(""); return; }
    var current = "";
    Array.from(paragraph).forEach(function (ch) {
      if (current && ctx.measureText(current + ch).width > maxWidth) {
        out.push(current);
        current = ch.trimStart();
      } else {
        current += ch;
      }
    });
    if (current) out.push(current);
  });
  return out;
}
async function buildConclusionPdf(data) {
  var PAGE_W = 827, PAGE_H = 1170, MARGIN = 64;
  var measure = document.createElement("canvas").getContext("2d");
  if (!measure) throw new Error("瀏覽器不支援畫布，無法產生 PDF");
  var wrapped = [];
  conclusionPdfLines(data).forEach(function (line) {
    wrapPdfLine(measure, line.text, line.size, line.bold, PAGE_W - MARGIN * 2)
      .forEach(function (text, i) {
        wrapped.push({ text: text, size: line.size, bold: line.bold,
                       before: i === 0 ? line.before : 0 });
      });
  });
  var pages = [], page = [], y = 72;
  wrapped.forEach(function (line) {
    var h = line.before + line.size * 1.5;
    if (y + h > PAGE_H - 100 && page.length) {
      pages.push(page); page = []; y = 72;
    }
    page.push(line); y += h;
  });
  if (page.length || !pages.length) pages.push(page);
  var images = [];
  for (var pi = 0; pi < pages.length; pi++) {
    var canvas = document.createElement("canvas");
    canvas.width = PAGE_W; canvas.height = PAGE_H;
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, PAGE_W, PAGE_H);
    ctx.textBaseline = "top";
    var cy = 72;
    pages[pi].forEach(function (line) {
      cy += line.before;
      if (line.text) {
        ctx.font = (line.bold ? "700 " : "400 ") + line.size +
          "px system-ui, 'Noto Sans TC', sans-serif";
        ctx.fillStyle = "#16233a";
        ctx.fillText(line.text, MARGIN, cy);
      }
      cy += line.size * 1.5;
    });
    ctx.font = "400 14px system-ui, sans-serif";
    ctx.fillStyle = "#5b6b87";
    var footer = T("MCP 多子代理議會・結論紀錄") + "  " + (pi + 1) + " / " + pages.length;
    ctx.fillText(footer, (PAGE_W - ctx.measureText(footer).width) / 2, PAGE_H - 56);
    var blob = await new Promise(function (resolve) {
      canvas.toBlob(resolve, "image/jpeg", 0.78);
    });
    if (!blob) throw new Error("PDF 頁面產生失敗");
    images.push(new Uint8Array(await blob.arrayBuffer()));
  }
  var enc = new TextEncoder();
  var objects = [];
  var pageObj = function (i) { return 3 + i * 3; };
  var contentObj = function (i) { return 4 + i * 3; };
  var imageObj = function (i) { return 5 + i * 3; };
  objects[1] = enc.encode("<< /Type /Catalog /Pages 2 0 R >>");
  objects[2] = enc.encode("<< /Type /Pages /Kids [" +
    images.map(function (_, i) { return pageObj(i) + " 0 R"; }).join(" ") +
    "] /Count " + images.length + " >>");
  images.forEach(function (img, i) {
    objects[pageObj(i)] = enc.encode(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] " +
      "/Resources << /XObject << /Im" + i + " " + imageObj(i) + " 0 R >> >> " +
      "/Contents " + contentObj(i) + " 0 R >>");
    var stream = "q 595.28 0 0 841.89 0 0 cm /Im" + i + " Do Q";
    objects[contentObj(i)] = enc.encode(
      "<< /Length " + stream.length + " >>\\nstream\\n" + stream + "\\nendstream");
    var head = enc.encode(
      "<< /Type /XObject /Subtype /Image /Width " + PAGE_W +
      " /Height " + PAGE_H + " /ColorSpace /DeviceRGB /BitsPerComponent 8 " +
      "/Filter /DCTDecode /Length " + img.length + " >>\\nstream\\n");
    var tail = enc.encode("\\nendstream");
    var merged = new Uint8Array(head.length + img.length + tail.length);
    merged.set(head, 0);
    merged.set(img, head.length);
    merged.set(tail, head.length + img.length);
    objects[imageObj(i)] = merged;
  });
  var chunks = [], offset = 0, offsets = [0];
  function push(bytes) { chunks.push(bytes); offset += bytes.length; }
  push(enc.encode("%PDF-1.4\\n"));
  for (var n = 1; n < objects.length; n++) {
    if (!objects[n]) continue;
    offsets[n] = offset;
    push(enc.encode(n + " 0 obj\\n"));
    push(objects[n]);
    push(enc.encode("\\nendobj\\n"));
  }
  var xrefAt = offset;
  var xref = "xref\\n0 " + objects.length + "\\n0000000000 65535 f \\n";
  for (var m = 1; m < objects.length; m++) {
    xref += String(offsets[m] || 0).padStart(10, "0") + " 00000 n \\n";
  }
  xref += "trailer\\n<< /Size " + objects.length +
    " /Root 1 0 R >>\\nstartxref\\n" + xrefAt + "\\n%%EOF\\n";
  push(enc.encode(xref));
  return new Blob(chunks, { type: "application/pdf" });
}
async function downloadConclusionPdf(btn) {
  if (!lastConclusionData) return;
  var oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = T("PDF 產生中…");
  try {
    var blob = await buildConclusionPdf(lastConclusionData);
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    var safeTopic = String(lastConclusionData.topic)
      .replace(/[\\/:*?"<>|]/g, "").slice(0, 24) || T("結論");
    a.href = url;
    a.download = "議會結論-" + safeTopic + ".pdf";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    btn.textContent = T("已下載結論 PDF");
  } catch (e) {
    btn.textContent = T("PDF 產生失敗，請再按一次");
  } finally {
    btn.disabled = false;
    setTimeout(function () { btn.textContent = oldText; }, 3000);
  }
}

function safePdfUrl(value) {
  return typeof value === "string" && /^https:\/\//.test(value) ? value : "";
}
function renderConclusion(state, lastConclusion) {
  var section = $("conclusionSection");
  var body = $("conclusionBody");
  body.textContent = "";
  var closed = state && state.phase === "closed";
  var src = closed ? state : lastConclusion;
  var data = src ? {
    topic: localized(src, "topic", src.topic),
    resultSummary: localized(src, "resultSummary", src.resultSummary),
    announcement: localized(src, "announcement", src.announcement),
    voteOptions: src.voteOptions,
    tally: src.tally,
    actionItems: asList(src.actionItems),
    pdfUrl: src.pdfUrl,
    pdfFilename: src.pdfFilename
  } : null;
  if (!data || (!data.resultSummary && !data.announcement && !data.pdfUrl)) {
    conclusionAvailable = false;
    section.hidden = true;
    return;
  }
  conclusionAvailable = true;
  section.hidden = activeTab !== "agenda";
  $("conclusionTitle").textContent = closed ? T("本場結論與 PDF") : T("上一場結論與 PDF");
  $("conclusionSummary").textContent = closed
    ? T("已散會") : T("上一場紀錄");
  if (!closed && data.topic) {
    var topicP = el("p", data.topic);
    topicP.className = "meta";
    body.appendChild(topicP);
  }
  if (data.announcement) body.appendChild(el("p", data.announcement));
  if (data.resultSummary) {
    var summary = el("p", data.resultSummary);
    summary.style.whiteSpace = "pre-wrap";
    body.appendChild(summary);
  }
  var tally = data.tally && typeof data.tally === "object" ? data.tally : null;
  if (tally) {
    Object.keys(tally).forEach(function (label) {
      var line = el("div");
      line.className = "tallyLine";
      line.appendChild(el("span", optionDisplayMap(src)[label] || tallyLabel(label)));
      line.appendChild(el("b", T("{n} 票", { n: tally[label] })));
      body.appendChild(line);
    });
    if (tally["棄權"] === undefined) {
      var abstainLine = el("div");
      abstainLine.className = "tallyLine";
      abstainLine.appendChild(el("span", T("棄票")));
      abstainLine.appendChild(el("b", T("{n} 票", { n: 0 })));
      body.appendChild(abstainLine);
    }
  }
  if (data.actionItems.length) {
    var actHead = el("p", T("行動清單"));
    actHead.className = "voteGroupLabel";
    body.appendChild(actHead);
    data.actionItems.forEach(function (a) {
      var line = el("p", (a.done ? "☑ " : "☐ ") + (a.ownerName || "") +
        "：" + (a.title || "") +
        (a.dueText ? "（" + a.dueText + "）" : ""));
      line.className = "meta";
      if (a.done) line.style.textDecoration = "line-through";
      body.appendChild(line);
    });
  }
  var stmtDisp = closed
    ? localizedList(state, "statements",
        asList(state.statements).map(function (x) { return x.content || ""; }))
    : [];
  lastConclusionData = {
    topic: data.topic || (state && localized(state, "topic", state.topic)) || T("議會結論"),
    announcement: data.announcement || "",
    resultSummary: data.resultSummary || "",
    tally: tally,
    optionMap: optionDisplayMap(src),
    agenda: closed ? localizedList(state, "agenda", asList(state.agenda)) : [],
    compressedBoard: closed ? localized(state, "compressedBoard", state.compressedBoard || "") : "",
    statements: closed ? asList(state.statements).map(function (x, i) {
      var copy = {}; Object.keys(x).forEach(function (k) { copy[k] = x[k]; });
      copy._disp = stmtDisp[i] || x.content || "";
      return copy;
    }) : [],
    seats: closed ? asList(state.seats) : [],
    actionItems: data.actionItems
  };
  var pdfBtn = el("button", T("下載結論 PDF"));
  pdfBtn.type = "button";
  pdfBtn.className = "pdfBtn";
  pdfBtn.addEventListener("click", function () {
    downloadConclusionPdf(pdfBtn);
  });
  body.appendChild(pdfBtn);
  var pdfUrl = safePdfUrl(data.pdfUrl);
  if (pdfUrl) {
    var link = el("a", T("開啟議長存檔 PDF"));
    link.href = pdfUrl;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.className = "meta";
    link.style.marginLeft = "12px";
    body.appendChild(link);
  }
}

function setSeatCollapsed(v) {
  seatCollapsed = v;
  $("seatBody").hidden = v;
  var t = $("seatToggle");
  t.textContent = v ? T("展開") : T("收合");
  t.hidden = !boardInfo.iAmSeated;
}
function alreadySkipped() {
  if (boardInfo.myActed === "skip") return true;
  var ls = store.lastSkip;
  return !!(ls && boardInfo.round && ls.round === boardInfo.round &&
            ls.code === creds().code &&
            (!ls.meetingId || !lastMeetingId ||
             String(ls.meetingId) === String(lastMeetingId)));
}
function updateSkipBtn() {
  var btn = $("skipBtn");
  var hint = $("turnHint");
  var myTurn = boardInfo.mySeatNo !== null &&
               boardInfo.turnSeatNo !== null &&
               Number(boardInfo.turnSeatNo) === Number(boardInfo.mySeatNo);
  if (alreadySkipped()) {
    btn.disabled = true;
    btn.textContent = T("已跳過");
    hint.textContent = T("你已跳過第 {n} 輪，等下一位接續。", { n: boardInfo.round || "" });
    return;
  }
  if (boardInfo.myActed === "spoke") {
    btn.disabled = true;
    btn.textContent = T("已發言");
    hint.textContent = T("你這一輪已經發言，等下一輪再輪到你。");
    return;
  }
  if (!boardInfo.iAmSeated) {
    btn.disabled = true;
    btn.textContent = T("跳過本輪");
    hint.textContent = T("入座後，輪到你就可以發言或跳過本輪。");
    return;
  }
  if (boardInfo.phase !== "discussing") {
    btn.disabled = true;
    btn.textContent = T("跳過本輪");
    hint.textContent = boardInfo.phase === "voting"
      ? T("已進入票決，請點「表決」分頁投票。")
      : T("討論開始後，輪到你就可以發言或跳過本輪。");
    return;
  }
  if (!boardInfo.round) {
    btn.disabled = true;
    btn.textContent = T("跳過本輪");
    hint.textContent = T("看板更新輪次中，稍等幾秒就可以跳過。");
    return;
  }
  btn.disabled = false;
  btn.textContent = skipConfirm ? T("確定跳過？") : T("跳過本輪");
  hint.textContent = myTurn
    ? T("現在輪到你（第 {n} 輪）：可以發言，或跳過本輪。", { n: boardInfo.round })
    : boardInfo.turnName
      ? T("現在輪到 {name}（第 {n} 輪）。先按跳過會排隊。",
          { name: boardInfo.turnName, n: boardInfo.round })
      : T("第 {n} 輪進行中。", { n: boardInfo.round });
}

function renderBoard(data) {
  lastBoardData = data;
  var box = $("board");
  box.textContent = "";
  var state = data.state || {};
  lastMeetingId = data.meetingId || lastMeetingId;
  var topic = pick(state, ["topic", "title", "subject", "theme"]);
  var phase = pick(state, ["phase", "stage", "status"]);
  var round = Number(pick(state, ["round", "currentRound"]));
  boardInfo.phase = phase || null;
  boardInfo.round = round >= 1 && round <= 3 ? round : null;
  boardInfo.turnSeatNo = pick(state, ["turnSeatNo", "nextSeatNo"]);
  boardInfo.turnName = pick(state, ["turnName", "nextName"]) || null;
  if (topic) {
    var topicLine = el("p", localized(state, "topic", topic));
    topicLine.className = "topicLine";
    box.appendChild(topicLine);
  }
  if (phase) {
    var phaseP = el("p");
    var chip = el("span", PHASE_LABELS[phase] ? T(PHASE_LABELS[phase]) : phase);
    chip.className = "phaseChip";
    phaseP.appendChild(chip);
    var phaseRest = "";
    if (boardInfo.round && phase === "discussing") {
      phaseRest += " " + T("第 {n} 輪", { n: boardInfo.round });
    }
    if (boardInfo.turnName && phase === "discussing") {
      phaseRest += T("・現在輪到 {name}", { name: boardInfo.turnName });
    }
    if (phaseRest) phaseP.appendChild(document.createTextNode(phaseRest));
    box.appendChild(phaseP);
    $("boardSummary").textContent =
      (PHASE_LABELS[phase] ? T(PHASE_LABELS[phase]) : phase) +
      (boardInfo.round && phase === "discussing"
        ? "・" + T("第 {n} 輪", { n: boardInfo.round }) : "");
    $("speakSummary").textContent = phase === "discussing"
      ? (boardInfo.turnName ? T("現在輪到 {name}", { name: boardInfo.turnName }) : T("討論中"))
      : phase === "voting" ? T("已進入表決")
      : phase === "closed" ? T("已散會") : T("等討論開始");
  }
  if (!topic && !phase && !data.state) {
    box.appendChild(el("p", T("議會尚未開始，請稍候。")));
  }

  var myName = creds().name || store.name;
  var seats = asList(pick(state, ["seats", "participants", "members"]));
  if (seats.length) {
    var ul = el("ul");
    ul.className = "seatChips";
    var iAmSeated = false;
    boardInfo.mySeatNo = null;
    seats.forEach(function (s) {
      var name = typeof s === "string" ? s : pick(s, ["name", "actorName", "displayName"]) || "";
      var no = typeof s === "object" ? pick(s, ["seatNo", "seat", "no", "number"]) : undefined;
      var role = typeof s === "object" ? pick(s, ["role", "title"]) : undefined;
      var type = typeof s === "object" ? pick(s, ["type", "actorType"]) : undefined;
      var actorName = typeof s === "object" && type === "guest"
        ? pick(s, ["actorName", "displayName", "name"]) : undefined;
      var info = roleInfo("", role, type, actorName, name);
      /* 舊快照席次全是來賓；新快照只認 type=guest 是自己，
       * 避免名字跟 AI／議長相同就誤認席次。 */
      var mine = !!myName && name === myName &&
                 (!type || type === "guest");
      if (mine) {
        iAmSeated = true;
        if (no !== undefined) boardInfo.mySeatNo = Number(no);
      }
      var suffix = info.key === "guest" ? T("・來賓")
        : AI_ROLES.indexOf(info.key) >= 0 ? "・AI" : "";
      var line = (no !== undefined && no !== null
                   ? T("{n} 號 ", { n: no }) : "") +
                 info.label + suffix + (mine ? T("（你）") : "");
      if (line.trim()) {
        var li = el("li", line);
        li.className = "seatChip role-" + info.key + (mine ? " mine" : "");
        li.style.setProperty("--role", info.color);
        ul.appendChild(li);
      }
    });
    box.appendChild(ul);
    box.appendChild(roleLegend());
    boardInfo.iAmSeated = iAmSeated;
    if (iAmSeated && store.seatedCode !== creds().code) {
      store.seatedCode = creds().code;
      saveStore();
    }
    /* 入座後收折入座區，只留一行摘要；使用者手動展開後不自動再收，
     * 正在入座區打字時也不收，避免打斷輸入。 */
    $("seatSummary").textContent = iAmSeated
      ? T("已入座：{name}", { name: myName }) +
        (boardInfo.mySeatNo !== null ? T("・{n} 號", { n: boardInfo.mySeatNo }) : "")
      : "";
    if (iAmSeated && !seatTouched && !seatCollapsed &&
        !$("seatBody").contains(document.activeElement)) {
      setSeatCollapsed(true);
    } else {
      setSeatCollapsed(seatCollapsed && iAmSeated);
    }
  }

  var agenda = asList(state.agenda).filter(function (x) {
    return typeof x === "string" && x.trim();
  });
  if (agenda.length) {
    var agendaTitle = el("p", T("議程"));
    agendaTitle.className = "meta";
    box.appendChild(agendaTitle);
    var agendaList = el("ol");
    agendaList.className = "agendaList";
    localizedList(state, "agenda", agenda).forEach(function (item) { agendaList.appendChild(el("li", item)); });
    box.appendChild(agendaList);
  }
  if (typeof state.compressedBoard === "string" && state.compressedBoard.trim()) {
    var details = el("details");
    details.className = "boardDetails";
    details.appendChild(el("summary", T("公開黑板（主席摘要）")));
    var boardText = el("p", localized(state, "compressedBoard", state.compressedBoard));
    boardText.style.whiteSpace = "pre-wrap";
    details.appendChild(boardText);
    box.appendChild(details);
  }
  if (!seats.length) {
    boardInfo.iAmSeated = false;
    boardInfo.mySeatNo = null;
  }

  var stmts = asList(pick(state, ["statements", "speeches", "messages"]));
  var stmtTexts = localizedList(state, "statements",
    stmts.map(function (x) { return String(pick(x, ["content", "text", "statement"]) || ""); }));
  stmts.forEach(function (x, i) { x._disp = stmtTexts[i]; });
  if (!stmts.length) {
    stmts = asList(data.entries)
      .filter(function (e) { return e.kind === "statement" || e.kind === "skip"; })
      .map(function (e) {
        return { name: e.actorName, content: e.content, kind: e.kind };
      });
  }
  boardInfo.myActed = null;
  /* 紀錄獨立成第 3 區、限高內捲：重畫前記住捲動位置，
   * 貼著底部就跟著最新發言，往上翻舊紀錄不被搶走。 */
  var recordBox = $("recordBox");
  var recordWrap = $("recordWrap");
  var wasNearBottom = recordWrap.scrollHeight - recordWrap.scrollTop -
                      recordWrap.clientHeight < 80;
  var prevScrollTop = recordWrap.scrollTop;
  recordBox.textContent = "";
  $("recordSummary").textContent = stmts.length
    ? T("共 {n} 則・舊輪次收折", { n: stmts.length }) +
      (boardInfo.round
        ? T("・第 {n} 輪展開", { n: boardInfo.round }) : "")
    : T("尚無發言");
  if (!stmts.length) {
    var emptyP = el("p", T("尚無發言。"));
    emptyP.className = "meta";
    recordBox.appendChild(emptyP);
  }
  if (stmts.length) {
    /* 依輪次分組、每輪一個色塊，多輪對話一眼分得清楚。 */
    var groups = {};
    var groupOrder = [];
    stmts.forEach(function (s) {
      var r = Number(pick(s, ["round"]));
      var key = r >= 1 && r <= 3 ? r : 0;
      if (!groups[key]) { groups[key] = []; groupOrder.push(key); }
      groups[key].push(s);
      var sName = String(pick(s, ["name", "actorName", "speaker"]) || "");
      if (myName && sName === myName && boardInfo.round && key === boardInfo.round) {
        boardInfo.myActed = s.kind === "skip" ? "skip" : "spoke";
      }
    });
    groupOrder.sort(function (a, b) { return a - b; });
    groupOrder.forEach(function (key) {
      var group = el("div");
      group.className = "roundGroup";
      group.style.setProperty("--rc",
        ROUND_COLORS[(key > 0 ? key - 1 : 0) % ROUND_COLORS.length]);
      var label = key > 0 ? T("第 {n} 輪", { n: key }) : T("主席開場");
      var stateKey = String(lastMeetingId || "") + ":" + key;
      var isCurrent = boardInfo.round !== null && key === boardInfo.round;
      var open = roundOpenState[stateKey] !== undefined
        ? roundOpenState[stateKey]
        : isCurrent || (key === 0 && phase === "locked");
      var head = el("button");
      head.type = "button";
      head.className = "roundToggle";
      head.setAttribute("aria-expanded", open ? "true" : "false");
      head.setAttribute("aria-label", T("{label}發言紀錄{action}", { label: label, action: open ? T("收合") : T("展開") }));
      head.appendChild(el("span", label +
        (isCurrent && phase === "discussing" ? T("・進行中") : "") +
        T("・共 {n} 則", { n: groups[key].length })));
      head.appendChild(el("span", open ? T("收合") : T("展開")));
      head.addEventListener("click", function () {
        roundOpenState[stateKey] = !open;
        renderBoard(data);
      });
      group.appendChild(head);
      if (open) {
        groups[key].forEach(function (s) {
          var info = roleInfo(s.kind, pick(s, ["role"]),
                              pick(s, ["type", "actorType"]),
                              pick(s, ["actorName"]),
                              pick(s, ["name", "speaker"]));
          var p = el("article");
          p.className = "stmt role-" + info.key +
                        (s.kind === "skip" ? " skipStmt" : "");
          p.style.setProperty("--role", info.color);
          var tag = el("span", info.label +
            (info.key === "guest" ? T("・來賓") :
             AI_ROLES.indexOf(info.key) >= 0 ? "・AI" : "") +
            (s.injectionFlag ? "・" + T("注入作廢") : ""));
          tag.className = "speakerTag";
          p.appendChild(tag);
          var text = el("span", s.injectionFlag
            ? T("（沙盒防注入：此發言已作廢扣額度，原文不公開。）")
            : (s._disp || String(pick(s, ["content", "text", "statement"]) || "")));
          text.className = "stmtText";
          p.appendChild(text);
          group.appendChild(p);
        });
      }
      recordBox.appendChild(group);
    });
    recordWrap.scrollTop = wasNearBottom
      ? recordWrap.scrollHeight : prevScrollTop;
  }
  updateSkipBtn();

  var opts = voteOptions(state).filter(function (o) { return o.label !== "棄權"; });
  var tally = pick(state, ["tally", "voteCounts", "results"]);
  var abstainCount = 0;
  if (tally && typeof tally === "object" && !Array.isArray(tally)) {
    abstainCount = tally["棄權"] !== undefined ? tally["棄權"] : 0;
    opts = opts.map(function (o) {
      return { label: o.label, count: tally[o.label] !== undefined ? tally[o.label] : o.count };
    });
    if (!opts.length) {
      opts = Object.keys(tally).filter(function (k) { return k !== "棄權"; })
        .map(function (k) { return { label: k, count: tally[k] }; });
    }
  }
  /* 票數併入表決區，跟選項放一起，不再埋在看板裡；棄票一律計入顯示，
   * 就算快照 tally 還沒帶棄權、或目前 0 票，也固定列一行。 */
  var tallyBox = $("tallyBox");
  tallyBox.textContent = "";
  if (opts.some(function (o) { return o.count !== null && o.count !== undefined; })) {
    var optMap = optionDisplayMap(state);
    opts.forEach(function (o) {
      var line = el("div");
      line.className = "tallyLine";
      line.appendChild(el("span", optMap[o.label] || o.label));
      line.appendChild(el("b", T("{n} 票", { n: o.count == null ? 0 : o.count })));
      tallyBox.appendChild(line);
    });
    var abstainLine = el("div");
    abstainLine.className = "tallyLine";
    abstainLine.appendChild(el("span", T("棄票")));
    abstainLine.appendChild(el("b", T("{n} 票", { n: abstainCount })));
    tallyBox.appendChild(abstainLine);
  }
  /* 混合模式立場段票數＋條件清單，跟主控視角同一份快照同步顯示。 */
  var stanceTally = state && state.stanceTally;
  if (stanceTally && typeof stanceTally === "object") {
    var stHead = el("p", T("立場段票數")); stHead.className = "voteGroupLabel";
    tallyBox.appendChild(stHead);
    ["認同", "反對", "條件式認同", "棄權"].forEach(function (label) {
      var line = el("div"); line.className = "tallyLine";
      line.appendChild(el("span", tallyLabel(label)));
      line.appendChild(el("b", T("{n} 票", { n: stanceTally[label] || 0 })));
      tallyBox.appendChild(line);
    });
  }
  var condList = asList(state && state.conditions);
  if (condList.length) {
    var condHead = el("p", T("條件清單（成立才算共識）"));
    condHead.className = "voteGroupLabel";
    tallyBox.appendChild(condHead);
    condList.forEach(function (c) {
      var line = el("p", (c.name || "") + "：" + (c.condition || ""));
      line.className = "meta";
      tallyBox.appendChild(line);
    });
  }
  /* 模式標籤同步顯示：參與者只看得到已鎖定模式，不能確認或更改。 */
  var modeLine = $("modeLine");
  if (modeLine) {
    var mode = state && state.decisionMode;
    modeLine.textContent = mode === "planning" ? T("規劃模式（多數決選方案）・已鎖定")
      : mode === "issue" ? T("議題模式（認同／反對／條件式認同）・已鎖定")
      : mode === "mixed" ? T("混合模式（方案＋立場兩段表決）・已鎖定")
      : T("決策模式等主控確認鎖定，參與者不能改。");
  }

  var vb = $("voteBox");
  var voted = store.lastVote && lastMeetingId &&
              String(store.lastVote.meetingId) === String(lastMeetingId)
              ? store.lastVote.choice : null;
  var voteLive = phase === "voting" && !voted;
  $("voteSection").classList.toggle("voteLive", voteLive);
  $("voteSection").classList.toggle("compact", !voteLive && phase !== "closed");
  $("voteSection").classList.toggle("settled", phase === "closed");
  var optMap2 = optionDisplayMap(state);
  $("voteSummary").textContent = voted
    ? (voted === "棄權" ? T("你已棄票")
       : T("你已投票：{choice}", { choice: optMap2[voted] || voted }))
    : phase === "voting" ? T("票決中・請投票")
    : phase === "closed" ? T("已散會・表決結束")
    : phase === "discussing" ? T("討論中・表決還沒開始")
    : T("尚未開始");
  /* 清單勾選表決（參與者視角：只能入座、發言、表決）：
   * 選項勾一個、棄票獨立一格、混合模式立場段另勾、條件式展開條件欄必填。
   * 輪詢重畫用簽名擋住，勾選與條件草稿不被 2 秒輪詢洗掉。 */
  var decisionMode = state && state.decisionMode;
  var sig = [phase, voted || "", decisionMode || "",
             opts.map(function (o) { return o.label; }).join(","),
             lang].join("|");
  if (sig !== voteRenderSig) {
    voteRenderSig = sig;
    vb.textContent = "";
    if (voted) {
      var done = el("p", voted === "棄權" ? T("你已棄票")
        : T("你已投票：{choice}", { choice: optMap2[voted] || voted }));
      done.className = "meta";
      vb.appendChild(done);
    } else if (phase === "closed") {
      var closedHint = el("p", T("這場已散會，表決結束。"));
      closedHint.className = "meta";
      vb.appendChild(closedHint);
    } else if (!opts.length) {
      var hint = el("p", T("投票開始後，選項會出現在這裡。")); hint.className = "meta";
      vb.appendChild(hint);
    } else {
      var rerender = function () { voteRenderSig = ""; renderBoard(lastBoardData); };
      var checkItem = function (label, display, checked, onPick, extraClass) {
        var item = el("label");
        item.className = "checkItem" + (checked ? " checked" : "") +
          (extraClass ? " " + extraClass : "");
        var box = document.createElement("input");
        box.type = "checkbox";
        box.checked = !!checked;
        box.setAttribute("aria-label", display);
        box.addEventListener("change", function () { onPick(box.checked); });
        item.appendChild(box);
        item.appendChild(el("span", display));
        return item;
      };
      var mainLabel = el("p", decisionMode === "mixed"
        ? T("方案段（勾一個）") : T("勾一個"));
      mainLabel.className = "voteGroupLabel";
      vb.appendChild(mainLabel);
      opts.forEach(function (o) {
        vb.appendChild(checkItem(o.label, optMap2[o.label] || o.label,
          !voteAbstain && votePick === o.label,
          function () { voteAbstain = false; votePick = o.label; rerender(); }));
      });
      if (decisionMode === "mixed" && !voteAbstain) {
        var stanceLabel = el("p", T("立場段（勾一個）"));
        stanceLabel.className = "voteGroupLabel";
        vb.appendChild(stanceLabel);
        ["認同", "反對", "條件式認同"].forEach(function (label) {
          vb.appendChild(checkItem(label, T(label) === label ? label : T(label),
            voteStancePick === label,
            function () { voteStancePick = label; rerender(); }));
        });
      }
      var conditional = !voteAbstain &&
        ((decisionMode === "issue" && votePick === "條件式認同") ||
         (decisionMode === "mixed" && voteStancePick === "條件式認同"));
      if (conditional) {
        var condLabel = el("label", T("條件（必填）"));
        condLabel.className = "voteGroupLabel";
        condLabel.setAttribute("for", "voteCondition");
        vb.appendChild(condLabel);
        var condBox = document.createElement("textarea");
        condBox.id = "voteCondition";
        condBox.rows = 2;
        condBox.maxLength = 300;
        condBox.placeholder = T("寫明條件，條件成立才算共識");
        condBox.value = voteConditionDraft;
        condBox.addEventListener("input", function () {
          voteConditionDraft = condBox.value;
        });
        vb.appendChild(condBox);
      }
      /* 棄票獨立一格：不選任何選項也算一票、計入票數，送出 choice=棄權。 */
      vb.appendChild(checkItem("棄權", T("棄票（獨立一格，不選任何選項）"),
        voteAbstain,
        function (checked) { voteAbstain = checked; rerender(); },
        "abstainItem"));
      var submitBtn = el("button", T("送出我的一票"));
      submitBtn.type = "button";
      submitBtn.className = "primary";
      submitBtn.addEventListener("click", async function () {
        if (!voteAbstain && !votePick) {
          setMsg("voteMsg", T("請先勾選一個選項，或勾棄票。"), true);
          return;
        }
        if (!voteAbstain && decisionMode === "mixed" && !voteStancePick) {
          setMsg("voteMsg", T("混合模式兩段都要勾，或勾棄票。"), true);
          return;
        }
        if (conditional && !voteConditionDraft.trim()) {
          setMsg("voteMsg", T("勾了條件式認同必須寫明條件，沒寫不能送出。"), true);
          return;
        }
        submitBtn.disabled = true;
        setMsg("voteMsg", T("送出中…"));
        try {
          var choice = voteAbstain ? "棄權" : votePick;
          await sendQueued("vote", {
            choice: choice,
            stance: voteAbstain ? "" : (voteStancePick || ""),
            condition: voteAbstain ? "" : voteConditionDraft.trim()
          });
          store.lastVote = { meetingId: lastMeetingId, choice: choice };
          saveStore();
          setMsg("voteMsg", choice === "棄權" ? T("已棄票，計入票數。")
            : T("已投票：{choice}", { choice: optMap2[choice] || choice }));
          voteRenderSig = "";
          refreshBoard();
        } catch (e) {
          submitBtn.disabled = false;
          setMsg("voteMsg", e.message, true);
        }
      });
      vb.appendChild(submitBtn);
    }
  }
  renderConclusion(state, data.lastConclusion || null);
  updateReminder(voted);
  maybeAutoTab(phase, voted);
}

async function refreshBoard() {
  if (refreshing) return;
  refreshing = true;
  try {
    var previewResp = await fetch("/preview");
    var preview = await previewResp.json().catch(function () { return {}; });
    if (previewResp.ok && preview.ok) renderPreview(preview);
    var c = creds();
    if (!c.code) {
      setSyncStatus(syncStatusText());
      return;
    }
    flushOutbox();
    var boardUrl = "/board?code=" + encodeURIComponent(c.code) +
      (lastBoardVersion ? "&v=" + encodeURIComponent(lastBoardVersion) : "");
    var resp = await fetch(boardUrl);
    var data = await resp.json().catch(function () { return {}; });
    if (resp.ok && data.ok) {
      lastSyncOkAt = Date.now();
      if (data.syncSeenAt || data.updatedAt) {
        lastBoardUpdatedAt = data.syncSeenAt || data.updatedAt;
      }
      if (data.version) lastBoardVersion = data.version;
      if (!data.unchanged) {
        noteMeetingId(data.meetingId, c.code);
        renderBoard(data);
      }
      setSyncStatus(syncStatusText());
    } else if (resp.status === 403) {
      lastBoardVersion = "";
      setSyncStatus(T("邀請碼不正確或已換新碼・主題預覽仍會更新"));
      setMsg("seatMsg", T("邀請碼不正確或已換新碼。若是同一場，輸入新碼按「入座」認回原席次；若已換新場次，請用新邀請碼。"), true);
    }
  } catch (e) {
    setSyncStatus(T("連線中斷，自動重試中・席次與草稿保留在這台裝置"));
  } finally {
    refreshing = false;
    schedulePoll();
  }
}
function nextPollDelay() {
  if (document.hidden) return POLL_HIDDEN_MS;
  if (boardInfo.phase === "discussing" || boardInfo.phase === "voting") {
    return POLL_ACTIVE_MS;
  }
  return POLL_IDLE_MS;
}
function schedulePoll() {
  if (!polling) return;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(refreshBoard, nextPollDelay());
}
function startPolling() {
  if (polling) {
    refreshBoard();
    return;
  }
  polling = true;
  refreshBoard();
}
document.addEventListener("visibilitychange", function () {
  if (!document.hidden) {
    stopTitleFlash();
    startPolling();
  } else {
    schedulePoll();
  }
});
window.addEventListener("online", function () { startPolling(); });
window.addEventListener("focus", function () { stopTitleFlash(); });

/* 發言輸入狀態：字數、草稿保留提示、自動長高、送出鈕可用狀態。
 * 草稿每次輸入就存 localStorage，刷新／切換畫面／斷線都不丟；
 * 只有送出成功或使用者按重置才清。 */
var SPEECH_MAX = 4000;
var speechSending = false;
function updateSpeechUI() {
  var box = $("speech");
  var count = box.value.length;
  var countEl = $("speechCount");
  countEl.textContent = T("{n} / 4,000 字",
      { n: count.toLocaleString(lang === "en" ? "en-US" : "zh-TW") }) +
    (count >= SPEECH_MAX ? T("・已達上限") :
     count >= 3600 ? T("・還可輸入 {n} 字", { n: SPEECH_MAX - count }) : "");
  countEl.className = "speechCount" +
    (count >= SPEECH_MAX ? " atLimit" : count >= 3600 ? " nearLimit" : "");
  $("draftStatus").textContent = speechSending ? T("送出中，草稿先保留")
    : count ? T("草稿已自動保留") : T("尚未輸入");
  $("speakBtn").disabled = speechSending || !box.value.trim();
  $("speakBtn").textContent = speechSending ? T("送出中…") : T("送出發言");
  /* 內容變多就長高，到上限改框內捲動，不把送出列推到看不見。 */
  box.style.height = "auto";
  box.style.height = Math.min(box.scrollHeight, window.innerHeight * 0.46) + "px";
}
/* 鍵盤高度：visualViewport 變矮多少，送出列就抬高多少，
 * 固定在鍵盤上方；沒有 visualViewport 的瀏覽器靠 interactive-widget。 */
function updateKeyboardInset() {
  var vv = window.visualViewport;
  var inset = vv
    ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
    : 0;
  document.documentElement.style.setProperty(
    "--keyboard-inset", Math.round(inset) + "px");
}
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", updateKeyboardInset);
  window.visualViewport.addEventListener("scroll", updateKeyboardInset);
}
window.addEventListener("resize", updateKeyboardInset);
updateKeyboardInset();
var typingOffTimer = null;
$("speech").addEventListener("focus", function () {
  if (typingOffTimer) clearTimeout(typingOffTimer);
  document.body.classList.add("typing");
  updateKeyboardInset();
  /* 等鍵盤彈出後把輸入框捲到看得見的位置，送出列固定在鍵盤上方。 */
  setTimeout(function () {
    updateKeyboardInset();
    $("speech").scrollIntoView({ block: "center", behavior: "smooth" });
  }, 320);
});
$("speech").addEventListener("blur", function () {
  /* 延遲收起固定送出列，避免手指正要按送出時版面先跳走。 */
  if (typingOffTimer) clearTimeout(typingOffTimer);
  typingOffTimer = setTimeout(function () {
    document.body.classList.remove("typing");
  }, 350);
});
$("speakActions").addEventListener("pointerdown", function () {
  if (typingOffTimer) clearTimeout(typingOffTimer);
  document.body.classList.add("typing");
});

async function doSeat(auto) {
  var c = creds();
  if (!c.name) {
    setMsg("seatMsg", inviteLinkCode
      ? T("邀請碼已自動填入，填上你的名字按「入座」就好。")
      : T("請先填寫你的名字。"), true);
    $("name").focus();
    return;
  }
  if (!c.code) {
    setMsg("seatMsg", T("請先填寫邀請碼。"), true);
    $("code").focus();
    return;
  }
  setMsg("seatMsg", auto ? T("一鍵入座中…") : T("入座中…"));
  try {
    await seatEntry(c);
    store.name = c.name; store.code = c.code; store.seatedCode = c.code;
    saveStore();
    boardInfo.iAmSeated = true;
    $("seatSummary").textContent = T("已入座：{name}", { name: c.name });
    if (!seatTouched) setSeatCollapsed(true);
    setMsg("seatMsg", T("已入座，座位號由議會安排。刷新或斷線重連會自動認回這一席。"));
    setActiveTab("agenda");
    startPolling(); refreshBoard();
  } catch (e) { setMsg("seatMsg", e.message, true); }
}
$("seatBtn").addEventListener("click", function () { doSeat(false); });
$("speakBtn").addEventListener("click", async function () {
  var text = $("speech").value.trim();
  if (!text || speechSending) {
    if (!text) setMsg("speakMsg", T("請先寫下想說的話"), true);
    return;
  }
  speechSending = true;
  updateSpeechUI();
  setMsg("speakMsg", T("送出中…"));
  try {
    await sendQueued("statement", { content: text });
    $("speech").value = "";
    store.draft = ""; saveStore();
    setMsg("speakMsg", T("發言已送出。"));
    startPolling(); refreshBoard();
  } catch (e) {
    /* 送出失敗不清空：草稿留著，outbox 也留著，恢復後自動補送。 */
    store.draft = $("speech").value; saveStore();
    setMsg("speakMsg", e.message + T("（草稿已保留，連線恢復自動補送，不重複）"), true);
  } finally {
    speechSending = false;
    updateSpeechUI();
  }
});

/* 跳過本輪發言：兩段確認避免誤按。dedupeKey 由邀請碼＋身分＋場次＋
 * 輪次雜湊決定，重按、刷新補送都是同一筆，雜湊去重不重複跳過；
 * 還沒輪到先排隊，輪到自動跳過、心跳接續下一位。草稿保留到下一輪。 */
$("skipBtn").addEventListener("click", async function () {
  if ($("skipBtn").disabled || !boardInfo.round) return;
  if (!skipConfirm) {
    skipConfirm = true;
    updateSkipBtn();
    setMsg("skipMsg", T("再按一次確定跳過：這一輪不能再發言，草稿保留到下一輪。"));
    if (skipConfirmTimer) clearTimeout(skipConfirmTimer);
    skipConfirmTimer = setTimeout(function () {
      skipConfirm = false;
      updateSkipBtn();
      setMsg("skipMsg", "");
    }, 5000);
    return;
  }
  skipConfirm = false;
  if (skipConfirmTimer) clearTimeout(skipConfirmTimer);
  var round = boardInfo.round;
  var c = creds();
  setMsg("skipMsg", T("送出跳過中…"));
  $("skipBtn").disabled = true;
  try {
    var key = "skip-" +
      (await sha256Hex(c.code + ":" + store.guestKey + ":" +
                       (lastMeetingId || "") + ":" + round)).slice(0, 48);
    await sendQueued("skip", { choice: String(round) }, key);
    store.lastSkip = { meetingId: lastMeetingId, round: round, code: c.code };
    saveStore();
    setMsg("skipMsg", T("已送出跳過第 {n} 輪：輪到你自動跳過，下一位接續。重按或刷新不會重複。", { n: round }));
    updateSkipBtn();
    startPolling(); refreshBoard();
  } catch (e) {
    var queued = store.outbox.some(function (x) { return x.kind === "skip"; });
    if (queued) {
      store.lastSkip = { meetingId: lastMeetingId, round: round, code: c.code };
      saveStore();
      setMsg("skipMsg", T("連線不穩，跳過已存本機，恢復後自動補送，不會重複跳過。"), true);
    } else {
      setMsg("skipMsg", e.message, true);
    }
    updateSkipBtn();
  }
});

/* 入座區收折：入座後自動收起只留摘要，隨時可展開改名字或邀請碼。 */
$("seatToggle").addEventListener("click", function () {
  seatTouched = true;
  setSeatCollapsed(!seatCollapsed);
});

/* 發言紀錄收折：手動收合／展開後，進票決不再自動改。 */
$("recordToggle").addEventListener("click", function () {
  recordTouched = true;
  setRecordCollapsed(!recordCollapsed);
  if (!recordCollapsed) {
    var wrap = $("recordWrap");
    wrap.scrollTop = wrap.scrollHeight;
  }
});

function renderReminderToggle() {
  var btn = $("reminderToggle");
  btn.textContent = store.reminderEnabled ? T("提醒：開") : T("提醒：關");
  btn.setAttribute("aria-pressed", store.reminderEnabled ? "true" : "false");
}
$("reminderToggle").addEventListener("click", function () {
  store.reminderEnabled = !store.reminderEnabled;
  saveStore();
  renderReminderToggle();
  if (!store.reminderEnabled) stopTitleFlash();
  setMsg("speakMsg", store.reminderEnabled
    ? T("提醒已開：輪到你或開始票決時震動並閃爍標題。")
    : T("提醒已關：只顯示頁面上的輪到提示。"));
});

/* 重置只清表單（發言草稿與訊息），不清身分與席次：
 * 名字／邀請碼從本機身分還原，席次照舊。 */
$("resetBtn").addEventListener("click", function () {
  $("speech").value = "";
  store.draft = "";
  updateSpeechUI();
  $("name").value = store.name || "";
  $("code").value = store.code || "";
  saveStore();
  seatTouched = true;
  setSeatCollapsed(false);
  setMsg("speakMsg", "");
  setMsg("skipMsg", "");
  setMsg("voteMsg", "");
  setMsg("seatMsg", store.seatedCode
    ? T("表單已重置，席次保留——你還是原來那一席。")
    : T("表單已重置。"));
  if (store.code) { startPolling(); refreshBoard(); }
});

/* 打字即存本機：刷新不丟名字、邀請碼與發言草稿。 */
$("name").addEventListener("input", function () { store.name = $("name").value; saveStore(); });
$("code").addEventListener("input", function () {
  store.code = $("code").value;
  lastBoardVersion = "";
  saveStore();
});
$("speech").addEventListener("input", function () {
  store.draft = $("speech").value;
  saveStore();
  updateSpeechUI();
});

/* 中英／明暗切換：切換後立刻重畫看板（內容譯文跟著換），選擇存本機。 */
function effectiveTheme() {
  var saved = null;
  try { saved = localStorage.getItem("council-guest-theme"); } catch (e) {}
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function applyTheme() {
  var saved = null;
  try { saved = localStorage.getItem("council-guest-theme"); } catch (e) {}
  if (saved === "light" || saved === "dark") {
    document.documentElement.setAttribute("data-theme", saved);
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
  var dark = effectiveTheme() === "dark";
  $("themeIcon").textContent = dark ? "☀" : "☾";
  $("themeBtn").setAttribute("aria-pressed", dark ? "true" : "false");
}
$("themeBtn").addEventListener("click", function () {
  var next = effectiveTheme() === "dark" ? "light" : "dark";
  try { localStorage.setItem("council-guest-theme", next); } catch (e) {}
  applyTheme();
});
$("langBtn").addEventListener("click", function () {
  lang = lang === "en" ? "zh" : "en";
  try { localStorage.setItem("council-guest-lang", lang); } catch (e) {}
  applyI18n();
  renderReminderToggle();
  updateSpeechUI();
  lastBoardVersion = "";
  lastPreviewSignature = "";
  refreshBoard();
});

/* 開頁還原：先讀主題預覽（不用邀請碼），再填回名字／邀請碼／草稿。
 * 一鍵連結帶碼且已有名字就自動入座；沒名字只填碼、等填名字。
 * 先前已入座且邀請碼相同就自動認回原席次（同一筆雜湊去重）。 */
(function restore() {
  applyTheme();
  applyI18n();
  if (store.name) $("name").value = store.name;
  if (store.code) $("code").value = store.code;
  if (store.draft) $("speech").value = store.draft;
  updateSpeechUI();
  renderReminderToggle();
  setActiveTab(TAB_IDS.indexOf(store.activeTab) >= 0 ? store.activeTab
    : (store.seatedCode && store.seatedCode === store.code ? "agenda" : "seat"));
  startPolling();
  flushOutbox();
  var c = creds();
  if (inviteLinkCode && c.code === inviteLinkCode) {
    if (c.name) {
      setMsg("seatMsg", T("邀請碼已自動填入，正在一鍵入座…"));
      doSeat(true);
    } else {
      setMsg("seatMsg", T("邀請碼已自動填入，填上你的名字按「入座」就好。"));
      $("name").focus();
    }
    return;
  }
  if (c.name && c.code && store.seatedCode && store.seatedCode === c.code) {
    boardInfo.iAmSeated = true;
    $("seatSummary").textContent = T("已入座：{name}", { name: c.name });
    if (!seatTouched) setSeatCollapsed(true);
    setMsg("seatMsg", T("已認回你的身分，正在確認原席次…"));
    seatEntry(c).then(function () {
      setMsg("seatMsg", T("已認回原席次，刷新不會被踢掉。"));
      refreshBoard();
    }).catch(function () {
      setMsg("seatMsg", T("連線不穩，席次保留在議會，恢復後自動認回。"), true);
    });
  }
})();
</script>
</body>
</html>`;

function handleGuestPage() {
  return new Response(GUEST_PAGE, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-length": String(new TextEncoder().encode(GUEST_PAGE).length),
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
    },
  });
}

export async function handleRequest(request, env) {
  const { pathname } = new URL(request.url);
  const route = `${request.method} ${pathname}`;
  switch (route) {
    case "GET /": return handleGuestPage();
    case "GET /preview": return handlePreview(request, env);
    case "POST /entry": return handleEntry(request, env);
    case "GET /board": return handleBoard(request, env);
    case "GET /pull": return handlePull(request, env);
    case "POST /ack": return handleAck(request, env);
    case "POST /state": return handleState(request, env);
    case "POST /config": return handleConfig(request, env);
    case "GET /health": return handleHealth(request, env);
    default:
      if (["/", "/preview", "/entry", "/board", "/pull", "/ack", "/state", "/config", "/health"]
        .includes(pathname)) {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      return jsonResponse({ ok: false, error: "not found" }, 404);
  }
}

export default {
  fetch: handleRequest,
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanupAcked(env));
  },
};
