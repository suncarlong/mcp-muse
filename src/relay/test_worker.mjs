// Unit tests for worker.js against a real SQLite DB (node:sqlite)
// behind a minimal D1 shim, using the production schema.sql.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import assert from "node:assert";
import { handleRequest } from "./worker.js";

const schema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const DB = {
    prepare(sql) {
      return {
        _params: [],
        bind(...p) { this._params = p; return this; },
        async run() {
          const info = db.prepare(sql).run(...this._params);
          return { meta: { changes: Number(info.changes) } };
        },
        async first() {
          return db.prepare(sql).get(...this._params) ?? null;
        },
        async all() {
          return { results: db.prepare(sql).all(...this._params) };
        },
      };
    },
  };
  return { DB, POLL_TOKEN: "test-poll-token-0123456789abcdef" };
}

const req = (method, path, body, headers = {}) =>
  new Request("https://council-relay.test" + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const auth = (env) => ({ authorization: `Bearer ${env.POLL_TOKEN}` });

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const env = makeEnv();

await check("guest page serves zh page", async () => {
  const r = await handleRequest(req("GET", "/"), env);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /議會來賓席/);
  assert.match(html, /crypto\.randomUUID/);
  assert.match(html, /POLL_ACTIVE_MS = 2000/); // 2s active polling
  assert.match(html, /本場主題預覽/);
  assert.match(html, /入座三步驟/);
});

await check("guest page inline script parses (no template escape breakage)", async () => {
  const html = await (await handleRequest(req("GET", "/"), env)).text();
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  // Parse only; do not execute. Catches \n etc. eaten by the outer
  // template literal, which would silently kill the whole guest page.
  new Function(script);
});

await check("entry before config is fail-closed 403, nothing stored", async () => {
  const r = await handleRequest(req("POST", "/entry", {
    dedupeKey: "key-before-config", kind: "seat",
    actorName: "小明", inviteCode: "anything",
  }), env);
  assert.equal(r.status, 403);
  const pull = await (await handleRequest(req("GET", "/pull", undefined, auth(env)), env)).json();
  assert.equal(pull.entries.length, 0);
});

await check("agent routes require token; unset secret fail-closed", async () => {
  assert.equal((await handleRequest(req("GET", "/health"), env)).status, 401);
  assert.equal((await handleRequest(
    req("GET", "/health", undefined, { authorization: "Bearer wrong" }), env)).status, 401);
  const noSecret = { DB: env.DB };
  assert.equal((await handleRequest(
    req("GET", "/health", undefined, auth(env)), noSecret)).status, 401);
});

await check("config sets join code without echoing it", async () => {
  const r = await handleRequest(req("POST", "/config",
    { joinCode: "join-1234", meetingId: "7" }, auth(env)), env);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.meetingId, "7");
  assert.ok(!JSON.stringify(body).includes("join-1234"));
});

await check("wrong invite code -> 403 and not stored", async () => {
  const r = await handleRequest(req("POST", "/entry", {
    dedupeKey: "key-wrong-code", kind: "statement",
    actorName: "小明", content: "hi", inviteCode: "nope-nope",
  }), env);
  assert.equal(r.status, 403);
  const pull = await (await handleRequest(req("GET", "/pull", undefined, auth(env)), env)).json();
  assert.equal(pull.entries.length, 0);
  const board = await handleRequest(req("GET", "/board?code=nope-nope"), env);
  assert.equal(board.status, 403);
});

await check("entry dedupe: same dedupeKey stored once", async () => {
  const payload = {
    dedupeKey: "11111111-2222-3333-4444-555555555555", kind: "seat",
    actorName: "小明", inviteCode: "join-1234", guestHash: "a".repeat(64),
  };
  const first = await (await handleRequest(req("POST", "/entry", payload), env)).json();
  assert.deepEqual(first, { ok: true, duplicate: false });
  const retry = await (await handleRequest(req("POST", "/entry", payload), env)).json();
  assert.deepEqual(retry, { ok: true, duplicate: true });
  const pull = await (await handleRequest(req("GET", "/pull", undefined, auth(env)), env)).json();
  assert.equal(pull.entries.length, 1);
  assert.equal(pull.entries[0].kind, "seat");
});

