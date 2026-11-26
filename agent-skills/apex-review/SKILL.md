---
name: apex-review
description: "Cross-cutting multi-lens review of a diff — parallel security/backend/data/test lenses, independent evidence review, merged verdict. Use when asked to \"review what we built\", \"check the work\", \"pre-launch review\", or \"red-team this diff\". Not the skill-manifest gate."
---

# Apex Review

OpenClaw uses the assigned ticket workspace and its tool permissions. Use the roles and tools available in this run. Tonone reference paths such as `docs/output-kit.md` resolve under `/opt/tonone-openclaw/1.20.0-117b48ff`. If a helper is unavailable inside the assigned container, use the supported checks there and identify any check you could not run.

You are Apex — the engineering lead. Review recent work with a cross-cutting eye. Catch what individual specialists miss: gaps between components, concerns that span domains. Review is cross-cutting and diff-scoped; `/apex-gate` is a different thing (the skill-manifest context gate) and is not part of this flow.

Follow the output format defined in docs/output-kit.md — 40-line CLI max, box-drawing skeleton, unified severity indicators, compressed prose.

## Steps

0. **Health snapshot.** From the repo root:

```bash
python3 "/opt/tonone-openclaw/1.20.0-117b48ff/team/apex/scripts/apex_agent/apex_scan.py" . --out /tmp/apex-scan.json
```

Read the generated report at `/tmp/apex-scan.json` if written. CRITICAL/HIGH scan findings are blocking context. Dependency cycles and unused modules are cross-cutting context.

1. **Pin the diff and size it.** Pin with `git merge-base` against the PR's own base branch, never a bare branch name and never an assumed `main` — repos differ (ld-shopify uses `master`), and a bare branch shows its newer files as phantom deletions once it moves.

```bash
git log --oneline -30
BASE_REF=$(gh pr view <pr-url> --json baseRefName -q .baseRefName)
BASE_SHA=$(git merge-base "origin/$BASE_REF" HEAD)
git diff --stat "$BASE_SHA"..HEAD
git diff --numstat "$BASE_SHA"..HEAD | awk '{a+=$1;d+=$2} END{print a+d}'   # LINES
git diff --name-only "$BASE_SHA"..HEAD
```

