// src/main.ts
import { readFileSync } from "node:fs";

// src/github.ts
var ATTEMPTS = 3;
var TIMEOUT_MS = 15e3;
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var TOLERATED = /* @__PURE__ */ new Set([404, 409, 422]);
var HttpError = class extends Error {
  status;
  /** GitHub's rate limiting (429, or a 403 that says so): it passes, unlike a refusal. */
  throttled;
  constructor(status, message, throttled = false) {
    super(message);
    this.status = status;
    this.throttled = throttled;
  }
  /** An outage, no answer at all (status 0), or a rate limit: it passes, and a later run asks again. */
  get transient() {
    return this.status === 0 || this.status >= 500 || this.throttled;
  }
};
function isThrottled(status, headers, message) {
  if (status === 429) return true;
  if (status !== 403) return false;
  return headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(message);
}
var GitHub = class {
  owner;
  repo;
  #token;
  #api;
  /** The wait before a second try; the third waits twice as long. */
  #retryWaitMs;
  constructor(token, owner, repo, api = "https://api.github.com", retryWaitMs = 2e3) {
    this.#token = token;
    this.owner = owner;
    this.repo = repo;
    this.#api = api.replace(/\/$/, "");
    this.#retryWaitMs = retryWaitMs;
  }
  /** `/repos/{owner}/{repo}` followed by `path`. */
  repoPath(path) {
    return `/repos/${this.owner}/${this.repo}${path}`;
  }
  async graphql(query, variables, once = false) {
    const { data } = await this.#send("POST", "/graphql", { query, variables }, once ? 1 : ATTEMPTS);
    if (data.errors?.length) throw new Error(`GraphQL: ${data.errors.map((e) => e.message).join("; ")}`);
    if (!data.data) throw new Error("GraphQL: empty response");
    return data.data;
  }
  /** A REST call. 404, 409 and 422 come back with their status; any other client error throws. */
  rest(method, path, body) {
    return this.#send(method, path, body);
  }
  async #send(method, path, body, attempts = ATTEMPTS) {
    for (let attempt = 1; ; attempt++) {
      let res;
      let text;
      try {
        res = await fetch(`${this.#api}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${this.#token}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "user-agent": "merge-gate",
            "x-github-api-version": "2022-11-28"
          },
          body: body === void 0 ? void 0 : JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        text = await res.text();
      } catch (err) {
        if (attempt < attempts) {
          await sleep(attempt * this.#retryWaitMs);
          continue;
        }
        throw new HttpError(0, `${method} ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (res.status >= 500 && attempt < attempts) {
        await sleep(attempt * this.#retryWaitMs);
        continue;
      }
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (res.status >= 400 && !TOLERATED.has(res.status)) {
        const message = data?.message ?? text.slice(0, 200);
        throw new HttpError(res.status, `${method} ${path}: ${res.status} ${message}`, isThrottled(res.status, res.headers, message));
      }
      return { status: res.status, data };
    }
  }
};

// src/model.ts
var LABEL = "merge-gate";
var CONTEXT = "merge-gate";
var COPILOT_LOGIN = "copilot-pull-request-reviewer";
var REVIEW_EFFORTS = ["lite", "balanced", "max", "adaptive"];
var COPILOT_WORKFLOW = "Copilot";
var NOTE_MARK = "<!-- merge-gate:unreviewed";
var LOVABLE_MARK = "<!-- merge-gate:lovable-review";
var LOVABLE_LOGIN = "lovable-reviewer";
var CODEX_LOGIN = "chatgpt-codex-connector";
var CODEX_ASK = "@codex review";
var CODEX_ASK_MARK = "<!-- merge-gate:codex-asked";
var LOCAL_MARK = "<!-- merge-gate:local-review";
var HEADER_OPEN = "<!-- merge-gate:header -->";
var HEADER_CLOSE = "<!-- /merge-gate:header -->";
var AWAIT_PREFIX = "MERGE_GATE_AWAIT_";
var COPILOT_TIMEOUT_MIN = 20;
var CODEX_TIMEOUT_MIN = 20;
var RULESET_GRACE_MIN = 5;
var REGISTER_WAIT_S = 20;

// src/header.ts
var HEADER = new RegExp(`(^ {0,3}(\`{3,}(?![^\\n]*\`)|~{3,})[^\\n]*\\n[\\s\\S]*?(?:^ {0,3}\\2.*$|$(?![\\s\\S])))|^${HEADER_OPEN}\\r?\\n> \\[!(?:WARNING|NOTE)\\].*(?:\\r?\\n>.*)*(?:\\r?\\n${HEADER_CLOSE})?(?:\\r?\\n){0,2}`, "gm");
function withHeader(body, header) {
  const rest = body.replace(HEADER, (_, code) => code ?? "");
  return [header, rest].filter(Boolean).join("\n\n");
}

// src/codex.ts
var CODEX_RECEIPT = "<!-- codex-review-receipt:v1 -->";
var CODEX_READ = /^\*\*Reviewed commit:\*\* `([0-9a-f]{7,40})`/m;
var CODEX_STATE = /^<!-- codex-review-state:v1 (\{.*\}) -->$/m;
function codexState(body) {
  const json = CODEX_STATE.exec(body)?.[1];
  if (!json) return null;
  try {
    const review = JSON.parse(json)?.code_review;
    return typeof review?.commit_sha === "string" && typeof review.status === "string" ? { commit: review.commit_sha, status: review.status } : null;
  } catch {
    return null;
  }
}
function codexRefusal(body) {
  if (/^(?:You have reached your Codex usage limits|Codex usage limits have been reached) for code reviews/.test(body)) return "limit";
  if (/^To use Codex here,/.test(body)) return "refused";
  return /^Codex Review: Something went wrong/.test(body) ? "error" : null;
}

// src/snapshot.ts
var SNAPSHOT_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      id number state isDraft headRefOid body
      labels(first:50){nodes{name}}
      reviewRequests(first:30){nodes{requestedReviewer{__typename ... on Bot{login}}}}
      reviews(last:50,author:"${COPILOT_LOGIN}[bot]",states:[COMMENTED,APPROVED,CHANGES_REQUESTED]){nodes{submittedAt commit{oid} comments{totalCount}}}
      gateReviews:reviews(first:100,states:[COMMENTED]){nodes{author{__typename login} editor{login} body submittedAt commit{oid}}}
      lateGateReviews:reviews(last:100,states:[COMMENTED]){nodes{author{__typename login} editor{login} body submittedAt commit{oid}}}
      reviewThreads(first:100){pageInfo{hasNextPage endCursor} nodes{isResolved}}
      timelineItems(last:100,itemTypes:[REVIEW_REQUESTED_EVENT,LABELED_EVENT]){nodes{__typename
        ... on ReviewRequestedEvent{createdAt requestedReviewer{__typename ... on Bot{login}}}
        ... on LabeledEvent{createdAt label{name}}}}
      comments(last:100){nodes{id url body createdAt updatedAt editor{login} author{__typename login}}}
      commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){nodes{__typename
        ... on CheckRun{name status conclusion startedAt completedAt checkSuite{conclusion workflowRun{databaseId workflow{databaseId name}}}}
        ... on StatusContext{context state description createdAt}}}}}}}
    }
  }
}`;
var THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved}}
    }
  }
}`;
var QUEUE_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewRequests(first:30){nodes{requestedReviewer{__typename ... on Bot{login}}}}
      reviews(last:1,author:"${COPILOT_LOGIN}[bot]",states:[COMMENTED,APPROVED,CHANGES_REQUESTED]){totalCount nodes{commit{oid}}}
    }
  }
}`;
var present = (nodes) => nodes.filter((n) => n !== null);
var NOT_STARTED = "\uFFFF";
var runId = (c) => c.checkSuite?.workflowRun?.databaseId ?? null;
function supersededRuns(contexts) {
  const newest = /* @__PURE__ */ new Map();
  const cancelled = [];
  for (const c of contexts) {
    if (c.__typename !== "CheckRun") continue;
    const wf = c.checkSuite?.workflowRun?.workflow;
    const workflow = wf ? wf.databaseId != null ? `#${wf.databaseId}` : wf.name : void 0;
    const id = runId(c);
    if (!workflow || id === null) continue;
    newest.set(workflow, Math.max(newest.get(workflow) ?? 0, id));
    if (c.checkSuite?.conclusion === "CANCELLED") cancelled.push({ workflow, id });
  }
  return new Set(cancelled.filter((r) => r.id < (newest.get(r.workflow) ?? 0)).map((r) => r.id));
}
function toCheck(c, superseded) {
  if (c.__typename === "StatusContext") {
    const state2 = c.state === "SUCCESS" ? "success" : c.state === "PENDING" || c.state === "EXPECTED" ? "pending" : (
      // A superseded deployment (Railway reaps the first of two deploys of one commit) says nothing about the code.
      /cancel/i.test(c.description ?? "") ? "ignored" : "failure"
    );
    return { workflow: "", name: c.context, state: state2, at: c.createdAt };
  }
  const wf = c.checkSuite?.workflowRun?.workflow;
  const workflow = wf?.name ?? "";
  const of = wf?.databaseId != null ? { workflow, workflowId: wf.databaseId } : { workflow };
  const at = c.startedAt ?? c.completedAt ?? "";
  const id = runId(c);
  if (id !== null && superseded.has(id) && c.checkSuite?.conclusion === "CANCELLED") return { ...of, name: c.name, state: "ignored", at };
  if (c.status !== "COMPLETED") return { ...of, name: c.name, state: "pending", at: c.startedAt ?? NOT_STARTED };
  const state = c.conclusion === "SUCCESS" || c.conclusion === "NEUTRAL" || c.conclusion === "SKIPPED" ? "success" : c.conclusion === "STALE" ? "ignored" : c.conclusion === "CANCELLED" ? "cancelled" : "failure";
  return { ...of, name: c.name, state, at };
}
var NOTE_FIELDS = /head=([0-9a-f]{40}) reason=(quota|overage|refused|ignored|timeout)(?: lovable=[a-z]+)?(?: codex=(limit|refused|error|timeout))?(?: later=(1))?/;
var ASK_FIELDS = new RegExp(`^${CODEX_ASK}\\s+${CODEX_ASK_MARK} head=([0-9a-f]{40}) reason=(quota|overage|refused|ignored|timeout) -->\\s*$`);
var LOCAL_FIELDS = new RegExp(`^${LOCAL_MARK} head=([0-9a-f]{40}) -->[ \\t]*(?:\\r?\\n|$)`);
function toNote(comment) {
  if (!comment.body.startsWith(NOTE_MARK)) return null;
  const m = NOTE_FIELDS.exec(comment.body);
  return m?.[1] && m[2] ? { id: comment.id, head: m[1], reason: m[2], codex: m[3] ?? null, later: m[4] === "1" } : null;
}
var isCodex = (c) => c.author?.__typename === "Bot" && c.author.login === CODEX_LOGIN && (c.editor?.login ?? CODEX_LOGIN) === CODEX_LOGIN;
function codexSummary(comments, head) {
  return comments.filter(isCodex).map((c) => ({ state: codexState(c.body), at: c.updatedAt ?? c.createdAt ?? "" })).filter((c) => c.state?.commit?.startsWith(head)).map((c) => ({ status: c.state.status, at: c.at })).at(-1) ?? null;
}
var STRANGER_MS = 10 * 6e4;
function codexRequest(comments, viewer, head) {
  const asked = comments.filter((c) => !!viewer && c.author?.login === viewer && (c.editor?.login ?? viewer) === viewer && c.createdAt).map((c) => ({ at: c.createdAt, fields: ASK_FIELDS.exec(c.body) })).filter((c) => c.fields?.[1] === head).at(-1);
  if (!asked?.fields) return null;
  const summary = codexSummary(comments, head);
  const current = summary && summary.at >= asked.at ? summary.status : null;
  const strangers = comments.filter((c) => c.author?.login !== viewer && !isCodex(c) && /@codex\b/i.test(c.body) && c.createdAt).map((c) => Date.parse(c.createdAt)).filter((at) => at >= Date.parse(asked.at) - STRANGER_MS);
  const words = current === null || current === "failed" ? comments.filter((c) => isCodex(c) && !codexState(c.body) && (c.createdAt ?? "") >= asked.at).filter((c) => !strangers.some((at) => at <= Date.parse(c.createdAt))).map((c) => codexRefusal(c.body)).filter((f) => f !== null) : [];
  const failure = words.find((f) => f !== "error") ?? words.at(-1) ?? (current === "failed" ? "error" : null);
  return { reason: asked.fields[2], askedAt: asked.at, failure };
}
function codexReview(reviews, comments, head) {
  const found = reviews.filter((r) => isCodex(r) && r.body.startsWith(CODEX_RECEIPT) && r.commit && r.submittedAt).map((r) => ({ commit: r.commit.oid, submittedAt: r.submittedAt }));
  for (const c of comments) {
    const read = isCodex(c) && c.body.startsWith(CODEX_RECEIPT) ? CODEX_READ.exec(c.body)?.[1] : void 0;
    if (read) found.push({ commit: head.startsWith(read) ? head : read, submittedAt: c.createdAt ?? "" });
  }
  found.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  const whole = found.filter((r) => {
    const summary = codexSummary(comments, r.commit);
    return summary?.status !== "failed" || r.submittedAt > summary.at;
  });
  return whole.findLast((r) => r.commit === head) ?? whole.at(-1) ?? null;
}
var isCopilot = (r) => r?.__typename === "Bot" && r.login === COPILOT_LOGIN;
function parseSnapshot(pr, viewer = "") {
  const timeline = present(pr.timelineItems.nodes);
  const latest = (times) => times.filter((t) => !!t).sort().at(-1) ?? null;
  const commit = present(pr.commits.nodes)[0]?.commit;
  const contexts = present(commit?.statusCheckRollup?.contexts.nodes ?? []);
  const superseded = supersededRuns(contexts);
  const gate = contexts.find((c) => c.__typename === "StatusContext" && c.context === CONTEXT);
  const comments = present(pr.comments.nodes);
  const notes = comments.filter((c) => !!viewer && c.author?.login === viewer).map(toNote).filter((n) => n !== null);
  const local = comments.filter((c) => !!viewer && c.author?.login === viewer && (c.editor?.login ?? viewer) === viewer && LOCAL_FIELDS.exec(c.body)?.[1] === pr.headRefOid).at(-1);
  const reviews = present([...pr.gateReviews?.nodes ?? [], ...pr.lateGateReviews?.nodes ?? []]);
  const relayed = reviews.filter(
    (r) => (!!viewer && r.author?.login === viewer || r.author?.__typename === "Bot" && r.author.login === LOVABLE_LOGIN) && r.body.startsWith(LOVABLE_MARK) && r.commit && r.submittedAt
  ).sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  const lovable = relayed.find((r) => r.commit.oid === pr.headRefOid) ?? relayed.at(-1);
  return {
    id: pr.id,
    number: pr.number,
    open: pr.state === "OPEN",
    draft: pr.isDraft,
    head: pr.headRefOid,
    labeled: present(pr.labels.nodes).some((l) => l.name === LABEL),
    labeledAt: latest(timeline.filter((t) => t.__typename === "LabeledEvent" && t.label?.name === LABEL).map((t) => t.createdAt)),
    copilotQueued: present(pr.reviewRequests.nodes).some((r) => isCopilot(r.requestedReviewer)),
    copilotRequestedAt: latest(
      timeline.filter((t) => t.__typename === "ReviewRequestedEvent" && isCopilot(t.requestedReviewer)).map((t) => t.createdAt)
    ),
    copilotReviews: present(pr.reviews.nodes).filter((r) => r.submittedAt && r.commit).map((r) => ({ commit: r.commit.oid, submittedAt: r.submittedAt, comments: r.comments.totalCount })).sort((a, b) => a.submittedAt.localeCompare(b.submittedAt)),
    codexReview: codexReview(reviews, comments, pr.headRefOid),
    codexRequest: codexRequest(comments, viewer, pr.headRefOid),
    lovableReview: lovable ? { commit: lovable.commit.oid, submittedAt: lovable.submittedAt } : null,
    localReview: local ? { url: local.url ?? "" } : null,
    body: pr.body ?? "",
    unresolvedThreads: present(pr.reviewThreads.nodes).filter((t) => !t.isResolved).length,
    checks: contexts.map((c) => toCheck(c, superseded)),
    gateStatus: gate?.__typename === "StatusContext" ? { state: gate.state.toLowerCase(), description: gate.description ?? "", at: gate.createdAt } : null,
    note: notes.at(-1) ?? null
  };
}
async function readSnapshot(gh, number) {
  const vars = { owner: gh.owner, name: gh.repo, number };
  const data = await gh.graphql(SNAPSHOT_QUERY, vars);
  const pr = data.repository.pullRequest;
  if (!pr) return null;
  const snapshot = parseSnapshot(pr, data.viewer?.login);
  let page = pr.reviewThreads.pageInfo;
  while (page.hasNextPage && page.endCursor) {
    const more = await gh.graphql(THREADS_QUERY, {
      ...vars,
      after: page.endCursor
    });
    const threads = more.repository.pullRequest.reviewThreads;
    snapshot.unresolvedThreads += present(threads.nodes).filter((t) => !t.isResolved).length;
    page = threads.pageInfo;
  }
  return snapshot;
}
async function readQueue(gh, number) {
  const data = await gh.graphql(QUEUE_QUERY, { owner: gh.owner, name: gh.repo, number });
  const pr = data.repository.pullRequest;
  return {
    queued: present(pr.reviewRequests.nodes).some((r) => isCopilot(r.requestedReviewer)),
    reviews: pr.reviews.totalCount,
    lastCommit: present(pr.reviews.nodes ?? []).at(-1)?.commit?.oid ?? null
  };
}
function parseQuota(raw) {
  const q = raw.quota_snapshots?.premium_interactions;
  if (!q || q.has_quota === void 0 && q.remaining === void 0) return null;
  const remaining = typeof q.remaining === "number" ? q.remaining : null;
  const spent = q.has_quota === false || remaining !== null && remaining <= 0;
  const permitted = q.overage_permitted === true;
  const overageRemaining = permitted && typeof q.overage_entitlement === "number" && typeof q.overage_count === "number" ? q.overage_entitlement - q.overage_count : null;
  const room = permitted && (overageRemaining === null || overageRemaining > 0);
  const exhausted = !q.unlimited && spent && !room;
  return {
    exhausted,
    overage: !q.unlimited && spent && room,
    remaining,
    overageRemaining,
    resetAt: raw.quota_reset_date_utc ?? raw.quota_reset_date ?? null
  };
}
async function readQuota(gh) {
  try {
    const res = await gh.rest("GET", "/copilot_internal/user");
    return res.status === 200 && res.data ? parseQuota(res.data) : null;
  } catch {
    return null;
  }
}