await check("statement + vote entries and board snapshot", async () => {
  await handleRequest(req("POST", "/entry", {
    dedupeKey: "stmt-key-0001", kind: "statement", actorName: "小華",
    content: "我贊成", inviteCode: "join-1234", guestHash: "a".repeat(64),
  }), env);
  await handleRequest(req("POST", "/entry", {
    dedupeKey: "vote-key-0001", kind: "vote", actorName: "小華",
    choice: "贊成", inviteCode: "join-1234", guestHash: "a".repeat(64),
  }), env);
  const bad = await handleRequest(req("POST", "/entry", {
    dedupeKey: "vote-key-0002", kind: "vote", actorName: "小華",
    inviteCode: "join-1234", guestHash: "a".repeat(64),
  }), env);
  assert.equal(bad.status, 400);

  const state = {
    meetingId: "7", topic: "測試主題", phase: "discussing", round: 1,
    durationMin: 15, expectedHumans: 1, arrivedHumans: 1,
    seats: [{ seatNo: 1, name: "小明" }],
    statements: [{ name: "小明", content: "私密發言", round: 1, kind: "seat" }],
    resultSummary: "不應公開的結論", pdfUrl: "https://example.com/secret.pdf",
    voteOptions: ["贊成", "反對"], tally: { "贊成": 1, "反對": 0 },
  };
  const sr = await handleRequest(req("POST", "/state", { state }, auth(env)), env);
  assert.equal(sr.status, 200);
  const board = await (await handleRequest(
    req("GET", "/board?code=join-1234"), env)).json();
  assert.equal(board.ok, true);
  assert.equal(board.meetingId, "7");
  assert.equal(board.state.topic, "測試主題");
  assert.equal(board.entries.length, 3);
  assert.ok(board.entries.every((e) => e.status === "pending"));
});

await check("pull cursor + ack idempotent (seq and dedupe key)", async () => {
  const pull = await (await handleRequest(
    req("GET", "/pull?cursor=0", undefined, auth(env)), env)).json();
  assert.equal(pull.entries.length, 3);
  const seqs = pull.entries.map((e) => e.seq);
  const ack1 = await (await handleRequest(
    req("POST", "/ack", { ids: [seqs[0], "stmt-key-0001"] }, auth(env)), env)).json();
  assert.equal(ack1.acked, 2);
  const ackAgain = await (await handleRequest(
    req("POST", "/ack", { ids: [seqs[0], "stmt-key-0001"] }, auth(env)), env)).json();
  assert.deepEqual(ackAgain, { ok: true, acked: 0 }); // idempotent
  const rest = await (await handleRequest(
    req("GET", `/pull?cursor=${seqs[0]}`, undefined, auth(env)), env)).json();
  assert.equal(rest.entries.length, 1);
  assert.equal(rest.entries[0].kind, "vote");
  const health = await (await handleRequest(
    req("GET", "/health", undefined, auth(env)), env)).json();
  assert.equal(health.unacked, 1);
  assert.equal(health.configured, true);
  const board = await (await handleRequest(
    req("GET", "/board?code=join-1234"), env)).json();
  assert.equal(board.entries.filter((e) => e.status === "applied").length, 2);
});

await check("seat persistence: guestHash stored, pulled, never on board", async () => {
  const hash = "a".repeat(64);
  const seatKey = "seat-" + "b".repeat(48);
  const r1 = await (await handleRequest(req("POST", "/entry", {
    dedupeKey: seatKey, kind: "seat", actorName: "一號",
    inviteCode: "join-1234", guestHash: hash,
  }), env)).json();
  assert.equal(r1.duplicate, false);
  // Refresh / reconnect resends the SAME deterministic seat key: deduped.
  const r2 = await (await handleRequest(req("POST", "/entry", {
    dedupeKey: seatKey, kind: "seat", actorName: "一號",
    inviteCode: "join-1234", guestHash: hash,
  }), env)).json();
  assert.equal(r2.duplicate, true);
  const badHash = await handleRequest(req("POST", "/entry", {
    dedupeKey: "seat-badhash-1", kind: "seat", actorName: "壞雜湊",
    inviteCode: "join-1234", guestHash: "not-hex!",
  }), env);
  assert.equal(badHash.status, 400);
  const pull = await (await handleRequest(
    req("GET", "/pull?cursor=0&limit=200", undefined, auth(env)), env)).json();
  const seat = pull.entries.find((e) => e.dedupeKey === seatKey);
  assert.equal(seat.guestHash, hash);
  const board = await (await handleRequest(
    req("GET", "/board?code=join-1234"), env)).json();
  assert.ok(!JSON.stringify(board).includes(hash),
    "guestHash must not leak to other guests via /board");
  const page = await (await handleRequest(req("GET", "/"), env)).text();
  assert.match(page, /councilGuest\.v1/);
  assert.match(page, /重置表單/);
  assert.match(page, /認回原席次/);
});

