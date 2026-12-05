// 画面の動き。データの読み書きは GitHub（qiita-growth-team）だけ。Qiita への投稿は承認のあと GitHub Actions が行う。
import { completeLogin, getAccessToken, isLoggedIn, logout, startLogin } from "./auth.js";
import {
  APP_CHANGES,
  APP_VERSION,
  DEFAULT_REPO,
  approvalBlockers,
  articleIdsFromTree,
  buildApprovalFiles,
  buildRequestFile,
  contentHash,
  formatDate,
  groupArticles,
  parseRepo,
  renderMarkdown,
  claudeInstruction,
  snsHash,
  buildPublishNowFiles,
  snsAnnouncement,
  snsTooLong,
  statusLabel,
  xWeightedLength,
  graphemeLength,
  X_MAX_WEIGHTED,
  xIntentUrl,
  threadsIntentUrl,
  blueskyIntentUrl,
} from "./domain.js";
import { GitHubRepo } from "./github.js";

const SETTINGS_KEY = "qgt-settings";
const $ = (id) => document.getElementById(id);

const state = {
  repo: null,
  head: null,
  articles: [],
  /** 開いている記事の ID（なければ一覧） */
  openId: null,
  busy: false,
};

// ---------- 設定 ----------

function loadSettings() {
  try {
    return { repo: DEFAULT_REPO, branch: "", approver: "", ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return { repo: DEFAULT_REPO, branch: "", approver: "" };
  }
}

function saveSettings(s) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // 保存できない環境では、その場限りの設定になる
  }
}

// ---------- 表示の小物 ----------