// src/verdict.ts
var REASONS = {
  quota: "cr\xE9dits Copilot \xE9puis\xE9s",
  overage: "cr\xE9dits Copilot inclus \xE9puis\xE9s, d\xE9passement payant \xE9vit\xE9",
  refused: "demande refus\xE9e par GitHub (cr\xE9dits, d\xE9p\xF4t ou compte non \xE9ligible)",
  ignored: "demande ignor\xE9e par Copilot (quota ou panne)",
  timeout: `Copilot n\u2019a pas rendu sa revue en ${COPILOT_TIMEOUT_MIN} min`
};
var CODEX_REASONS = {
  limit: "limite Codex de l\u2019abonnement atteinte",
  refused: "Codex non reli\xE9 \xE0 ce d\xE9p\xF4t",
  error: "erreur de Codex",
  timeout: `Codex muet depuis ${CODEX_TIMEOUT_MIN} min`
};
var NAMES = { copilot: "Copilot", codex: "Codex", lovable: "Lovable" };
var DESCRIPTION_MAX = 140;
function excluded(c, cfg) {
  return c.workflow === cfg.ownWorkflow || c.workflow === COPILOT_WORKFLOW || c.name === COPILOT_LOGIN || c.name.startsWith(CONTEXT) || cfg.ignoreChecks.includes(c.name);
}
var WEIGHT = { success: 2, failure: 2, pending: 2, cancelled: 1, ignored: 0 };
function speaking(a, b) {
  if (!a) return b;
  const weight = WEIGHT[b.state] - WEIGHT[a.state];
  if (weight !== 0) return weight > 0 ? b : a;
  return b.at > a.at ? b : a;
}
function ciVerdict(checks, cfg) {
  const latest = /* @__PURE__ */ new Map();
  for (const c of checks) {
    if (excluded(c, cfg)) continue;
    const key = `${c.workflowId ?? c.workflow}\0${c.name}`;
    latest.set(key, speaking(latest.get(key), c));
  }
  const kept = [...latest.values()].filter((c) => c.state !== "ignored");
  const failing = kept.filter((c) => c.state === "failure" || c.state === "cancelled").map((c) => c.name);
  const running = kept.filter((c) => c.state === "pending");
  const pending = running.map((c) => c.name);
  for (const name of cfg.requiredChecks) {
    if (!kept.some((c) => c.name === name)) pending.push(name);
  }
  if (kept.length === 0 && cfg.requiredChecks.length === 0) pending.push("aucun check");
  const state = failing.length > 0 ? "red" : pending.length > 0 ? "pending" : "green";
  return { state, failing, pending, statusPending: running.some((c) => c.workflow === "") };
}
function minutesSince(iso, now) {
  return (now.getTime() - Date.parse(iso)) / 6e4;
}
function reviewedBefore(s) {
  return s.copilotReviews.length > 0 ? "copilot" : s.codexReview ? "codex" : s.lovableReview ? "lovable" : null;
}
function withoutReview(s, reason, codex) {
  return reviewedBefore(s) ? { kind: "unreviewed", reason, codex, later: true } : { kind: "unreviewed", reason, codex };
}
function reviewerOf(s) {
  if (s.copilotReviews.some((r) => r.commit === s.head)) return "copilot";
  if (s.codexReview?.commit === s.head) return "codex";
  return s.lovableReview?.commit === s.head ? "lovable" : null;
}
function reviewState(s, cfg, now) {
  const by = reviewerOf(s);
  if (by) return { kind: "done", by };
  const noted = s.note?.head === s.head ? s.note : null;
  const asked = s.codexRequest;
  const failure = asked ? asked.failure ?? (minutesSince(asked.askedAt, now) >= CODEX_TIMEOUT_MIN ? "timeout" : null) : noted?.codex ?? null;
  if (asked && !failure) return { kind: "codex-asked", reason: asked.reason };
  if (s.copilotQueued) {
    const since = s.copilotRequestedAt ?? s.labeledAt;
    if (since && minutesSince(since, now) >= COPILOT_TIMEOUT_MIN) return withoutReview(s, "timeout", failure);
    return { kind: "waiting" };
  }
  const reason = noted?.reason ?? asked?.reason;
  if (reason && !(reason === "timeout" && reviewedBefore(s))) return withoutReview(s, reason, failure);
  if (cfg.firstReview === "ruleset" && !reviewedBefore(s)) {
    if (!s.labeledAt || minutesSince(s.labeledAt, now) < RULESET_GRACE_MIN) return { kind: "grace" };
  }
  return failure ? { kind: "due", codex: failure } : { kind: "due" };
}
function wantsRequest(s, ci, review) {
  return s.open && review.kind === "due" && s.unresolvedThreads === 0 && ci.state !== "red";
}
function clip(text) {
  return text.length <= DESCRIPTION_MAX ? text : `${text.slice(0, DESCRIPTION_MAX - 1)}\u2026`;
}
function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}
function decide(s, ci, review, quota) {
  const nothing = { label: null, draft: null, request: false, askCodex: null, note: null, awaiting: false, review };
  if (!s.open) return { kind: "closed", ...nothing, status: null };
  if (s.draft && !s.labeled) {
    return {
      kind: "work-draft",
      ...nothing,
      status: { state: "pending", description: "Brouillon de travail \u2014 passer la PR en pr\xEAte pour la confier \xE0 la porte" }
    };
  }
  let r = review;
  let request = false;
  if (wantsRequest(s, ci, r)) {
    const failed = r.kind === "due" ? r.codex ?? null : null;
    if (quota?.exhausted) r = withoutReview(s, "quota", failed);
    else if (quota?.overage) r = withoutReview(s, "overage", failed);
    else {
      request = true;
      r = { kind: "waiting" };
    }
  }
  if (r.kind === "unreviewed" && r.codex === null) r = { kind: "codex", reason: r.reason };
  if (r.kind === "unreviewed" && s.localReview) r = { kind: "done", by: "local", missed: r.reason, codex: r.codex };
  const before = reviewedBefore(s);
  if (r.kind === "unreviewed" && before) r = { kind: "done", by: before, missed: r.reason, codex: r.codex };
  const missed = r.kind === "unreviewed" ? { reason: r.reason, codex: r.codex, later: false } : r.kind === "done" && r.missed ? { reason: r.missed, codex: r.codex ?? null, later: before !== null } : null;
  const note = missed && (s.note?.head !== s.head || s.note.reason !== missed.reason || s.note.codex !== missed.codex || s.note.later !== missed.later) ? missed : null;
  if (ci.state === "green" && s.unresolvedThreads === 0 && (r.kind === "done" || r.kind === "unreviewed")) {
    return {
      kind: "open",
      label: s.labeled ? "remove" : null,
      draft: s.draft ? "to-ready" : null,
      request: false,
      askCodex: null,
      note,
      awaiting: false,
      review: r,
      // A head nobody reviewed is ready all the same — the gate never waits on Copilot for ever — but its
      // status says no until a local review of it is confirmed: before that, where branch protection requires
      // the status, only an administrator's override merges it.
      status: r.kind === "unreviewed" ? {
        state: "failure",
        description: clip(`NON relue par Copilot : ${REASONS[r.reason]}${r.codex ? ` \xB7 ni par Codex : ${CODEX_REASONS[r.codex]}` : ""}`)
      } : r.missed && r.by === "local" ? { state: "success", description: clip(`Pr\xEAte \u2014 CI verte, aucun fil ouvert \xB7 relue en local par Claude (${REASONS[r.missed]})`) } : r.missed || r.by === "local" ? {
        state: "success",
        // Both reasons would pass the 140 characters: the note names them.
        description: "Pr\xEAte \u2014 CI verte, aucun fil ouvert \xB7 relue sur une version pr\xE9c\xE9dente, celle-ci ni par Copilot ni par Codex"
      } : {
        state: "success",
        description: `Pr\xEAte \u2014 CI verte, relue par ${NAMES[r.by]}${r.by === "copilot" ? "" : " \xE0 la place de Copilot"}, aucun fil ouvert`
      }
    };
  }
  const parts = [];
  let authorMustAct = false;
  if (ci.state === "red") {
    authorMustAct = true;
    parts.push(`CI rouge : ${ci.failing.join(", ")}`);
  }
  if (s.unresolvedThreads > 0) {
    authorMustAct = true;
    parts.push(`${plural(s.unresolvedThreads, "fil ouvert", "fils ouverts")} \xE0 traiter`);
  }
  if (r.kind === "waiting") parts.push(request ? "revue Copilot demand\xE9e" : "Copilot relit");
  if (r.kind === "grace") parts.push("attend la revue Copilot du ruleset");
  if (r.kind === "unreviewed") parts.push(`sans revue Copilot (${REASONS[r.reason]})`);
  const askCodex = r.kind === "codex" && !authorMustAct ? r.reason : null;
  if (r.kind === "codex") parts.push(askCodex ? `Codex relit (${REASONS[r.reason]})` : `relecture Codex \xE0 venir (${REASONS[r.reason]})`);
  if (r.kind === "codex-asked") parts.push(`Codex relit (${REASONS[r.reason]})`);
  if (ci.state === "pending") parts.push(`CI en cours : ${ci.pending.join(", ")}`);
  return {
    kind: "hold",
    label: s.labeled ? null : "add",
    draft: s.draft ? null : "to-draft",
    request,
    askCodex,
    note,
    review: r,
    awaiting: r.kind === "waiting" || r.kind === "grace" || r.kind === "codex-asked" || askCodex !== null || ci.state === "pending" && ci.statusPending,
    status: { state: authorMustAct ? "failure" : "pending", description: clip(`Gard\xE9e en brouillon \u2014 ${parts.join(" \xB7 ")}`) }
  };
}