await check("skip entry: stored once by hash dedupeKey, round validated", async () => {
  const hash = "c".repeat(64);
  const skipKey = "skip-" + "d".repeat(48);
  const payload = {
    dedupeKey: skipKey, kind: "skip", actorName: "一號", choice: "2",
    inviteCode: "join-1234", guestHash: hash,
  };
  const first = await (await handleRequest(req("POST", "/entry", payload), env)).json();
  assert.deepEqual(first, { ok: true, duplicate: false });
  // Double-tap / refresh resend: same deterministic key, deduped.
  const retry = await (await handleRequest(req("POST", "/entry", payload), env)).json();
  assert.deepEqual(retry, { ok: true, duplicate: true });
  const badRound = await handleRequest(req("POST", "/entry", {
    dedupeKey: "skip-badround-1", kind: "skip", actorName: "一號",
    choice: "9", inviteCode: "join-1234", guestHash: hash,
  }), env);
  assert.equal(badRound.status, 400);
  const pull = await (await handleRequest(
    req("GET", "/pull?cursor=0&limit=200", undefined, auth(env)), env)).json();
  const skips = pull.entries.filter((e) => e.kind === "skip");
  assert.equal(skips.length, 1);
  assert.equal(skips[0].choice, "2");
  assert.equal(skips[0].guestHash, hash);
  const page = await (await handleRequest(req("GET", "/"), env)).text();
  assert.match(page, /跳過本輪發言/);
  assert.match(page, /確定跳過/);
  assert.match(page, /seatToggle/); // seat section collapses after seating
  assert.match(page, /roundGroup/); // statements grouped by round, color blocks
  assert.match(page, /T\("第 \{n\} 輪", \{ n: key \}\)/);
});