function notice(message, ok = false) {
  const el = $("notice");
  el.textContent = message;
  el.className = ok ? "notice ok" : "notice";
  el.hidden = !message;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v; // renderMarkdown など、文字を逃がした HTML だけに使う
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

function badge(meta) {
  return el("span", { class: `badge ${meta.status}` }, statusLabel(meta));
}

function showTab(name) {
  for (const btn of document.querySelectorAll(".tabs button")) {
    const active = btn.dataset.tab === name;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
    btn.tabIndex = active ? 0 : -1;
    $(`tab-${btn.dataset.tab}`).hidden = !active;
  }
}

// ---------- 読み込み ----------

function makeRepo() {
  const s = loadSettings();
  const parsed = parseRepo(s.repo);
  if (!parsed) throw new Error("「設定」のリポジトリを「持ち主/名前」の形で入れてください");
  return new GitHubRepo({ getToken: getAccessToken, ...parsed, branch: s.branch, onUnauthorized: () => renderSettings() });
}

async function load() {
  if (!isLoggedIn()) {
    renderArticles();
    notice("「設定」で「GitHub でログイン」を押してください");
    return;
  }
  notice("読み込み中…", true);
  const repo = makeRepo();
  if (!repo.branch) repo.branch = (await repo.info()).default_branch;
  const head = await repo.headSha();
  const tree = await repo.readTree(head);
  if (!tree) throw new Error("ファイルが多すぎて一覧を読めませんでした。Claude Code に知らせてください");
  const ids = articleIdsFromTree(tree);
  const articles = await Promise.all(
    ids.map(async (id) => {
      const base = `data/articles/${id}`;
      const [meta, body, qa, approval, xPost] = await Promise.all([
        repo.treeJson(tree, `${base}/meta.json`),
        repo.treeText(tree, `${base}/article.md`),
        repo.treeJson(tree, `${base}/qa.json`).catch(() => null),
        repo.treeJson(tree, `data/approvals/${id}.json`).catch(() => null),
        repo.treeJson(tree, `${base}/x-post.json`).catch(() => null),
      ]);
      const hash = body === null ? null : await contentHash({ title: meta.title, tags: meta.tags ?? [], visibility: meta.visibility ?? "public", body });
      return { meta, body, qa, approval, xPost, hash };
    }),
  );
  Object.assign(state, { repo, head, articles });
  notice("");
  render();
}

async function safely(task) {
  if (state.busy) return;
  state.busy = true;
  try {
    await task();
  } catch (e) {
    notice(e instanceof Error ? e.message : String(e));
  } finally {
    state.busy = false;
  }
}

// ---------- 記事の一覧と詳細 ----------

function render() {
  renderArticles();
  renderSettings();
  renderLastInstruction();
}

function renderArticles() {
  const root = $("tab-articles");
  root.replaceChildren();
  if (!isLoggedIn()) {
    root.append(el("p", { class: "muted" }, "ログインすると、記事の一覧が出ます。"));
    return;
  }
  const open = state.articles.find((a) => a.meta.id === state.openId);
  if (open) return root.append(...articleDetail(open));
  if (state.articles.length === 0) {
    root.append(el("p", { class: "muted" }, "記事はまだありません。「依頼」タブから書いてほしい記事を頼めます。"));
    return;
  }
  for (const group of groupArticles(state.articles)) {
    root.append(el("h2", {}, `${group.title}（${group.articles.length}）`));
    for (const a of group.articles) {
      root.append(
        el(
          "button",
          { class: `card${group.key === "awaiting" ? " awaiting" : ""}`, onclick: () => openArticle(a.meta.id) },
          el("div", { class: "title" }, a.meta.title),
          el("div", {}, badge(a.meta), ...(a.meta.tags ?? []).map((t) => el("span", { class: "badge tag" }, t))),
          el("div", { class: "meta" }, `更新 ${formatDate(a.meta.updated_at)}${a.meta.visibility === "limited" ? " ・限定共有" : ""}`),
        ),
      );
    }
  }
}

function openArticle(id) {
  state.openId = id;
  renderArticles();
  window.scrollTo(0, 0);
}

function qaSection(qa) {
  if (!qa) return el("p", { class: "muted" }, "品質チェックはまだです。");
  const fails = qa.results.filter((r) => r.status !== "pass");
  return el(
    "details",
    {},
    el("summary", {}, `品質チェック: ${qa.verdict === "ready_for_approval" ? "承認に進めてよい" : "修正が必要"}（${formatDate(qa.checked_at)}）`),
    el(
      "ul",
      { class: "plain" },
      qa.results.map((r) =>
        el("li", { class: r.status === "fail" ? "qa-fail" : "" }, `${r.status === "pass" ? "✓" : r.status === "fail" ? "✗" : "－"} ${r.id}${r.severity ? `（${r.severity}）` : ""}${r.note ? `: ${r.note}` : ""}`),
      ),
    ),
    fails.length === 0 ? null : el("p", { class: "muted" }, `合格でない項目: ${fails.length} 件`),
  );
}

function articleDetail(a) {
  const { meta } = a;
  const parts = [
    el("button", { class: "secondary back", onclick: () => openArticle(null) }, "← 一覧へ"),
    el("h2", {}, meta.title),
    el("div", {}, badge(meta), ...(meta.tags ?? []).map((t) => el("span", { class: "badge tag" }, t))),
    el("p", { class: "meta" }, `公開範囲: ${meta.visibility === "limited" ? "限定共有（URL を知っている人だけ）" : "公開"} ／ 更新 ${formatDate(meta.updated_at)}`),
  ];
  if (meta.qiita) {
    parts.push(
      el(
        "p",
        { class: "row" },
        el("a", { class: "button secondary", href: meta.qiita.url, target: "_blank", rel: "noopener noreferrer" }, "Qiita で開く"),
        meta.bluesky ? el("a", { class: "button secondary", href: meta.bluesky.url, target: "_blank", rel: "noopener noreferrer" }, "Bluesky のお知らせを開く") : null,
      ),
    );
  }
  if (meta.status === "awaiting_approval" && !meta.qiita && meta.visibility === "public") {
    parts.push(
      a.xPost
        ? el(
            "div",
            { class: "card" },
            el("h3", {}, "Bluesky に自動で投稿するお知らせ文"),
            el("p", { class: "muted" }, "承認すると、この文も一緒に承認したことになります。Qiita に投稿した朝に、記事の URL とハッシュタグを付けて Bluesky に自動で投稿します（Bluesky の鍵を登録しているときだけ）。直したいときは「修正を依頼する」で頼んでください。"),
            el("div", { class: "md" }, el("p", {}, a.xPost.text), el("p", { class: "muted" }, `（記事の URL）${(a.xPost.hashtags ?? []).length ? `\n${a.xPost.hashtags.map((t) => `#${t}`).join(" ")}` : ""}`)),
          )
        : el("p", { class: "muted" }, "お知らせ文（x-post.json）がないので、Bluesky には自動で投稿しません。"),
    );
  }
  parts.push(...actions(a));
  const sns = snsCard(a);
  if (sns) parts.push(sns);
  parts.push(qaSection(a.qa));
  parts.push(el("h3", {}, "本文のプレビュー"));
  parts.push(
    a.body === null
      ? el("p", { class: "muted" }, "本文はまだありません。")
      : el("div", { class: "card md", html: renderMarkdown(a.body) }),
  );
  parts.push(el("p", { class: "muted" }, "プレビューは簡易表示です。Qiita での見た目とは少し違うことがあります（画像・Mermaid の図は文字のまま表示）。"));
  return parts;
}

function actions(a) {
  const out = [];
  const { meta } = a;
  if (meta.status === "awaiting_approval") {
    const blockers = approvalBlockers(a);
    if (blockers.length > 0) out.push(el("div", { class: "warn" }, `承認できません:\n${blockers.map((b) => `・${b}`).join("\n")}`));
    out.push(
      el(
        "div",
        { class: "row" },
        ...(meta.qiita
          ? [el("button", { disabled: blockers.length > 0, onclick: () => safely(() => approve(a, "now")) }, "承認して Qiita の記事を更新")]
          : [
              el("button", { disabled: blockers.length > 0, onclick: () => safely(() => approve(a, "now")) }, "承認してすぐ投稿"),
              el("button", { disabled: blockers.length > 0, onclick: () => safely(() => approve(a, "scheduled")) }, "承認して予約投稿（毎朝8時ごろ）"),
            ]),
        el("button", { class: "secondary", onclick: () => askFix(a) }, "修正を依頼する"),
      ),
    );
    out.push(
      el(
        "p",
        { class: "muted" },
        meta.qiita
          ? "承認すると、数分で GitHub Actions が Qiita の記事を更新します。承認したあとに本文が変わると、更新は止まります。"
          : "「すぐ投稿」は数分で Qiita に投稿します（1日の本数の上限なし）。「予約投稿」は毎朝8時ごろに承認した順で1日1本ずつ投稿します（GitHub の定時実行は遅れたり飛ばされたりすることがあります。そのときは承認済みの画面の「今すぐ投稿する」で出せます）。承認したあとに本文が変わると、投稿は止まります。",
      ),
    );
  } else if (meta.status === "approved") {
    out.push(
      el(
        "div",
        { class: "warn" },
        meta.qiita
          ? "承認済みです。GitHub Actions が Qiita の記事を更新しています（数分）。↻ で読み込み直すと結果が出ます。10分たっても変わらないときは、GitHub の Actions タブで qiita-publish の結果を見てください。"
          : a.approval?.publish_mode === "now"
            ? "承認済みです（すぐ投稿）。GitHub Actions が Qiita に投稿しています（数分）。↻ で読み込み直すと結果が出ます。10分たっても変わらないときは、GitHub の Actions タブで qiita-publish の結果を見てください。"
            : `承認済みです。毎朝8時ごろの予約投稿で Qiita に投稿されます（順番: ${queuePosition(a)}番目。1日1本）。GitHub の定時実行は遅れたり飛ばされたりすることがあります。`,
      ),
    );
    if (!meta.qiita && a.approval?.publish_mode !== "now") {
      out.push(el("div", { class: "row" }, el("button", { onclick: () => safely(() => publishNow(a)) }, "今すぐ投稿する")));
    }
  } else if (meta.status === "published") {
    if (meta.visibility === "public" && meta.qiita?.url?.includes("/private/")) {
      out.push(el("div", { class: "warn" }, "公開範囲は一般公開ですが、Qiita から返ってきた記事の URL が限定共有の形（/private/）のままです。Qiita で記事の公開範囲を確かめてください。一般公開の URL が記録されると、SNS でお知らせできるようになります。"));
    }
    out.push(el("div", { class: "row" }, el("button", { class: "secondary", onclick: () => askFix(a) }, "修正を依頼する")));
    out.push(el("p", { class: "muted" }, "直した記事を承認し直すと、同じ Qiita の記事が更新されます。"));
  }
  return out;
}

/** 一般公開で投稿した記事を SNS でお知らせする（各 SNS の投稿画面を文入りで開くだけ。投稿するのはオーナー自身） */
function snsCard(a) {
  const full = snsAnnouncement({ meta: a.meta, xPost: a.xPost });
  if (!full) {
    if (a.meta.status === "published" && a.meta.qiita) {
      return el("p", { class: "muted" }, "限定共有の記事なので、SNS でのお知らせは出していません（URL を知っている人だけが読めます）。一般公開にしたいときは「修正を依頼する」で頼んでください。");
    }
    return null;
  }
  const box = el("textarea", { rows: "6" });
  box.value = full;
  const count = el("div", { class: "meta" });
  const update = () => {
    const long = snsTooLong(box.value);
    count.textContent = `X ${xWeightedLength(box.value)} / ${X_MAX_WEIGHTED}（日本語は1文字2、URL は23）・ Threads・Bluesky ${graphemeLength(box.value)}文字（上限 500・300）${long.length > 0 ? ` ← ${long.join("・")} には長すぎます。少し削ってください` : ""}`;
  };
  box.addEventListener("input", update);
  update();
  const open = (url) => window.open(url, "_blank", "noopener");
  const canShare = typeof navigator.share === "function";
  const share = async () => {
    try {
      await navigator.share({ text: box.value });
    } catch (e) {
      if (e?.name !== "AbortError") notice(`共有できませんでした: ${e instanceof Error ? e.message : e}`);
    }
  };
  const copyText = async () => {
    try {
      await navigator.clipboard.writeText(box.value);
      notice("お知らせの文をコピーしました", true);
    } catch {
      box.select();
      notice("コピーできませんでした。文を長押しして選び、コピーしてください");
    }
  };
  return el(
    "div",
    { class: "card" },
    el("h3", {}, "SNS で公開をお知らせする"),
    el("p", { class: "muted" }, a.xPost ? "Claude Code が用意した文です。直してから開いても大丈夫です。" : "記事のタイトルから作った文です。直してから開いても大丈夫です。"),
    box,
    count,
    el(
      "div",
      { class: "row" },
      el("button", { onclick: () => open(xIntentUrl(box.value)) }, "X で投稿"),
      el("button", { onclick: () => open(threadsIntentUrl(box.value)) }, "Threads で投稿"),
      el("button", { onclick: () => open(blueskyIntentUrl(box.value)) }, "Bluesky で投稿"),
    ),
    el(
      "div",
      { class: "row" },
      canShare ? el("button", { class: "secondary", onclick: share }, "ほかのアプリで共有") : null,
      el("button", { class: "secondary", onclick: copyText }, "文をコピー"),
    ),
    el("p", { class: "muted" }, `どのボタンも、その SNS の画面に文が入った状態で開くだけです。内容を見て投稿ボタンを押すと投稿されます（押さなければ投稿されません）。ログインしていないときは、先にログインしてください。${canShare ? "「ほかのアプリで共有」は、スマホの共有メニューから LINE などに渡せます。" : ""}`),
  );
}

/** 予約投稿の順番（新しい記事のうち、承認した順で何番目か） */
function queuePosition(a) {
  const queue = state.articles
    .filter((x) => x.meta.status === "approved" && !x.meta.qiita)
    .sort((x, y) => Date.parse(x.approval?.approved_at ?? "9999") - Date.parse(y.approval?.approved_at ?? "9999"));
  return queue.findIndex((x) => x.meta.id === a.meta.id) + 1 || "?";
}

/** 予約投稿の順番待ちの記事を、今すぐ投稿する（承認した中身は変えず、投稿のタイミングだけを変える） */
async function publishNow(a) {
  const where = a.meta.visibility === "limited" ? "限定共有" : "公開";
  if (!confirm(`「${a.meta.title}」を今すぐ Qiita に${where}で投稿します（数分）。予約の順番を待たずに出します。よいですか？`)) return;
  const files = buildPublishNowFiles({ approval: a.approval, now: new Date() });
  await state.repo.commitFiles(files, `今すぐ投稿: ${a.meta.id}（アプリ）`, state.head);
  await load();
  notice("今すぐ投稿にしました。数分で Qiita に投稿されます。↻ で読み込み直すと結果が出ます。", true);
}

async function approve(a, publishMode = "scheduled") {
  const blockers = approvalBlockers(a);
  if (blockers.length > 0 || a.hash === null) return;
  const where = a.meta.visibility === "limited" ? "限定共有" : "公開";
  const when = a.meta.qiita || publishMode === "now" ? "数分で" : "毎朝8時ごろの予約投稿（1日1本・承認した順）で";
  if (!confirm(`「${a.meta.title}」を承認します。\n承認すると、${when} Qiita に${where}で${a.meta.qiita ? "更新" : "投稿"}されます。よいですか？`)) return;
  const files = buildApprovalFiles({
    meta: a.meta,
    hash: a.hash,
    approver: loadSettings().approver,
    now: new Date(),
    previousApproval: a.approval,
    snsSha256: a.xPost ? await snsHash({ text: a.xPost.text, hashtags: a.xPost.hashtags ?? [] }) : null,
    publishMode: a.meta.qiita ? "now" : publishMode,
  });
  // 読み込んだ時点（state.head）から変わっていたら失敗する＝見た本文と承認する本文が同じになる
  await state.repo.commitFiles(files, `承認: ${a.meta.id}（アプリ）`, state.head);
  await load();
  notice(
    a.meta.qiita
      ? "承認しました。数分で Qiita の記事が更新されます。"
      : publishMode === "now"
        ? "承認しました。数分で Qiita に投稿されます。↻ で読み込み直すと結果が出ます。"
        : "承認しました。毎朝8時ごろの予約投稿で Qiita に投稿されます（1日1本・承認した順）。",
    true,
  );
}

function askFix(a) {
  const dialog = $("dialog");
  const memo = el("textarea", { rows: 6, placeholder: "例: 2つ目の手順のコマンドを Windows でも動く形にしてほしい" });
  dialog.replaceChildren(
    el("h2", { id: "dialog-title" }, "修正を依頼する"),
    el("p", { class: "muted" }, `「${a.meta.title}」をどう直してほしいかを書いてください。保存すると data/requests/ に残ります。保存したあと、Claude Code に送る文をコピーできます。`),
    el("label", {}, "直してほしいこと", memo),
    el(
      "div",
      { class: "row" },
      el("button", { onclick: () => safely(() => saveRequest({ kind: "fix", articleId: a.meta.id, memo: memo.value })) }, "依頼を保存"),
      el("button", { class: "secondary", onclick: () => dialog.close() }, "やめる"),
    ),
  );
  dialog.showModal();
}

async function saveRequest({ kind, articleId = null, memo }) {
  if (!state.repo) throw new Error("先に「設定」でログインしてください");
  const file = buildRequestFile({ kind, articleId, memo, now: new Date() });
  await state.repo.commitFiles([file], `依頼: ${file.path.split("/").pop()}（アプリ）`, state.head);
  await load();
  const text = claudeInstruction(file.path);
  saveLastInstruction(text);
  renderLastInstruction();
  notice(`依頼を保存しました（${file.path}）。`, true);
  showInstruction(text);
}

// ---------- Claude Code に送る文（コピー用） ----------

const LAST_INSTRUCTION_KEY = "qgt-last-instruction";

function saveLastInstruction(text) {
  try {
    localStorage.setItem(LAST_INSTRUCTION_KEY, text);
  } catch {
    // 保存できなくても、保存直後の画面からはコピーできる
  }
}

function loadLastInstruction() {
  try {
    return localStorage.getItem(LAST_INSTRUCTION_KEY);
  } catch {
    return null;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    notice("コピーしました。Claude Code に貼り付けて送ってください", true);
  } catch {
    notice("コピーできませんでした。文を長押しして選び、コピーしてください");
  }
}

function instructionBox(text) {
  const box = el("textarea", { rows: "2", readonly: true });
  box.value = text;
  box.addEventListener("focus", () => box.select());
  return box;
}

/** 依頼を保存した直後に、Claude Code に送る文とコピーのボタンを出す */
function showInstruction(text) {
  const dialog = $("dialog");
  dialog.replaceChildren(
    el("h2", { id: "dialog-title" }, "Claude Code に送る文"),
    el("p", { class: "muted" }, "依頼を保存しました。この文をコピーして Claude Code（claude.ai/code のこのプロジェクトのセッション）に送ると、作業が始まります。"),
    instructionBox(text),
    el(
      "div",
      { class: "row" },
      el("button", { onclick: () => copyText(text) }, "文をコピー"),
      el("a", { class: "button secondary", href: "https://claude.ai/code", target: "_blank", rel: "noopener noreferrer" }, "Claude Code を開く"),
      el("button", { class: "secondary", onclick: () => dialog.close() }, "閉じる"),
    ),
  );
  if (!dialog.open) dialog.showModal();
}

/** 依頼タブに、最後に保存した依頼の文を残す（ダイアログを閉じたあとでもコピーできる） */
function renderLastInstruction() {
  const root = $("r-last");
  if (!root) return;
  const text = loadLastInstruction();
  root.replaceChildren();
  root.hidden = !text;
  if (!text) return;
  root.append(
    el("h3", {}, "最後に保存した依頼（Claude Code に送る文）"),
    instructionBox(text),
    el("div", { class: "row" }, el("button", { class: "secondary", onclick: () => copyText(text) }, "文をコピー")),
  );
}

// ---------- 設定 ----------

function renderSettings() {
  const s = loadSettings();
  const logged = isLoggedIn();
  $("s-login-status").textContent = logged ? "ログインしています" : "ログインしていません";
  $("s-login").hidden = logged;
  $("s-logout").hidden = !logged;
  $("s-repo").value = s.repo;
  $("s-branch").value = s.branch;
  $("s-approver").value = s.approver;
  $("s-version").textContent = `版 ${APP_VERSION}: ${APP_CHANGES.join(" / ")}`;
}

function bind() {
  for (const btn of document.querySelectorAll(".tabs button")) btn.addEventListener("click", () => showTab(btn.dataset.tab));
  $("reload").addEventListener("click", () => safely(load));
  $("s-login").addEventListener("click", () => safely(startLogin));
  $("s-logout").addEventListener("click", () => {
    logout();
    Object.assign(state, { repo: null, head: null, articles: [], openId: null });
    render();
    notice("ログアウトしました", true);
  });
  $("s-save").addEventListener("click", () => {
    saveSettings({ repo: $("s-repo").value.trim() || DEFAULT_REPO, branch: $("s-branch").value.trim(), approver: $("s-approver").value.trim() });
    safely(load);
  });
  $("r-save").addEventListener("click", () =>
    safely(async () => {
      await saveRequest({ kind: "write", memo: $("r-memo").value });
      $("r-memo").value = "";
    }),
  );
}

async function main() {
  bind();
  render();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  await safely(async () => {
    if (await completeLogin()) notice("ログインしました", true);
    await load();
  });
}

main();