// src/gate.ts
var TO_DRAFT = `mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){clientMutationId}}`;
var TO_READY = `mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){clientMutationId}}`;
var ADD_COMMENT = `mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){clientMutationId}}`;
var EDIT_COMMENT = `mutation($id:ID!,$body:String!){updateIssueComment(input:{id:$id,body:$body}){clientMutationId}}`;
async function requestCopilot(gh, s, effort, waitS) {
  const before = await readQueue(gh, s.number);
  if (before.queued) return "queued";
  let res;
  try {
    res = await gh.rest("POST", gh.repoPath(`/pulls/${s.number}/copilot-code-review`), { review_effort: effort });
  } catch (err) {
    if (err instanceof HttpError && !err.transient) return { reason: "refused", detail: `refus\xE9e, ${err.status}` };
    throw err;
  }
  if (res.status === 422 && res.data?.failure_reason === "INVALID_REVIEW_EFFORT") {
    throw new Error(`copilot-effort \xAB ${effort} \xBB refus\xE9 par GitHub : ${res.data.message ?? ""}`);
  }
  if (res.status !== 201 && res.status !== 409) {
    return { reason: "refused", detail: `refus\xE9e, ${res.status}${res.data?.failure_reason ? ` ${res.data.failure_reason}` : ""}` };
  }
  const deadline = Date.now() + waitS * 1e3;
  for (; ; ) {
    const q = await readQueue(gh, s.number);
    if (q.queued || q.reviews > before.reviews && q.lastCommit === s.head) return null;
    if (Date.now() >= deadline) return { reason: "ignored", detail: res.status === 409 ? "en attente hors file" : "ignor\xE9e" };
    await sleep(4e3);
  }
}
async function requestCodex(gh, s, reason) {
  const fresh = await readSnapshot(gh, s.number);
  if (!fresh || fresh.head !== s.head || fresh.codexRequest) return;
  await gh.graphql(ADD_COMMENT, { id: s.id, body: `${CODEX_ASK}

${CODEX_ASK_MARK} head=${s.head} reason=${reason} -->` }, true);
}
function noteBody(head, reason, quota, codex, later = false) {
  const reset = (reason === "quota" || reason === "overage") && quota?.resetAt ? ` (remise \xE0 z\xE9ro le ${quota.resetAt.slice(0, 10)})` : "";
  return [
    // `codex=` says Codex failed on this head too, read back by the next run: it does not ask again.
    `${NOTE_MARK} head=${head} reason=${reason}${codex ? ` codex=${codex}` : ""}${later ? " later=1" : ""} -->`,
    `**Pas de revue Copilot sur \`${head.slice(0, 7)}\`** : ${REASONS[reason]}${reset}.`,
    ...codex ? ["", `**Ni de relecture Codex** : ${CODEX_REASONS[codex]}.`] : [],
    "",
    later ? "Une version pr\xE9c\xE9dente de cette PR a \xE9t\xE9 relue : celle-ci ne bloque pas la PR, merge-gate passe en succ\xE8s d\xE8s que la CI est verte et qu\u2019aucun fil n\u2019est ouvert." : "D\xE8s que la CI est verte et qu\u2019aucun fil n\u2019est ouvert, la porte passe la PR en pr\xEAte, mais avec son statut merge-gate en \xE9chec : l\xE0 o\xF9 la protection de branche exige ce statut, la fusion est refus\xE9e sans d\xE9rogation d\u2019un administrateur. Une relecture locale de ce commit, confirm\xE9e par Claude dans un commentaire, fait passer ce statut en succ\xE8s.",
    "",
    `Un nouveau commit relance la tentative de revue, sauf quand une demande Copilot reste en file sans r\xE9ponse : seul Codex retente alors.${reason === "timeout" ? " Si la revue Copilot arrive malgr\xE9 tout, relancer le workflow merge-gate sur cette PR : rien de ce que fait Copilot ne r\xE9veille la porte." : ""}`
  ].join("\n");
}
function headerFor(s, plan) {
  if (plan.kind === "closed" || plan.kind === "work-draft") return null;
  const r = plan.review;
  if (r.kind !== "unreviewed" && r.kind !== "done") return "";
  const reason = r.kind === "unreviewed" ? r.reason : r.missed;
  if (!reason) return "";
  const local = r.kind === "done" && r.by === "local";
  const head = `\`${s.head.slice(0, 7)}\``;
  const before = [...s.copilotReviews, ...s.codexReview ? [s.codexReview] : [], ...s.lovableReview ? [s.lovableReview] : []].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt)).at(-1);
  const what = before ? `ce qui a chang\xE9 entre la version \`${before.commit.slice(0, 7)}\`, la derni\xE8re relue, et la version ${head}` : `toute la PR (version ${head}), dont aucune version n\u2019a \xE9t\xE9 relue par un robot`;
  const link = s.localReview?.url ? `[relecture locale confirm\xE9e par Claude](${s.localReview.url})` : "relecture locale confirm\xE9e par Claude";
  return [
    HEADER_OPEN,
    local ? "> [!NOTE]" : "> [!WARNING]",
    `> **Non relu par Copilot${r.codex ? " ni par Codex" : ""}** : ${what}.`,
    `> Pourquoi : ${REASONS[reason]}${r.codex ? ` \xB7 ${CODEX_REASONS[r.codex]}` : ""}.`,
    local ? `> \xC0 la place : ${link} sur cette version.` : before ? "> Une version pr\xE9c\xE9dente ayant \xE9t\xE9 relue, la fusion reste permise une fois la CI verte et les fils ferm\xE9s." : "> \xC0 ne pas fusionner tant que Claude n\u2019a pas confirm\xE9 une relecture locale de cette version.",
    HEADER_CLOSE
  ].join("\n");
}
async function syncHeader(gh, s, header) {
  if (header === null) return;
  const plain = (body) => body.replaceAll("\r\n", "\n").trimEnd();
  const same = (body) => plain(withHeader(body, header)) === plain(body);
  if (same(s.body)) return;
  try {
    const { status, data } = await gh.rest("GET", gh.repoPath(`/pulls/${s.number}`));
    if (status !== 200 || !data) throw new Error(`lecture : ${status}`);
    if (data.head.sha !== s.head || same(data.body ?? "")) return;
    const res = await gh.rest("PATCH", gh.repoPath(`/pulls/${s.number}`), { body: withHeader(data.body ?? "", header) });
    if (res.status >= 400) throw new Error(`\xE9criture : ${res.status}`);
  } catch (err) {
    console.log(`::warning title=merge-gate #${s.number}::En-t\xEAte de la PR non mis \xE0 jour : ${err instanceof Error ? err.message : String(err)}`);
  }
}
async function setStatus(gh, sha, status, runUrl) {
  await gh.rest("POST", gh.repoPath(`/statuses/${sha}`), { ...status, context: CONTEXT, target_url: runUrl });
}
async function syncAwait(gh, s, awaiting) {
  const name = `${AWAIT_PREFIX}${s.number}`;
  if (!awaiting) {
    await gh.rest("DELETE", gh.repoPath(`/actions/variables/${name}`));
    return;
  }
  const res = await gh.rest("PATCH", gh.repoPath(`/actions/variables/${name}`), { name, value: s.head });
  if (res.status === 404) await gh.rest("POST", gh.repoPath("/actions/variables"), { name, value: s.head });
}
async function apply(gh, s, plan, quota, runUrl) {
  try {
    if (plan.label === "add") await gh.rest("POST", gh.repoPath(`/issues/${s.number}/labels`), { labels: [LABEL] });
    if (plan.draft === "to-draft") await gh.graphql(TO_DRAFT, { id: s.id });
    if (plan.draft === "to-ready") await gh.graphql(TO_READY, { id: s.id });
    if (plan.label === "remove") await gh.rest("DELETE", gh.repoPath(`/issues/${s.number}/labels/${LABEL}`));
    if (plan.note) {
      const body = noteBody(s.head, plan.note.reason, quota, plan.note.codex, plan.note.later);
      if (s.note) await gh.graphql(EDIT_COMMENT, { id: s.note.id, body });
      else await gh.graphql(ADD_COMMENT, { id: s.id, body });
    }
    if (plan.awaiting) await syncAwait(gh, s, true);
    if (plan.askCodex) await requestCodex(gh, s, plan.askCodex);
    const current = s.gateStatus;
    if (plan.status && (current?.state !== plan.status.state || current.description !== plan.status.description)) {
      await setStatus(gh, s.head, plan.status, runUrl);
    }
    if (!plan.awaiting) await syncAwait(gh, s, false);
    await syncHeader(gh, s, headerFor(s, plan));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await setStatus(gh, s.head, { state: "failure", description: `La porte n\u2019a pas pu agir : ${message}`.slice(0, 140) }, runUrl).catch(
      () => void 0
    );
    throw err;
  }
}
async function gatePullRequest(gh, number, cfg, runUrl, opts = {}) {
  const s = await readSnapshot(gh, number);
  if (!s) return `#${number} \u2014 introuvable`;
  const ci = ciVerdict(s.checks, cfg);
  const review = reviewState(s, cfg, opts.now ?? /* @__PURE__ */ new Date());
  const quota = wantsRequest(s, ci, review) ? await readQuota(gh) : null;
  let plan = decide(s, ci, review, quota);
  let requested = "";
  if (plan.request) {
    const failure = await requestCopilot(gh, s, cfg.copilotEffort, opts.registerWaitS ?? REGISTER_WAIT_S);
    if (failure === "queued") requested = " \xB7 Copilot d\xE9j\xE0 en file, rien de demand\xE9";
    else if (failure === null) requested = ` \xB7 Copilot demand\xE9 (${cfg.copilotEffort})`;
    else {
      requested = ` \xB7 demande ${failure.detail}`;
      plan = decide(s, ci, withoutReview(s, failure.reason, review.kind === "due" ? review.codex ?? null : null), quota);
    }
  }
  if (plan.askCodex) requested += " \xB7 Codex demand\xE9";
  await apply(gh, s, plan, quota, runUrl);
  const facts = `CI ${ci.state} \xB7 ${s.unresolvedThreads} fil(s) \xB7 revue ${review.kind}${quota ? ` \xB7 quota ${quota.remaining ?? "?"}${quota.overageRemaining === null ? "" : ` (overage ${quota.overageRemaining})`}` : ""}`;
  return `#${number} ${s.head.slice(0, 7)} \u2014 ${facts}${requested} \u2192 ${plan.kind}${plan.status ? ` : ${plan.status.description}` : ""}`;
}

