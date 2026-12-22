---
name: ship-prs
description: Takes this repository's pull requests from "written" to "merged" with few tokens - status of all open pull requests, integration tests on a throwaway database, SECURITY.md citation updates, and independent review sessions. Use when checking, fixing, reviewing or merging pull requests here, or when coordinating several agents or review sessions.
---

# Ship pull requests

CLAUDE.md sets the rules; this is the cheap way to follow them. Run the scripts from a checkout's root
(`D=.claude/skills/ship-prs/scripts`). They print only what matters, so don't add listings around them.

| Need | Command |
|---|---|
| Where every open pull request stands | `$D/pr-status.sh` (or `pr-status.sh 12 15`) |
| Run API integration test files | `$D/testdb.sh . sso.test.ts ssoLinks.test.ts` |
| Fix SECURITY.md line numbers after an edit | `$D/cites.py` to look, `$D/cites.py --write` to apply; then read each CHECK line by hand |

`testdb.sh` gives each file its own fresh database, while CI runs every file on one. If CI fails where
`testdb.sh` passes, suspect data that another file left there.

## Flow

1. Fix on the pull request's own branch, in its own worktree. Run only the test files the change touches;
   CI runs the full suites.
2. When `pr-status.sh` shows green checks, start the review in a separate session with
   [review-prompt.md](review-prompt.md). Put several small pull requests in one session. The first review of a
   security change gets the strongest model; a re-review of a small fix can use a lighter one.
3. Fix what it finds, push, and review the difference in a **new** session. An approval counts only for the
   commit it names.
4. **Merging needs the owner's go-ahead**: CLAUDE.md says never to push to `main` yourself. Check that the last
   verdict covers the current head and that every check is green, then ask, or use a standing go-ahead if the
   owner has given one. There is deliberately no merge script here.
5. Archive the review sessions, and remove the worktrees and branches that were merged.

## Keeping token use low

The cost is mostly the whole conversation being read again on every call, so a long conversation is dearer than
a big file.

- **Coordinating session: at most 400k tokens of context.** Set `autoCompactWindow` to 400000 in the personal
  `.claude/settings.local.json` (ignored by git; a new container needs it again).
- **Child session or agent: at most 250k.** Read `context_usage.used_tokens` with `get_session` before giving a
  child session more work. At 250k or more, don't continue it: have it push its work and write a short handoff
  (branch, commit, what is done, what is left), start a new one from that handoff, and archive the old one.
- Give a self-contained fix to a new agent with a short brief: the branch, the findings, the files, the checks.
  Don't redo its work or read its transcript.
- Make independent calls together in one step, and wait for notifications instead of polling.
- Calls that return a lot whatever you ask for (listing sessions, reading events, archiving many sessions, large
  built-in skills) belong in an agent that reports one line.
- Never save tokens by skipping a check, a review or a failing test's cause.