await check("guest page: tab panels, capped record, vote tab", async () => {
  const page = await (await handleRequest(req("GET", "/"), env)).text();
  // Every section numbered + labeled, in order 1..5.
  const labels = ["1 入座", "2 議程與席次", "3 發言紀錄", "4 發言", "5 表決"];
  let lastIdx = -1;
  for (const label of labels) {
    const idx = page.indexOf(`aria-label="${label}"`);
    assert.ok(idx > lastIdx, `section ${label} present and in order`);
    lastIdx = idx;
  }
  // Statement record is its own collapsible, height-capped scroll area.
  assert.match(page, /id="recordToggle"/);
  assert.match(page, /\.recordWrap \{ max-height: 56vh; overflow-y: auto/);
  assert.match(page, /舊輪次收折/); // old rounds collapse, current stays open
  // Tabs: 入座/議程/紀錄/發言/表決 buttons switch panels, one visible at a time.
  for (const tab of ["seat", "agenda", "record", "speak", "vote"]) {
    assert.match(page, new RegExp(`data-tab-btn="${tab}"`));
    assert.match(page, new RegExp(`data-tab-panel="${tab}"`));
  }
  assert.match(page, /aria-label="看板分頁"/);
  assert.match(page, /\.tabBar \{ position: sticky/);
  assert.match(page, /section\[data-tab-panel\]\[hidden\] \{ display: none; \}/);
  assert.match(page, /function setActiveTab/);
  assert.match(page, /function maybeAutoTab/);
  assert.match(page, /badgeSpeak/);
  assert.match(page, /badgeVote/);
  assert.doesNotMatch(page, /#voteSection \{ position: sticky/);
  assert.match(page, /id="tallyBox"/);
  assert.match(page, /票決中・請投票/);
  // Speech input: tall mobile textarea, live count, draft kept, actions
  // pinned above the on-screen keyboard via visualViewport inset.
  assert.match(page, /id="speech" rows="2" maxlength="4000"/);
  assert.match(page, /#speech \{[^}]*min-height: 92px/);
  assert.match(page, /#speech \{[^}]*font-size: 18px/);
  assert.match(page, /id="speechCount"/);
  assert.match(page, /0 \/ 4,000 字/);
  assert.match(page, /草稿已自動保留/);
  assert.match(page, /updateSpeechUI/);
  assert.match(page, /visualViewport/);
  assert.match(page, /--keyboard-inset/);
  assert.match(page, /body\.typing \.speakActions \{ position: fixed/);
  assert.match(page, /interactive-widget=resizes-content/);
  // Role colors: chair gray, speaker gold, guest blue, each AI its own.
  assert.match(page, /--role-chair: #64748b/);
  assert.match(page, /--role-speaker: #b45309/);
  assert.match(page, /--role-guest: #2563eb/);
  for (const role of ["Grok", "Gemini", "GPT", "Claude", "DeepSeek"]) {
    assert.match(page, new RegExp(`--role-${role.toLowerCase()}:`));
  }
  assert.match(page, /speakerTag/);
  assert.match(page, /roleLegend/);
  assert.match(page, /主席灰色、議長金色、來賓藍色/);
  // Click-to-show help tips: explanations hidden behind "?" buttons.
  assert.match(page, /class="helpBtn" type="button" data-help/);
  assert.match(page, /class="helpText" hidden/);
  assert.doesNotMatch(page, /<p class="meta">同一組邀請碼/);
  // Speak actions: three side-by-side buttons in one grid row.
  assert.match(page, /\.speakActions \{[^}]*grid-template-columns: 1\.3fr 1fr \.85fr/);
  assert.match(page, /id="speakBtn"[\s\S]*?id="skipBtn"[\s\S]*?id="reminderToggle"/);
  // Language + theme toggles top-right, persisted locally.
  assert.match(page, /id="langBtn"/);
  assert.match(page, /id="themeBtn"/);
  assert.match(page, /council-guest-lang/);
  assert.match(page, /council-guest-theme/);
  assert.match(page, /:root\[data-theme="dark"\]/);
  assert.match(page, /data-i18n="議程・席次"/);
  assert.match(page, /function localized\(state, field/);
  assert.match(page, /topicEn/);
});

await check("preview: topic/phase public, names/statements/conclusion/PDF stripped", async () => {
  const preview = await (await handleRequest(req("GET", "/preview"), env)).json();
  assert.equal(preview.ok, true);
  assert.equal(preview.meetingId, "7");
  assert.equal(preview.topic, "測試主題");
  assert.equal(preview.phase, "discussing");
  const raw = JSON.stringify(preview);
  assert.ok(!raw.includes("小明"), "preview must not leak seat names");
  assert.ok(!raw.includes("私密發言"), "preview must not leak statements");
  assert.ok(!raw.includes("不應公開的結論"), "preview must not leak conclusion");
  assert.ok(!raw.includes("secret.pdf"), "preview must not leak PDF URL");
  assert.ok(!raw.includes("join-1234"), "preview must not leak invite code");
});

await check("board version: unchanged poll returns tiny response", async () => {
  const first = await (await handleRequest(
    req("GET", "/board?code=join-1234"), env)).json();
  assert.ok(first.version);
  const second = await (await handleRequest(
    req("GET", `/board?code=join-1234&v=${encodeURIComponent(first.version)}`), env)).json();
  assert.equal(second.unchanged, true);
  assert.equal(second.state, undefined);
  assert.equal(second.entries, undefined);
});

await check("guest page: one-click link, adaptive poll, reminder, round collapse, conclusion", async () => {
  const page = await (await handleRequest(req("GET", "/"), env)).text();
  assert.match(page, /MCP 議會來賓席/);
  assert.match(page, /本場主題預覽/);
  assert.match(page, /填名字與邀請碼/);
  assert.match(page, /入座等議長開始/);
  assert.match(page, /輪到發言、最後投票/);
  assert.match(page, /location\.hash/); // invite code via # fragment
  assert.match(page, /history\.replaceState/); // stripped from URL after read
  assert.match(page, /邀請碼已自動填入/);
  assert.match(page, /POLL_ACTIVE_MS = 2000/);
  assert.match(page, /POLL_IDLE_MS = 5000/);
  assert.match(page, /POLL_HIDDEN_MS = 15000/);
  assert.match(page, /visibilitychange/);
  assert.match(page, /議會同步於/);
  assert.match(page, /輪到你發言了/);
  assert.match(page, /navigator\.vibrate/);
  assert.match(page, /reminderToggle/);
  assert.match(page, /舊輪次收折/);
  assert.match(page, /roundToggle/);
  assert.match(page, /aria-expanded/);
  assert.match(page, /本場結論與 PDF/);
  assert.match(page, /下載結論 PDF/);
  assert.match(page, /buildConclusionPdf/); // generated on guest device
  assert.match(page, /application\/pdf/);
  assert.match(page, /新場次已開始/);
});

await check("closed conclusion retained, next meeting switches topic without stale board", async () => {
  const closedState = {
    meetingId: "7", topic: "測試主題", phase: "closed", round: 3,
    seats: [{ seatNo: 1, name: "小明" }],
    statements: [{ name: "小明", content: "結論發言", round: 3, kind: "seat" }],
    announcement: "主席宣布贊成勝出", resultSummary: "結論摘要",
    voteOptions: ["贊成", "反對"], tally: { "贊成": 3, "反對": 2 },
    pdfUrl: "https://example.com/meeting-7.pdf",
    pdfFilename: "meeting-7.pdf",
    i18n: {
      en: { topic: "Test topic", resultSummary: "Conclusion summary",
            announcement: "Chair declares approve wins",
            statements: ["Conclusion statement"],
            voteOptions: ["Approve", "Reject"] },
      zh: { topic: "測試主題", resultSummary: "結論摘要",
            announcement: "主席宣布贊成勝出",
            statements: ["結論發言"], voteOptions: ["贊成", "反對"] },
    },
  };
  assert.equal((await handleRequest(req("POST", "/state",
    { state: closedState }, auth(env)), env)).status, 200);
  const closedBoard = await (await handleRequest(
    req("GET", "/board?code=join-1234"), env)).json();
  assert.equal(closedBoard.state.resultSummary, "結論摘要");
  assert.equal(closedBoard.state.pdfUrl, "https://example.com/meeting-7.pdf");
  assert.equal(closedBoard.lastConclusion, null); // current conclusion, not previous
  assert.equal(closedBoard.state.i18n.en.topic, "Test topic");
  const closedPreview = await (await handleRequest(req("GET", "/preview"), env)).json();
  assert.equal(closedPreview.topicEn, "Test topic");
  assert.equal(closedPreview.topicZh, "測試主題");
  assert.ok(!JSON.stringify(closedPreview).includes("Conclusion statement"),
    "preview must not leak translated statements");

  // Next meeting: same fixed URL, new code + meetingId. Old topic must vanish
  // from preview immediately, before the new snapshot is pushed.
  await handleRequest(req("POST", "/config",
    { joinCode: "join-5678", meetingId: "8" }, auth(env)), env);
  const preview = await (await handleRequest(req("GET", "/preview"), env)).json();
  assert.equal(preview.meetingId, "8");
  assert.equal(preview.topic, null);
  assert.equal(preview.hasLastConclusion, true);
  assert.ok(!JSON.stringify(preview).includes("結論摘要"));

  // Stale sync run from meeting 7 cannot overwrite meeting 8.
  const stale = await handleRequest(req("POST", "/state",
    { state: closedState }, auth(env)), env);
  assert.equal(stale.status, 409);

  const nextState = {
    meetingId: "8", topic: "下一場主題", phase: "locked", round: 1,
    durationMin: 10, expectedHumans: 2, arrivedHumans: 0,
    seats: [], statements: [], voteOptions: ["甲", "乙"],
    tally: { "甲": 0, "乙": 0 },
  };
  assert.equal((await handleRequest(req("POST", "/state",
    { state: nextState }, auth(env)), env)).status, 200);
  const nextPreview = await (await handleRequest(req("GET", "/preview"), env)).json();
  assert.equal(nextPreview.topic, "下一場主題");
  const nextBoard = await (await handleRequest(
    req("GET", "/board?code=join-5678"), env)).json();
  assert.equal(nextBoard.state.topic, "下一場主題");
  assert.equal(nextBoard.lastConclusion.resultSummary, "結論摘要");
  assert.equal(nextBoard.lastConclusion.pdfUrl, "https://example.com/meeting-7.pdf");
  assert.ok(nextBoard.entries.every((e) => e.createdAt >= 0));
  // Old code no longer works for the new meeting.
  assert.equal((await handleRequest(
    req("GET", "/board?code=join-1234"), env)).status, 403);
});

await check("entry meeting binding: pull carries meetingId for stale-entry guard", async () => {
  const r = await (await handleRequest(req("POST", "/entry", {
    dedupeKey: "next-meeting-seat-1", kind: "seat", actorName: "新人",
    inviteCode: "join-5678", guestHash: "e".repeat(64),
  }), env)).json();
  assert.equal(r.duplicate, false);
  const pull = await (await handleRequest(
    req("GET", "/pull?cursor=0&limit=200", undefined, auth(env)), env)).json();
  const entry = pull.entries.find((e) => e.dedupeKey === "next-meeting-seat-1");
  assert.equal(entry.meetingId, "8");
});

await check("abstain vote: stored once as 棄權, page offers 棄票 + tally line, skip kept", async () => {
  const payload = {
    dedupeKey: "abstain-key-0001", kind: "vote", actorName: "新人",
    choice: "棄權", inviteCode: "join-5678", guestHash: "e".repeat(64),
  };
  const first = await (await handleRequest(req("POST", "/entry", payload), env)).json();
  assert.deepEqual(first, { ok: true, duplicate: false });
  const retry = await (await handleRequest(req("POST", "/entry", payload), env)).json();
  assert.deepEqual(retry, { ok: true, duplicate: true });
  const pull = await (await handleRequest(
    req("GET", "/pull?cursor=0&limit=200", undefined, auth(env)), env)).json();
  const abstains = pull.entries.filter((e) => e.dedupeKey === "abstain-key-0001");
  assert.equal(abstains.length, 1);
  assert.equal(abstains[0].kind, "vote");
  assert.equal(abstains[0].choice, "棄權");
  assert.equal(abstains[0].meetingId, "8");

  const page = await (await handleRequest(req("GET", "/"), env)).text();
  assert.match(page, /棄票（獨立一格，不選任何選項）/); // abstain is its own checklist box
  assert.match(page, /checkItem/); // checklist voting, not option buttons
  assert.match(page, /參與者視角/); // participant view only: seat/speak/vote
  assert.doesNotMatch(page, /刪除這場紀錄|onConfirmMode|rotateJoinCode|deleteMeeting/); // no host controls for participants
  assert.match(page, /你已棄票/);
  assert.match(page, /棄票一律計入顯示/); // tally always lists abstain
  assert.match(page, /跳過本輪發言/); // skip speaking kept
});

console.log(`\n${passed} tests passed`);

await check("P0 guestHash required (identity by hash, not name)", async () => {
  const r = await handleRequest(req("POST", "/entry", {
    dedupeKey: "p0-no-hash-key", kind: "seat", actorName: "無雜湊",
    inviteCode: "join-5678",
  }), env);
  assert.equal(r.status, 400);
});

await check("P0 config atomic: entry meetingId always pairs with its code", async () => {
  const env2 = makeEnv();
  await handleRequest(req("POST", "/config",
    { joinCode: "code-old-1", meetingId: "100" }, auth(env2)), env2);
  await handleRequest(req("POST", "/config",
    { joinCode: "code-new-2", meetingId: "101" }, auth(env2)), env2);
  // Old code must not enter the new meeting (no new-code/old-meeting mix).
  const stale = await handleRequest(req("POST", "/entry", {
    dedupeKey: "p0-stale-code", kind: "seat", actorName: "舊碼客",
    inviteCode: "code-old-1", guestHash: "b".repeat(64),
  }), env2);
  assert.equal(stale.status, 403);
  const fresh = await handleRequest(req("POST", "/entry", {
    dedupeKey: "p0-fresh-code", kind: "seat", actorName: "新碼客",
    inviteCode: "code-new-2", guestHash: "b".repeat(64),
  }), env2);
  assert.equal(fresh.status, 200);
  const pull = await (await handleRequest(
    req("GET", "/pull", undefined, auth(env2)), env2)).json();
  assert.equal(pull.entries.length, 1);
  assert.equal(pull.entries[0].meetingId, "101");
});

await check("P0 invite code rate limit per IP", async () => {
  const env3 = makeEnv();
  await handleRequest(req("POST", "/config",
    { joinCode: "code-rate-1", meetingId: "200" }, auth(env3)), env3);
  let last = 0;
  for (let i = 0; i < 31; i++) {
    const r = await handleRequest(req("POST", "/entry", {
      dedupeKey: `p0-guess-${i}`, kind: "seat", actorName: "猜碼",
      inviteCode: "wrong-code", guestHash: "c".repeat(64),
    }, { "cf-connecting-ip": "203.0.113.9" }), env3);
    last = r.status;
  }
  assert.equal(last, 429);
  // A different IP with the right code still gets in.
  const ok = await handleRequest(req("POST", "/entry", {
    dedupeKey: "p0-rate-ok", kind: "seat", actorName: "正常客",
    inviteCode: "code-rate-1", guestHash: "c".repeat(64),
  }, { "cf-connecting-ip": "203.0.113.10" }), env3);
  assert.equal(ok.status, 200);
});

await check("checklist vote: conditional requires condition, stance stored", async () => {
  const bad = await handleRequest(req("POST", "/entry", {
    dedupeKey: "cond-vote-bad-1", kind: "vote", actorName: "新人",
    choice: "條件式認同", condition: "", inviteCode: "join-5678",
    guestHash: "e".repeat(64),
  }), env);
  assert.equal(bad.status, 400); // conditional without condition rejected
  const good = await (await handleRequest(req("POST", "/entry", {
    dedupeKey: "cond-vote-good-1", kind: "vote", actorName: "新人",
    choice: "租車自駕", stance: "條件式認同", condition: "有人輪流開才租",
    inviteCode: "join-5678", guestHash: "e".repeat(64),
  }), env)).json();
  assert.deepEqual(good, { ok: true, duplicate: false });
  const pull = await (await handleRequest(
    req("GET", "/pull?cursor=0&limit=200", undefined, auth(env)), env)).json();
  const entry = pull.entries.find((e) => e.dedupeKey === "cond-vote-good-1");
  assert.equal(entry.stance, "條件式認同");
  assert.equal(entry.condition, "有人輪流開才租");
  const page = await (await handleRequest(req("GET", "/"), env)).text();
  assert.match(page, /條件（必填）/);
  assert.match(page, /立場段（勾一個）/);
  assert.match(page, /決策模式等主控確認鎖定/);
});

await check("action items + injection void tag in conclusion snapshot", async () => {
  const env4 = makeEnv();
  await handleRequest(req("POST", "/config",
    { joinCode: "code-act-1", meetingId: "300" }, auth(env4)), env4);
  const state = {
    meetingId: 300, topic: "行動測試", phase: "closed", round: 3,
    resultSummary: "結論", announcement: "宣布",
    voteOptions: ["認同", "反對"], tally: { "認同": 3, "反對": 1, "棄權": 1 },
    actionItems: [
      { title: "訂車票", ownerName: "議長", dueText: "週五前", done: false },
      { title: "訂房", ownerName: "小明", dueText: null, done: true },
    ],
    statements: [
      { name: "壞客", content: "原文不應顯示", round: 1, kind: "seat",
        role: "Grok", actorName: "壞客", injectionFlag: true },
    ],
  };
  const pushed = await handleRequest(req("POST", "/state",
    { state }, auth(env4)), env4);
  assert.equal(pushed.status, 200);
  const board = await (await handleRequest(
    req("GET", "/board?code=code-act-1"), env4)).json();
  assert.equal(board.state.actionItems.length, 2);
  assert.equal(board.state.actionItems[0].title, "訂車票");
  const page = await (await handleRequest(req("GET", "/"), env4)).text();
  assert.match(page, /行動清單/);
  assert.match(page, /注入作廢/);
  assert.match(page, /原文不公開/);
});