// src/targets.ts
async function targets(gh, eventName, event) {
  if (event.pull_request) return [event.pull_request.number];
  if (eventName === "workflow_run" && event.workflow_run) {
    const listed = (event.workflow_run.pull_requests ?? []).map((p) => p.number);
    if (listed.length > 0) return listed;
    const sha = event.workflow_run.head_sha;
    const { data } = await gh.rest(
      "GET",
      gh.repoPath(`/commits/${sha}/pulls`)
    );
    return (Array.isArray(data) ? data : []).filter((p) => p.state === "open" && p.head.sha === sha).map((p) => p.number);
  }
  if (eventName === "workflow_dispatch" && Number(event.inputs?.pr) > 0) return [Number(event.inputs?.pr)];
  if (eventName === "workflow_dispatch") {
    const { data } = await gh.rest(
      "GET",
      gh.repoPath("/pulls?state=open&per_page=100")
    );
    return data.filter((p) => !p.draft || p.labels.some((l) => l.name === LABEL)).map((p) => p.number);
  }
  if (eventName === "schedule") {
    const { data } = await gh.rest("GET", gh.repoPath("/actions/variables?per_page=30"));
    return (data.variables ?? []).filter((v) => v.name.startsWith(AWAIT_PREFIX)).map((v) => Number(v.name.slice(AWAIT_PREFIX.length))).filter((n) => n > 0);
  }
  return [];
}

