# merge-gate

A GitHub Action that keeps a finalized pull request **in draft** until three things hold on its head:
the CI is green, Copilot has reviewed it, and no review thread is open. Then it marks the pull request
ready, which unlocks the Merge button. When Copilot is out of credits, or does not answer, on any
pushed version — the first or a later one —, the gate asks Codex to review it in its place, on the
owner's ChatGPT plan ([The Codex review](#the-codex-review)); when Codex cannot either, it marks the pull request
ready without the review — it never waits on a bot for ever —, a comment saying which version went
unread and why. Its `merge-gate` status is then in failure when no version of the pull request was
reviewed, so that where branch protection requires that status ([Branch
protection](#branch-protection)) a pull request nobody reviewed is not merged without an
administrator's override — until Claude confirms a local review of that version ([A local
review](#a-local-review)) —; it is in success when an earlier version was.

The same code serves every repository: the `svassaux` repositories call this public repository at
`@v1`, and so does FoodMeUp/melba since FoodMeUp/melba#150. A private
repository cannot call a workflow of another owner's private repository, hence public since
2026-10-07; the history holds no credential.

## The contract

1. **Work draft.** The gate does not touch a draft that was never handed to it.
2. **Hand-over.** Marking the pull request ready hands it to the gate. The gate then:
   - puts the `merge-gate` label on, meaning "finalized, kept by the gate";
   - draws the pull request back to draft until everything is green. On a repository without
     branch protection, the draft is what keeps the Merge button disabled.
3. **Copilot reviews every pushed version once** (owner's rule, 2026-12-16). The gate asks for the
   current head as soon as it may, the pushes answering threads included; a request that yielded none
   (credits exhausted, request ignored) is tried again on the next head. A head replaced before its
   request went out, while Copilot was queued for an earlier one, is skipped: the request goes to the
   newest. A push to a pull request the gate holds costs a review, so the fixes of one round of threads
   go out in one push. The gate never asks:
   - while Copilot is already queued (a second request would strand in the queue);
   - while a thread is open;
   - while the CI is red;
   - on a work draft.

   Each request names its effort, `copilot-effort`, `lite` by default: GitHub's averages are $0.25 a
   review with Lite and $1.50 with Balanced, and a request that names none pays the account's default,
   Balanced since 2026-09-28. From 1 to 19 November 2026, 69 of the 73 reviews on the gated
   repositories ran at Balanced, and the account's credits came to about 260 a review.

   With `first-review: ruleset`, a repository ruleset asks for the first review, at the effort the
   repository's settings name. The gate gives it 5 minutes, then asks itself; every later version's
   review it asks itself, at once.

   Codex's review stands for Copilot's on the head it read, and Codex is asked for every version Copilot
   cannot review, not only the first (owner's rule, 2026-12-21: Copilot out of credits is exactly when
   each correction needs a reading). Every head, the first or a later one, takes the same path: Copilot is
   asked while its included reviews last; Codex once they are spent (the gate never starts Copilot's paid
   overage itself, except when GitHub does not say how many are left: it then asks Copilot; GitHub's own automatic requests stay under the account's settings, below), or when the
   request fails or stays silent past its timeout. A Copilot review still queued past its timeout may yet
   land beside Codex's.

   GitHub may also ask before the gate does. When the account's automatic review is on (Copilot
   settings → Code review), GitHub requests a review each time a pull request leaves draft, at the
   account's effort. On the hand-over the gate then finds Copilot queued, waits for that review and
   asks nothing. But the gate itself marks the pull request ready once its head is reviewed, and the
   automatic request then reviews that head a second time: the gate does not wait on it, GitHub bills
   it. Keep that setting off, so that every review is the gate's, at the effort it names. On #6, on
   2026-11-19, the request came 2 s after the hand-over and the review said "Review effort: Balanced".
4. **Opening.** When the CI is green, no thread is open and the review is in, the gate:
   - marks the pull request ready;
   - takes the label off;
   - publishes `merge-gate` as success.
5. **Copilot unavailable never keeps the pull request waiting.**
   - The gate reads the quota before asking, and asks Copilot nothing once the included entitlement is
     spent, even where the account permits an overage: that one is billed. An unknown quota never stops a
     request: if Copilot has nothing left, the request is dropped instead, which the next point covers.
   - A request GitHub refuses (a client error: no credits, ineligible repository or account) yields no
     review; an outage fails the run, and the next one asks again. A request it accepts, or one
     already pending, must show up in Copilot's queue within 20 s, or it was dropped.
   - A review still queued after 20 minutes will not come. Should it land after all, dispatch the
     gate on the pull request: nothing Copilot does wakes it, and the sweep no longer visits a pull
     request it opened.

   In all three cases the gate asks Codex. Only when Codex cannot review either (the plan's limit reached,
   the request refused, an error, 20 minutes of silence) does the pull request open unreviewed. One comment
   on it records which head went unreviewed, and both reasons; Codex is not asked again on that head.
   - **No version reviewed**: `merge-gate` is published as failure, "NON relue par Copilot : … · ni par
     Codex : …": a repository whose branch protection requires the status refuses the merge, one without
     shows it red.
   - **An earlier version reviewed**: `merge-gate` is published as success, its description saying that
     this version went unread ("relue sur une version précédente, celle-ci ni par Copilot ni par Codex").
   - **The top of the description says what no bot reviewed** (owner's rule, 2026-12-25): the whole pull
     request, or what changed since the last version reviewed, and why. The gate keeps that block between
     two marks, leaves the rest of the description as it is, and takes the block away once a bot reviews the
     head, or while one still may. A pull request handed back to its author keeps it as it was.
6. **One status, `merge-gate`**, on the head:
   - `success`: the pull request may be merged: its head is reviewed (by Copilot, or by Codex in
     its place) — or an earlier version was and neither Copilot nor Codex could review this one,
     which the description says, or Claude confirmed a local review of it —, the CI is green and no
     thread is open;
   - `pending`: the gate waits on the CI or on Copilot, or Codex is reviewing ("Codex relit");
   - `failure`: the author must act, because the CI is red or a thread is open ("Gardée en brouillon");
     or no version of the pull request could be reviewed ("NON relue par Copilot", the pull request ready
     all the same; a later version left unread is a success, above): merging it then takes a confirmed
     local review, or a decision, an administrator's where branch protection requires the status; or the
     gate's own run failed ("La porte n’a pas pu agir"): a dispatch runs it again.
7. **Taking the label off** hands the pull request back to its author.

## Branch protection

The draft keeps the Merge button disabled only while the gate holds the pull request. Where the
repository's plan allows branch protection, require the `merge-gate` status on the default branch,
beside the CI's own checks, with no approval and administrators not enforced: the gate's success is
then the merge permission, a reviewed pull request merges without anyone ticking "bypass", and a
pull request no version of which was reviewed cannot be merged without a confirmed [local review](#a-local-review) or an
administrator's override
(a later version neither Copilot nor Codex could review merges: an earlier one was), which enforcing
administrators would rule out. FoodMeUp/melba does so since 2026-11-29: `ci-status` and
`merge-gate` required, conversations resolved, administrators not enforced. The private repositories
of a free account (garmlink, filterwise, loudwear) cannot have branch protection: there the draft is
the lock, and the failure status a warning.

A pull request the gate never runs on carries no `merge-gate` status: one a workflow opens with the
`GITHUB_TOKEN`, whose events start no workflow, such as melba's weekly snapshot refresh. It needs
that override, or a dispatch of the gate on it (its `pr` input), which takes it in hand like a pull
request handed over.

### A local review

When neither Copilot nor Codex could review the head (no credits, a request dropped, no answer),
Claude may review it locally and confirm it (owner's rule, 2026-12-25). The confirmation is a comment by the
gate token's owner whose first line is, alone, the mark with the full SHA of the version read:

```
<!-- merge-gate:local-review head=<40 characters> -->
```

What was read, by which model, and what came out of it goes below, for the reader. Then
`gh workflow run merge-gate.yml -f pr=<n>`: a comment wakes nothing. The gate publishes `merge-gate` in
success ("relue en local par Claude"), and the top of the description links to the comment.

- It holds for that version alone: the next push needs its own.
- It comes after the bots, never instead of them: while Copilot or Codex can still review the head, the
  gate has them do it, and the confirmation waits.
- A run that read the pull request just before the comment may write its failure last: dispatch once more.
- It lifts nothing else: a red CI or an open thread still holds the pull request.
- The gate looks for it among the pull request's last 100 comments, and ignores one that someone else edited.
- It is Claude's word: the gate checks who wrote it and which version it names, not that the review took
  place.

## Wake-ups

A run reads the pull request once, decides, acts, and ends. It never waits, apart from the 20 s
spent confirming that a request reached Copilot's queue. It adds no time to the CI either: it runs
beside it, never inside it, and asks Copilot while the CI is still running. Something must therefore
wake the gate each time the state changes:

| Change | Wakes the gate |
| --- | --- |
| push, hand-over, reopening | `pull_request_target` (here `pull_request`): it runs on the default branch, so the pull request shows only the gate's verdict |
| a CI workflow finished | `workflow_run` of the CI workflows |
| Copilot submitted its review, or never answers | the `*/5` sweep, which runs only while a `MERGE_GATE_AWAIT_<n>` repository variable exists; a watcher that sees the review can wake the gate at once with `gh workflow run merge-gate.yml -f pr=<n>` |
| Codex ended its review, or refused it | the `lovable-reviewer` app ([The app](#the-app)); the same sweep otherwise |
| a deployment's commit status settled | the same sweep |
| a thread resolved without a push | GitHub has no workflow event for it: the app ([The app](#the-app)) receives the webhook and, once no thread is open on a pull request the gate holds, dispatches `merge-gate.yml` on it (`src/wake.ts`; one run at a time handles a pull request, a waiting one is replaced by the next, and the one that starts reads the state afresh). On a repository the app does not serve: `gh workflow run merge-gate.yml -f pr=<n>`, or click *Ready for review* |

Nothing Copilot does wakes the gate, nor Codex by itself. A run started by its `pull_request_review` event, or by the
`workflow_run` of its dynamic `Copilot` workflow, waits for an approval and never executes
(`action_required`, measured 2026-10-02). The gate therefore keeps one repository variable per pull
request that waits on Copilot, on Codex or on a deployment's status, and the sweep reads only those.

GitHub fires a `*/5` schedule late: every 10 to 25 minutes in practice. On #1 the gate opened the
pull request 13.6 minutes after Copilot's review. Where an agent watches the pull request, it wakes the
gate the moment the review lands; the sweep is the fallback when nobody watches.

## The Codex review

When Copilot cannot review a pushed version — the first or a later one —, and the CI is not red and no
thread is open, the gate comments `@codex review` on the pull request with `GATE_TOKEN`, so in the owner's
name: that is what starts Codex, on the owner's ChatGPT plan and with no API key. The gate asks once for a
head, says "Codex relit", and ends its run. Measured on 2026-12-25 on three pull requests, from 500 to
14,000 changed lines: one to two minutes.

What the gate reads, all of it written by Codex's own account (`chatgpt-codex-connector[bot]`; what
someone else edited does not count), among the pull request's last 100 comments and its first and last 100
comment reviews:

| Codex wrote | The gate reads |
| --- | --- |
| a review with threads | this head is reviewed; its threads are answered and resolved like Copilot's |
| a comment "Didn't find any major issues", naming the commit | this head is reviewed |
| a comment saying the plan's limit is reached, that no environment or account is set up, or that something went wrong | Codex could not: the pull request opens unreviewed |
| nothing for 20 minutes | the same |

- Only serious findings reach the pull request: Codex posts what it ranks P0 or P1 there, and follows the
  `## Code Review Rules` of the repository's `AGENTS.md`. (On filterwise#203 it posted one P2.)
- A refusal names no commit, nor whom it answers. The gate counts one written after its own request, unless
  someone else called Codex on the pull request from ten minutes before that request on, or Codex's summary
  shows it at work on this head: it then waits for the review, 20 minutes at most.
- An answer that lands once the pull request opened without it still counts: the app wakes the gate, whose
  status and header follow, and threads it opened hold the pull request again. The earlier note stays.
- Codex reviews the head it finds. A push while it reads leaves that review on the earlier version, and the
  gate asks again for the new one.
- Until 2026-12-25 a relay on Lovable credits reviewed in Copilot's place. The reviews it left still count
  for the versions they read. Nothing asks it any more; `LOVABLE_RELAY_URL` and `LOVABLE_RELAY_TOKEN`,
  which older callers hand over, are ignored, and so is a `lovable-review` label or a mention of the app.

### The app

`lovable-reviewer` is a GitHub App, a small service on Railway (`src/server.ts`), named after what it did
before. It reviews nothing. It receives two webhooks GitHub Actions gives the gate no run for, and
dispatches `merge-gate.yml` on a pull request the gate holds:

- Codex's review ended, or Codex refused it (`issue_comment`: Codex edits its summary comment last) — also
  on a pull request the gate already opened without it;
- the last open thread was resolved (`pull_request_review_thread`).

It serves the repositories its `REPOS` variable lists, and needs `APP_ID`, `APP_PRIVATE_KEY` and
`WEBHOOK_SECRET`. The app's settings on GitHub must subscribe it to « Issue comment » and « Pull request
review thread », with read access to issues and pull requests and write access to Actions. While it is down, the sweep still finds Codex's answer, later.

## Install

1. Copy [`templates/merge-gate.yml`](templates/merge-gate.yml) to `.github/workflows/merge-gate.yml`.
   Adapt its one `# ADAPT` line, the names of the CI workflows; pass `required-checks` only when the CI's
   aggregate job is not named `verify`. The caller holds nothing but its triggers, which GitHub requires
   there: the job itself is [`.github/workflows/gate.yml`](.github/workflows/gate.yml), called at `@v1`,
   so a change to its conditions, concurrency or defaults reaches every repository without a pull request.
2. Set the `GATE_TOKEN` repository secret to a token of the repository owner. A classic PAT with
   `repo` and `workflow` scopes is enough. It must be able to read `copilot_internal/user`, so it is
   the token of the account whose Copilot credits pay for the reviews. The caller hands the gate this
   secret by name — never `secrets: inherit`: on
   `pull_request_target` it runs with the default branch's privileges, and a mutable `@v1` reference
   must not receive the repository's other secrets.
3. The `merge-gate` label is created the first time the gate uses it.
4. For [the Codex review](#the-codex-review): install the *ChatGPT Codex Connector* GitHub App on the
   repository's owner, from the Codex settings of the ChatGPT account that pays, and give it this
   repository. Leave Codex's automatic review off: the gate asks, once a version. Without it, Codex
   answers that it is not set up, or nothing, and a head Copilot cannot review opens unreviewed.

The gate's own minutes (a run is billed one minute on a private repository) stay at a handful per pull request. The gate skips these runs before a runner starts:
- pushes to a work draft;
- CI runs on `main`;
- cancelled CI runs;
- the sweep, when nothing waits.

## Development

```sh
pnpm install
pnpm check        # typecheck, tests, build, and dist/ must be the build of src/
```

- `src/verdict.ts` is the whole decision. It is pure, and `test/verdict.test.ts` covers it as a table.
- `src/snapshot.ts` reads a pull request in one GraphQL query. `test/fixtures/*.json` are real answers
  to that query, recorded with `scripts/record-fixture.ts`.
- `src/gate.ts` acts, in an order that leaves a recognizable state if a run dies halfway.
- `src/codex.ts` recognizes Codex's answers; `test/fixtures/codex-answers.json` holds real ones.
- `src/server.ts` and `src/wake.ts` are the app, deployed on Railway from `main`; `dist/` is the action alone.
- This repository gates its own pull requests through the same shared job, with the checked-out action
  (`.github/workflows/merge-gate.yml` calls `gate.yml` with `local: true`). A change is proven on a real
  pull request, or a dispatch, before it is tagged.
- `test/workflows.test.ts` keeps the callers thin: the template and this repository's caller share their
  triggers, and the shared job forwards every input of the action.

## Release

`dist/` is committed; CI fails when it is not the build of `src/`.

```sh
pnpm check
git tag v1.x.y && git push origin v1.x.y
gh api -X PATCH repos/svassaux/merge-gate/git/refs/tags/v1 --raw-field sha="$(git rev-parse HEAD)" --field force=true
```
