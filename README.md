# merge-gate

A GitHub Action that keeps a finalized pull request **in draft** until three things hold on its head:
the CI is green, Copilot has reviewed it, and no review thread is open. Then it marks the pull request
ready, which unlocks the Merge button. When Copilot is out of credits, or does not answer, on any
pushed version — the first or a later one —, the gate has the Lovable relay review it in its place,
on Lovable credits, where the repository hands it the relay's secrets ([The Lovable
review](#the-lovable-review)); without them, or when the relay fails too, it marks the pull request
ready without the review — it never waits on Copilot for ever —, a comment saying which version went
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

   Where the relay's secrets are set, the relay's review stands for Copilot's on the head it read, and
   it reviews every version Copilot cannot, not only the first (owner's rule, 2026-12-21: Copilot out
   of credits is exactly when each correction needs a reading). Every head, the first or a later one,
   takes the same path: Copilot is asked while its included reviews last; the relay reviews once they
   are spent (the gate never starts Copilot's paid overage itself; GitHub's own automatic requests stay
   under the account's settings, below), or when the request fails or stays silent past
   its timeout. A Copilot review still queued past its timeout may yet land beside the relay's.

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
   - The gate reads the quota before asking, and asks nothing once the credits are gone. Gone means
     both allowances: past the included entitlement `remaining` goes negative, but where overage is
     permitted GitHub bills against a second allowance and Copilot is expected to keep answering — so
     the gate keeps asking until that one is spent too. What was read on 2026-10-03:
     `overage_count: 421` of an `overage_entitlement` of 4000, while `remaining` was −422. That a
     review the gate asks for is then billed to that counter is the expectation, not a measurement.
     An answer that permits an overage without sizing it counts as room, because an unknown quota
     never stops a request: if
     Copilot has nothing left, the request is dropped instead, which the next point covers.
   - A request GitHub refuses (a client error: no credits, ineligible repository or account) yields no
     review; an outage fails the run, and the next one asks again. A request it accepts, or one
     already pending, must show up in Copilot's queue within 20 s, or it was dropped.
   - A review still queued after 20 minutes will not come. Should it land after all, dispatch the
     gate on the pull request: nothing Copilot does wakes it, and the sweep no longer visits a pull
     request it opened.

   In all three cases, on a pull request no version of which was reviewed, it is marked ready without the review, and `merge-gate` is
   published as failure, "NON relue par Copilot : …": a repository whose branch protection requires
   the status refuses the merge, one without shows it red. One comment on the pull request records
   which head went unreviewed and why.
   - **A later push** Copilot cannot review, where no relay is set, keeps the review its earlier
     versions had: the pull request opens with `merge-gate` in success, its description saying that
     this version went unread, and the comment records why.
   - **Where the relay is set up**, none of these opens a pull request, whichever version it is. With
     a reviewer app (`reviewer-app`, `lovable-reviewer` by default), the run hands the version to the
     app and ends there: the app reviews it outside Actions, and a later run opens the pull request on
     that review's verdict. With `reviewer-app: ''` and the relay's secrets set, the relay reviews it in
     that run, or in a later one when the run had it review another pull request already, and the gate
     opens it on that review's verdict. The quota then counts as gone
     as soon as the included entitlement is: the relay's credits are already paid for, Copilot's
     overage is billed. Only when the relay fails too (no Lovable credit, token refused, no answer,
     a review GitHub refuses), or stops halfway, does the pull request open unreviewed, and the comment
     names both reasons: in failure when no earlier version was reviewed, in success when one was
     ("relue sur une version précédente, celle-ci ni par Copilot ni par Lovable"), the relay not asked
     again on that head.
   - **The top of the description says what no bot reviewed** (owner's rule, 2026-12-25): the whole pull
     request, or what changed since the last version reviewed, and why. The gate keeps that block between
     two marks, leaves the rest of the description as it is, and takes the block away once a bot reviews the
     head, or while one still may. A pull request handed back to its author keeps it as it was.
6. **One status, `merge-gate`**, on the head:
   - `success`: the pull request may be merged: its head is reviewed (by Copilot, or by the relay in
     its place) — or an earlier version was and neither Copilot nor the relay could review this one,
     which the description says, or Claude confirmed a local review of it —, the CI is green and no
     thread is open;
   - `pending`: the gate waits on the CI or on Copilot, or the relay is reviewing ("Lovable relit");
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
(a later version neither Copilot nor the relay could review merges: an earlier one was), which enforcing
administrators would rule out. FoodMeUp/melba does so since 2026-11-29: `ci-status` and
`merge-gate` required, conversations resolved, administrators not enforced. The private repositories
of a free account (garmlink, filterwise, loudwear) cannot have branch protection: there the draft is
the lock, and the failure status a warning.

A pull request the gate never runs on carries no `merge-gate` status: one a workflow opens with the
`GITHUB_TOKEN`, whose events start no workflow, such as melba's weekly snapshot refresh. It needs
that override, or a dispatch of the gate on it (its `pr` input), which takes it in hand like a pull
request handed over.

### A local review

When neither Copilot nor the relay could review the head (no credits, a request dropped, no answer),
Claude may review it locally and confirm it (owner's rule, 2026-12-25). The confirmation is a comment by the
gate token's owner whose first line is, alone, the mark with the full SHA of the version read:

```
<!-- merge-gate:local-review head=<40 characters> -->
```

What was read, by which model, and what came out of it goes below, for the reader. Then
`gh workflow run merge-gate.yml -f pr=<n>`: a comment wakes nothing. The gate publishes `merge-gate` in
success ("relue en local par Claude"), and the top of the description links to the comment.

- It holds for that version alone: the next push needs its own.
- It comes after the bots, never instead of them: while Copilot or the relay can still review the head, the
  gate has them do it, and the confirmation waits.
- A run that read the pull request just before the comment may write its failure last: dispatch once more.
- It lifts nothing else: a red CI or an open thread still holds the pull request.
- The gate looks for it among the pull request's last 100 comments, and ignores one that someone else edited.
- It is Claude's word: the gate checks who wrote it and which version it names, not that the review took
  place.

## Wake-ups

A run reads the pull request once, decides, acts, and ends. It never waits, apart from the 20 s
spent confirming that a request reached Copilot's queue, and the minutes of a Lovable review. It adds no time to the CI either: it runs
beside it, never inside it, and asks Copilot while the CI is still running. Something must therefore
wake the gate each time the state changes:

| Change | Wakes the gate |
| --- | --- |
| push, hand-over, reopening | `pull_request_target` (here `pull_request`): it runs on the default branch, so the pull request shows only the gate's verdict |
| a CI workflow finished | `workflow_run` of the CI workflows |
| Copilot submitted its review, or never answers | the `*/5` sweep, which runs only while a `MERGE_GATE_AWAIT_<n>` repository variable exists; a watcher that sees the review can wake the gate at once with `gh workflow run merge-gate.yml -f pr=<n>` |
| a deployment's commit status settled | the same sweep |
| a thread resolved without a push | GitHub has no workflow event for it: the reviewer app ([The Lovable review](#the-lovable-review)) receives the webhook and, once no thread is open on a pull request the gate holds, dispatches `merge-gate.yml` on it (`src/wake.ts`; one run at a time handles a pull request, a waiting one is replaced by the next, and the one that starts reads the state afresh). On a repository the app does not serve: `gh workflow run merge-gate.yml -f pr=<n>`, or click *Ready for review* |

Nothing Copilot does wakes the gate. A run started by its `pull_request_review` event, or by the
`workflow_run` of its dynamic `Copilot` workflow, waits for an approval and never executes
(`action_required`, measured 2026-10-02). The gate therefore keeps one repository variable per pull
request that waits on Copilot or on a deployment's status, and the sweep reads only those.

GitHub fires a `*/5` schedule late: every 10 to 25 minutes in practice. On #1 the gate opened the
pull request 13.6 minutes after Copilot's review. Where an agent watches the pull request, it wakes the
gate the moment the review lands; the sweep is the fallback when nobody watches.

## The Lovable review

When Copilot cannot review a pushed version — the first or a later one — and the CI is not red and no
thread is open, the gate holds the pull request ("Lovable relit"), has the relay review it, posts the
review, and decides again on what it left. Just before posting, it reads the reviews again: if
Copilot reviewed this head meanwhile, nothing is posted and Copilot's review stands; one of an earlier
head does not stop the post, this head having no review. The reviewer app reviews each version the
gate hands over (the `relay-review` label, which the app takes off once it has answered, so that the
next version's hand-over wakes it again; it leaves the label on when the pull request has moved on
meanwhile, the gate then taking it off and putting it back for the version it hands over next); on its own, it stands in only for a pull request's first
review, and never relays one Copilot was asked about until 20 minutes of silence, even when the
included quota is spent. Each step spends as much as a relay call allows, many times over:

- **Reading.** Every changed file a person wrote, with its whole content at the head when it fits;
  deleted files, lock files, build output (`dist/`, `vendor/`, `node_modules/`… at any depth; not
  `build/`, as often hand-written), snapshots, binaries and diffs GitHub does not show are named to
  the models but not shown. The files are packed, in path order, into chunks of about 36,000
  characters, one call each; a diff too long for one is split at its hunks, and a hunk at its lines. The diff carries
  the new file's line numbers, so a model cites the line a comment goes on instead of counting. The
  repository's `.github/copilot-instructions.md`, `AGENTS.md` and `CLAUDE.md` go with every call.
- **Search.** Coverage first, then depth (2026-12-14: on a 41-chunk pull request the old order, two
  families on a chunk before the next, ran out of its six minutes on the sixteenth and left the files of
  the other twenty-five unread). Every chunk gets a first reader before any gets a second: Gemini 4 argon
  at medium, GPT-6.2 sol at high effort in its place when that fails. With its findings, the first
  reader of each chunk notes up to 12 facts of its part that another part must agree with (a name, key,
  column, setting or route and how the part spells or fills it, a rule kept in two places, what it relies
  on another file for, a promise its prose makes about code elsewhere). The first readers answer to no
  clock but the review's ceiling (2026-12-21: on a 94-chunk pull request, nine fixed minutes read 18 of
  170 files): a pass over the chunks stops early only when the relay fails on 6 chunks in a row, and the
  chunks still unread get another pass after a pause (1, then 2 minutes; 3 passes at most), the ones no
  pass reached first, while a pass reads something new; each pass starts every model at the top of its
  effort ladder again, so a burst of timeouts in one pass cannot leave the next ones no effort to ask. The
  search as a whole stops 15 minutes before the ceiling (5 in the gate's own job): that time is the
  verification's. Then the depth, in a time sized to its calls (a
  round of 90 s per three calls, at least 10 minutes from the start), all by GPT-6.2 sol: the diff as a whole once for what only shows across files (claims of the
  description, a change made on one path and not its twin) — 90,000 characters shared between the files,
  so on a large pull request only the start of each file, which the review's body says with the share of
  the diff it saw —, the parts compared (2026-12-21: on garmlink #279 that pass saw 7 % of the diff, and
  no call put two parts side by side) — it reads every part's notes, sorted by what they are about and
  in calls of 90,000 characters that break between two subjects, for one thing spelled, valued or
  promised two ways in two parts —, then each chunk it has not read. A relay that read no chunk at all is
  asked nothing more. GPT-6.2 astra, the dearest, searches nothing since 2026-12-24: it read every chunk of
  every version, and was about 78 % of the 3,400 Lovable credits the reviews spent on the 23rd and 24th. The checklist is the
  workspace's `pr-reviewer` one, calibrated on 622 Copilot threads.
- **Verification.** Every candidate is checked against the code of its chunk, by GPT-6.2 astra for the important
  ones — with the lesser ones within 3 lines of them, which may be the same defect —, judged first, and by
  GPT-6.2 sol for the others (so an important finding and a lesser one of the same defect, further apart, are not merged on a first review), each from its top effort again (Gemini in its place when it fails). The verifier keeps
  a candidate, rejects it or merges duplicates, and writes the final comment; a disagreement between two parts is checked against the code of its two sides, and its
  thread names the other one (judged apart from its parts' other candidates, it may repeat one of them). Only a verdict that says no rejects: an important candidate left unjudged — time ran
  out, the relay failed, or the verifier passed over it or answered neither yes nor no — still gets its
  thread, said unverified; a medium one is listed in the body. A verification answered off its format
  goes to the other family, as a failed call does.
- **Posting.** One `COMMENT` review: a thread per kept finding on the line it cites, or the nearest
  line of the diff; minor findings, findings without a line, a second finding on a line and those
  past 25 threads go into its body, as do the files no model could read (the review still counts as the
  pull request's, and the reviewer app continues it on those files: below). A review GitHub
  refuses (422) is posted again with its context-line threads, then all of them, moved into the
  body. The findings its body cannot hold under GitHub's size limit follow it, in comments of their
  own (60,000 characters each, a mention in them defused outside code so that none asks the app for a
  review or notifies anyone; a comment GitHub refuses stops the rest, said in the log and the review's
  line); the list of
  unread files is cut instead, and a continuation reads every file after its last, but those unchanged since the version reviewed before. The review starts with
  `<!-- merge-gate:lovable-review head=… -->`, which is how the next run knows which version the relay
  reviewed — a review by the gate token's owner or by the reviewer app's bot only, as anyone can post one
  on a public repository.
  A run that only watches another run's review never writes over its status, even when it fails: that
  status is the review's lock.
  Nothing is posted when the head moved during the review: the run of the new head reviews that one.
- **Later versions** (2026-12-23: on email-revenge #3 six versions opened 62 threads, the last ones mostly
  points already answered; on the five pull requests measured, half of the threads opened after the first
  review sat on code it had already read). Once a version of the pull request was reviewed, by Copilot or by
  the relay, the review of the next one (`src/history.ts`):
  - *reads only what changed.* A file where no line changed since that version is shown to no model: the body
    counts them, and the calls that read code name them; the cross-file pass is skipped when a single file is read. The files the version before left
    unread, or with a finding left unsettled, and those that cannot be compared are read again whole; so is every file when the pull request changed base meanwhile, as its diff may hold some that version did not. A review
    asked again to finish the unread files reads those it is given, changed or not. When nothing changed, the
    review is posted without a call. What this gives up: a defect an unchanged file only has because another
    one changed is found from the side that changed, or not at all.
  - *remembers.* It reads the review threads of the pull request with their last answers, and which lines
    changed since the version reviewed before, compared file by file at the two versions: GitHub's own
    comparison starts from their common ancestor, which for an amended commit gives back all that commit holds.
    A call has room for part of the threads only: those on its files first, then the newest. The models look first at the changed lines; the
    verifier names the thread that already raises a finding and rejects it when an answer there settles it
    (intended, accepted, left to later work, or fixed and the code shows it), even in a thread still open. An
    answer that decides nothing (none, a question, an acknowledgement) settles nothing, resolved or not. A
    finding it keeps links the thread that got an answer; when the thread is still open, it is said in the
    body only. On a public repository only the answers of its owner, of apps, and of the members and
    collaborators who can write to it count; what a stranger raises is read as such, and holds back no thread
    until someone whose word counts answers it.
  - *opens a thread only on what changed*, within 3 lines, or for an important finding no thread raised yet (one
    closed without an answer that counts raised nothing) — for one nobody verified, only where no thread sits
    on its file. The others are listed in the body and hold nothing. A finding with several places (its other side,
    its duplicates) opens on one that changed. A file counts as changed as a whole when nobody read it at the
    version before, when a finding on it was left without a verdict, past the cap on threads or with no line
    for its thread (another thread held it, or the diff does not hold it), when what changed in it has a
    defect, a minor one aside, that a thread left open raises without naming that file, or when it cannot be
    compared: GitHub does not give its earlier content, it is a link or not UTF-8. A stretch too repetitive to
    align counts as changed too; code that a change of base alone brings into the diff does not.
  - *opens one thread for one defect.* The findings kept are grouped by cause in one last call, with those a
    thread still open raises: a group that holds one of these opens nothing. Another opens its thread at
    one place its findings may open one: where the code changed first, then on an added line, then at the most
    severe finding. That finding speaks for the group, or the most severe the verifier kept when it judged
    this one not; the thread names its places, as many as fit, and counts the others where its text leaves
    room, says which were not verified, and bears the worst severity verified among them. When that call
    fails, or none of a group may open a thread, each finding stands for itself.

  Each review tells the next what it left, in the second line of its body, which GitHub does not show:
  `<!-- merge-gate:left {"unread":[…],"unsettled":[…]} -->`, a list being `null` when it is too long to
  hold. A review without that line, from a gate older than it, counts every file as changed, once.

  The first review of a pull request writes that line and does nothing else of this: it stays as complete as
  described above.

The relay is Lovable's hosting behind Cloudflare: a call it has not answered in about 126 s never
will (524). Hence many bounded calls, each one effort lower after a timeout (two timeouts at one effort
and the next calls of their kind start lower), the calls over the whole pull request — the cross-file pass, the comparison, the grouping — from medium in a kind of their own (2026-12-21, garmlink #279: at high they timed
out 4 times in 4, and their timeouts took high away from every chunk's second read), at most three at once in a
review, and at most two reviews at once in the reviewer app (the others wait their turn): six calls at
the most, a moderate rate as Lovable's terms ask. The verification gets a round of 90 s per three
batches from the end of the search, at least 12 minutes from the start. No call at all starts past the
review's ceiling: 3 hours for the reviewer app, 15 minutes in the gate's own job (its search stops at 10), whose timeout is 20 minutes, so a run has the relay review one pull request at
most; another one waits, held, for a
later run ("relecture Lovable à venir"). Other runs know a review is in flight by the "Lovable relit"
status the reviewing run writes before starting, younger than that timeout, and leave it as it is. In
the usual case only: GitHub offers no atomic lock, so two runs that read the pull request in the same
seconds may both start one. GitHub out, out of reach or throttling fails the run, and a later run
reviews again; a review or a file list GitHub refuses, or lists in part (it stops at 3,000 files),
counts as the relay's failure. On the relay's side, a call that fails costs that call alone: the
review goes on with the others and names the files none could read, a search answered off its format
counts as failed, and a relay that answers no search at all is its failure — never a hold, as
a Lovable outage must not keep the pull request waiting. A 402 (no Lovable credit) or a refused token stops the
review at once: what it had found is posted for information, without the mark, and the pull request
opens unreviewed as above.

Measured on 2026-11-19, dry runs on pull requests Copilot had reviewed:

| Pull request | Files | Calls | Tokens read → written | Time | Threads | Copilot's threads found |
| --- | --- | --- | --- | --- | --- | --- |
| merge-gate #5 | 6 (+1 build) | 15, no failure | 156 k → 24 k | 221 s | 4 | 1 of 2; on the other's lines, a neighbouring defect |
| filterwise #167 | 17 | 29, no failure | 382 k → 30 k | 263 s | 8 | 3 of 4 (missed: a migration an older one breaks, outside the diff) |
| merge-gate #5, again, with the build named to the models | 6 (+1 build) | 18, one timeout | 179 k → 31 k | 312 s | 5 | the first run's false "the build is not updated" gone |

### Asking for it on a pull request

Anyone who can write to the repository asks the `lovable-reviewer` app for a review of the current head,
the way Copilot is asked:

- **a comment that mentions `@lovable-reviewer`** in its own words — not in a quote (its lazy lines
  included), a code block, a code span or an HTML comment, read by Markdown's rules;
- **or the `lovable-review` label**. The app takes it off once it has the request, so adding it again asks
  again. It is not `relay-review`: that one is the gate's hand-over, added with the owner's token, and the
  app treats it as before (the stand-in, by the rules above).

The app puts 👀 on the comment that asked, then posts its review a few minutes later; a request that
arrives while the app is busy with the same pull request waits for that work, and one whose head moved
during the review reviews the new head. Like any later version's, it reads only the files changed since a version already reviewed, by Copilot or by the app. It reviews whatever Copilot did, a work draft included, **once
per head** — with its continuations: when the head's latest review of the app names files under « Non
relus » (the relay failed on them, pass after pass, or the search's time ran out), asking again reads
those, and every file changed since the version reviewed before that sorts after the last one listed when GitHub's size limit cut the list (it is in path
order), in a review of its own mark that says so and skips the whole-diff pass the first one made. A file
split across chunks is read whole again, so a line a review of the head already holds a thread on gets
no second one: its finding goes to the body. An asked review that read some files and left others unread
continues itself the same way two minutes later, up to four rounds in all, and stops when the head moves. Asked again on a head it read whole (asked or standing in), it says so in a comment and spends
nothing. Anyone else's request is ignored, without an answer. A request lives in the service's memory
until its review is posted: a restart in between (a deploy) loses it, and it is asked again by hand; one
that cannot start (GitHub not answering, say) says so in a comment.

The stand-in review is **continued by the app on its own**: when the latest review of the app on the head,
standing in for Copilot, names files under « Non relus », the app's next look at the pull request (its
sweep, every 5 minutes, or a webhook) reads those, the same way, in a review of the stand-in's mark — up
to four reviews of the app on a head, never once Copilot reviewed, never on a pull request its author took
back as a work draft (a draft the gate holds is continued), and not again in that process once a continuation
of the head failed or threw, asked or not (an unasked one then posts no failure comment: the gate already
counts the review). A review that waited for one of the two slots is decided again once it has it, on the
pull request as it is then, and its GitHub token is renewed while it runs. The gate may
have opened the pull request before a continuation is posted: its threads hold the pull request like
anyone's, without waking the gate (`gh workflow run merge-gate.yml -f pr=<n>` does). The gate's own job,
which stands in where the app is not installed, does not continue its review.

An asked review **replaces nothing**. It carries its own mark, which the gate does not count: the gate
still asks Copilot on the finalized pull request, and the app still stands in for Copilot when the rules
above say so. Its threads hold the pull request like anyone's — but nothing wakes the gate when it is
posted, so on a pull request the gate already opened, the status stays as it was until the next CI run or
dispatch. A failed asked review says so in its own comment, which the gate does not read either.

The app needs the **Pull request**, **Issue comment** and **Pull request review thread** webhook events,
and the pull requests (write), actions (write: it dispatches the gate when the last thread of a pull request
the gate holds is resolved without a push), issues and metadata (read) permissions; the service's `REPOS`
variable lists the repositories it serves. A permission added to the app reaches an existing installation
only once its owner approves it: until then the app cannot dispatch the gate there, and a last thread
resolved before that approval stays without a run — `gh workflow run merge-gate.yml -f pr=<n>` wakes it.

`scripts/lovable-review.ts` runs the review of any pull request by hand and prints the review instead
of posting it; `--unread` reads only the files the latest review of the app (or of the script, with the
same token) on that head left unread, as a continuation does. The app's sweep decides pull request after
pull request without waiting on a review in flight: a large pull request's review no longer holds the
others back, each pull request still reviewed once at a time, two reviews at once at most.

**Never on a repository that holds customers' data**: the relay sends the diff and the files to
Lovable's AI gateway. Code alone may go — Melba's included, since 2026-11-19.

## Install

1. Copy [`templates/merge-gate.yml`](templates/merge-gate.yml) to `.github/workflows/merge-gate.yml`.
   Adapt its one `# ADAPT` line, the names of the CI workflows; pass `required-checks` only when the CI's
   aggregate job is not named `verify`. The caller holds nothing but its triggers, which GitHub requires
   there: the job itself is [`.github/workflows/gate.yml`](.github/workflows/gate.yml), called at `@v1`,
   so a change to its conditions, concurrency or defaults reaches every repository without a pull request.
2. Set the `GATE_TOKEN` repository secret to a token of the repository owner. A classic PAT with
   `repo` and `workflow` scopes is enough. It must be able to read `copilot_internal/user`, so it is
   the token of the account whose Copilot credits pay for the reviews. The caller hands the gate this
   secret, and the relay's two of step 4 where they are set, by name — never `secrets: inherit`: on
   `pull_request_target` it runs with the default branch's privileges, and a mutable `@v1` reference
   must not receive the repository's other secrets.
3. The `merge-gate` label is created the first time the gate uses it.
4. Optionally, for [the Lovable review](#the-lovable-review): set `LOVABLE_RELAY_URL` (the relay's
   address, a secret because a public repository's run logs are public) and `LOVABLE_RELAY_TOKEN` (a
   relay token for this caller; its calls are logged as `merge-gate:<repository>`). Both or neither.

The gate's own minutes (a run is billed one minute on a private repository; one that has the relay
review a pull request, up to twenty) stay at a handful per pull request. The gate skips these runs before a runner starts:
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
- `src/review.ts` is the Lovable review: `src/diff.ts` shapes what it reads, `src/prompts.ts` what it
  asks, `src/history.ts` what the versions before left it, `src/relay.ts` calls the relay. `test/review.test.ts` runs it on a real patch with a fake
  relay; `test/relay.test.ts` parses the relay's real answers.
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