// src/main.ts
var input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
var list = (value) => value.split(/[\s,]+/).filter(Boolean);
var isEffort = (value) => REVIEW_EFFORTS.includes(value);
async function main() {
  const token = input("token");
  if (!token) {
    console.log("::warning title=merge-gate::Aucun jeton (secret GATE_TOKEN absent, ou run Dependabot) : rien n\u2019est fait.");
    return;
  }
  const firstReview = input("first-review") || "gate";
  if (firstReview !== "gate" && firstReview !== "ruleset") throw new Error(`first-review: \xAB ${firstReview} \xBB \u2014 gate ou ruleset`);
  const effort = input("copilot-effort").toLowerCase() || "lite";
  if (!isEffort(effort)) throw new Error(`copilot-effort: \xAB ${effort} \xBB \u2014 ${REVIEW_EFFORTS.join(", ")}`);
  const copilotEffort = effort;
  const [owner = "", repo = ""] = (process.env["GITHUB_REPOSITORY"] ?? "").split("/");
  const cfg = {
    firstReview,
    copilotEffort,
    requiredChecks: list(input("required-checks")),
    ignoreChecks: list(input("ignore-checks")),
    ownWorkflow: process.env["GITHUB_WORKFLOW"] ?? ""
  };
  const gh = new GitHub(token, owner, repo, process.env["GITHUB_API_URL"]);
  const runUrl = `${process.env["GITHUB_SERVER_URL"] ?? "https://github.com"}/${owner}/${repo}/actions/runs/${process.env["GITHUB_RUN_ID"] ?? ""}`;
  const event = JSON.parse(readFileSync(process.env["GITHUB_EVENT_PATH"] ?? "", "utf8"));
  const numbers = await targets(gh, process.env["GITHUB_EVENT_NAME"] ?? "", event);
  if (numbers.length === 0) console.log("Aucune pull request \xE0 examiner.");
  let failed = false;
  for (const n of numbers) {
    try {
      console.log(await gatePullRequest(gh, n, cfg, runUrl));
    } catch (err) {
      failed = true;
      console.log(`::error title=merge-gate #${n}::${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failed) process.exitCode = 1;
}
await main().catch((err) => {
  console.log(`::error title=merge-gate::${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