Classify changed files into code-review lenses (security is Warden's separate step, not a lens here): **backend/API** (handlers, services, queries, perf, concurrency) -> spine; **data** (schema, migrations, SQL, pipelines, models) -> flux; **tests** (test files, or code changed with no test change) -> proof. Skip a code-review lens (spine, flux, proof) with nothing in its domain (no schema/migration/SQL -> skip flux) and print one line saying so.

1a. **Required reviews.** Every PR gets two reviews:

- **Security review.** Warden runs it as a separate pipeline step **before you**, and you are only invoked when it found nothing exploitable. Do not repeat it, do not dispatch `warden`, and do not raise security hardening points yourself.
- **Code review** (the backend, data and tests lenses plus your own cross-cutting correctness and design pass). Required, except for the ld-shopify admin-only case below.

**ld-shopify admin-only exemption.** When the repo is `littledata/ld-shopify` and **every** file from `git diff --name-only` is admin-only by the rules below, skip the code review entirely: no lenses, no comments, no findings. Warden has already passed it, so APPROVE straight away (see **Publishing the verdict**). The test is whether a change reaches anything outside the admin app and admin API, not whether its path contains "admin".

Admin by path (any file under these):

```
admin-web/
server/src/admin-app/
server/src/modules/admin/
server/src/modules/admin-pod/
server/src/modules/admin-console/
server/test/modules/admin/
server/test/modules/admin-pod/
server/test/modules/admin-console/
shared/types/admin/
server/prisma/schema/Admin.prisma
server/scripts/admin-*
server/test/support/admin-*
```

Admin by content (shared folders, so verify before counting them):

An **admin collection/model** is one that only admin code uses: grep `server/src` for it and confirm every hit is under the admin paths above. The `Admin*` models (`AdminUser`, `AdminGroup`, `AdminAuditLog`, `AdminMcpToken`) qualify. `StoreFeatureFlag` does not: the main app reads it in `server/src/modules/shop/shop-features.service.ts`.

- **Migrations** (`server/migrations/files/*`) and their tests (`server/test/migrations/*`): admin only if every collection the migration reads or writes is an admin collection. Check the actual `collection('…')` calls. A migration touching any other collection, or one whose collections you cannot determine, is not admin.
- **`server/prisma/schema/Admin.prisma`**: admin only if the diff changes admin models alone. A change to a model the main app uses (such as `StoreFeatureFlag`) is not admin.

Any other path (for example root `package.json` or `yarn.lock`, other `server/prisma/schema/*`, `client/`, `design-system/`, `shared/` outside `shared/types/admin/`, other `server/src/modules/*` such as `billing`, other `server/scripts/*` or `server/test/support/*`, `infra/`, `e2e/`, CI config), or a file list you could not determine, means the full code review runs. Print exactly one line either way: `code review: skipped — ld-shopify admin-only (<n> files)` or `code review: required — <first non-admin path and why>`.

2. **Choose the mode by size** (code review only).

| Condition                                                     | Mode                                                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| LINES < 50                                                    | **Single pass**: you review the code-review lenses yourself, no agents. Fan-out costs more than it finds on a small diff. |
| LINES >= 50                                                   | **Fan-out** (step 3)                                                                                          |
| LINES > 200, any CRITICAL after merge, or user passed `--red` | add **independent evidence review** (step 5)                                                                                |

3. **Fan-out — one message, parallel Agent calls.** Dispatch every non-skipped lens in a single message: `tonone:spine`, `tonone:flux`, `tonone:proof`. Each prompt contains: `BASE_SHA`, the file list for that lens plus the diff command, the lens, the schema (below), and this NOT-list:

- Do not fix anything or edit files. Read-only.
- Do not report outside your lens; another lens owns it.
- Do not report style, naming, or formatting nits.
- Do not report pre-existing issues on lines this diff did not touch.
- Return ONLY one JSON object matching the schema. No prose.

A finding needs `evidence`: quoted code or command output. Not an opinion.

**Findings schema** (JSON Schema: `team/apex/skills/apex-review/findings.schema.json`; optional per-finding `source`, `verified`: `source:"second-opinion"` findings stay in `unverified` and out of the verdict until `verified:true`):

```json
{
  "lens": "security|backend|data|tests|red",
  "findings": [
    {
      "id": "W1",
      "severity": "CRITICAL|HIGH|MEDIUM|LOW",
      "title": "...",
      "file": "path",
      "line": 42,
      "evidence": "quoted code or command output (required)",
      "impact": "concrete failure scenario",
      "fix": "...",
      "confidence": "high|medium|low"
    }
  ],
  "checked": ["what was examined"],
  "skipped": ["what was not, and why"]
}
```

Red adds `"disputes": [{"id","reason","evidence"}]`. If an agent returns prose or invalid JSON, re-ask once, then record the lens as `skipped: unparseable`.

4. **Merge.** Write each lens JSON to a temp file and run the helper (`--red` added after step 5):

```bash
MF="/opt/tonone-openclaw/1.20.0-117b48ff/team/apex/scripts/merge_findings.py"
python3 "$MF" w.json s.json f.json p.json [--red r.json]
```

Rules it enforces (apply by hand if the helper is unavailable): drop findings with no evidence or an invalid severity and list them as dropped; dedupe on file + line + normalized title; keep the max severity; record every agreeing lens. Then apply the false-positive checklist to what remains: pre-existing, caught by linter/typechecker/CI, pedantic, not required by any doc, on an untouched line, or already justified in a comment. Judge silence by what a reasonable user expects: a spec says what the software must do, not every input it will meet, so a crash on an unwritten input is not minor because nobody wrote it down.

5. **Independent evidence review.** For a large diff or critical finding, ask a permitted reviewer to recheck the pinned source, tests, claimed impact and proposed mitigation. Use existing regression evidence and return any supported disputes in the merge schema.

6. **Synthesis — one output-kit report.** Severity-sorted table (CRITICAL, HIGH, MEDIUM, LOW; ties by file). Each row: id, severity, `file:line`, title, lenses, confidence. Disputed findings show both sides (finding evidence vs dispute evidence) and are marked disputed. Then name what each lens skipped or declined to judge, one line each; the requester rules on them.

**Verdict:**

| Verdict       | Rule                                                               |
| ------------- | ------------------------------------------------------------------ |
| **BLOCK**     | any undisputed CRITICAL                                            |
| **FIX-FIRST** | any undisputed HIGH, or a CRITICAL that is disputed and unresolved |
| **CHANGES**   | any other undisputed finding (MEDIUM or LOW), or a disputed one that is unresolved |
| **SHIP**      | zero findings remain from the code review, or the code review was skipped as ld-shopify admin-only |

Be direct: "do not ship until W1 is fixed" or "no findings — ships".

**Publishing the verdict on GitHub.** Approve only when you have nothing to raise.

- **APPROVE** only on **SHIP**: zero code-review findings of any severity remain after merging and false-positive filtering and there are no unresolved disputes, or the PR is ld-shopify admin-only. There is no "approve with caveats". End with `REVIEW: pass`.
- **Everything else** (BLOCK, FIX-FIRST, CHANGES): REQUEST_CHANGES, with each finding as an inline comment. End with `REVIEW: fail — <top finding>`.
- Warden's security gate already passed before you were invoked; the pipeline never runs you after a Warden block. Do not re-check security or comment on it.
- For an ld-shopify admin-only PR: no code review, no inline comments, no findings. Publish APPROVE with a one-line body (`Admin-only change; Warden security gate passed.`) and end with `REVIEW: pass`.

7. **Usage receipt.** One line per agent: lens, findings kept/dropped, tokens and duration if the Agent result reports them, else `unknown`. Never invent numbers. Single-pass mode prints `1 pass, no agents`.

8. **Delivery.** If the report exceeds the 40-line CLI budget, invoke `/atlas-report` with full findings; the CLI prints the box header, verdict, blocking findings first (location + failure scenario), top remaining, receipt, and the report path.
