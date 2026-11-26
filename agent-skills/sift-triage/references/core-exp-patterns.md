# CORE and EXP Linear patterns

## Dataset and interpretation

Snapshot: 2026-07-16. Data was paginated through Linear MCP with archived issues included.

| Team | Full history | Date range | Last 365 days | Active, non-archived | Archived |
|---|---:|---|---:|---:|---:|
| CORE | 1,237 | 2021-02-16–2026-07-15 | 301 | 48 | 970 |
| EXP | 1,466 | 2021-01-10–2026-07-16 | 677 | 102 | 838 |

Resolution is `completedAt - createdAt`; cycle time is `completedAt - startedAt`. Linear MCP does not expose status-transition history or custom-field filters, so queue-stage dwell times cannot be reconstructed exactly. Descriptions returned by `list_issues` may be truncated; use `get_issue` for candidate validation.

Archived and `Migrated` issues are valuable precedent but must not be mixed into active aging baselines. Doing so inflates open-age percentiles into the 800–1,000-day range.

## Current throughput and priority patterns

| Metric, last 365 days | CORE | EXP |
|---|---:|---:|
| Issues created | 301 | 677 |
| Completed | 187 | 435 |
| Median create-to-complete | 7.1d | 9.9d |
| P90 create-to-complete | 82.8d | 70.9d |
| Median start-to-complete | 4.5d | 5.7d |
| P90 start-to-complete | 62.8d | 29.1d |
| No labels | 45.5% | 50.7% |
| Duplicate outcomes | 8 (2.7%) | 42 (6.2%) |

Priority resolution medians:

| Priority | CORE | EXP |
|---|---:|---:|
| Urgent | 4.7d (P90 26.6d) | 6.9d (P90 21.7d) |
| High | 17.4d (P90 99.9d) | 12.9d (P90 51.1d) |
| Medium | 6.8d (P90 84.2d) | 16.3d (P90 55.0d) |
| Low | 16.0d (P90 41.4d) | 55.0d (P90 69.1d) |
| None | 6.2d (P90 70.7d) | 8.9d (P90 71.9d) |

Urgent work resolves fastest in both teams. High priority is not necessarily faster than medium because it contains larger scoped work. Use impact to set priority; do not predict urgency from expected duration.

## Label usage

### Recent labels and combinations

CORE last 365 days:

- `Bug`: 151; completed median 4.7d, P90 26.8d.
- No labels: 137.
- `Migrated`: 18; `Story`: 6; these are historical/import signals.
- Common combinations: `Bug` alone 136, `Migrated + Story` 6, `Bug + Migrated` 5.
- Newer component/workflow labels are sparse: `BE` 4, `LOW_PRIO` 4, `HIGH_PRIO` 3, `TMv2` 2, `RESEARCH` 2.

EXP last 365 days:

- `Bug`: 229; completed median 5.9d, P90 51.1d.
- No labels: 343.
- `Migrated`: 39; `Story`: 30; `ld-shopify`: 26; `CRITICAL`: 25; `DESIGN-QA`: 13.
- Common combinations: `Bug` alone 220, `Migrated + Story` 22, `DESIGN-QA` 13, `CRITICAL` 12, `ld-shopify` 10.
- `CRITICAL`: 15 urgent, 8 high, 2 medium; materially correlated with priority.
- CORE priority-mirror labels are not reliable: recent `HIGH_PRIO` included medium/low issues and `LOW_PRIO` included high/none.

### Label convention differences

- Both teams rely heavily on `Bug`, but roughly half of recent work has no labels. Similarity search must include an unlabeled pass.
- CORE's modern labels lean toward pipeline/repository/severity (`TMv2`, `transaction-monitor-2`, `shopify-tracker`, `S2`, `HIGH_PRIO`).
- EXP uses richer app/repository/workflow labels (`ld-shopify`, `CURRENT_APP`, `DATABASE`, `DESTINATION_*`, `CRITICAL`, `DESIGN-QA`, `QA-AFTER-DEPLOY`).
- Historical labels (`Migrated`, `Story`, `Task`, `Subtask`, `BOUNCEBACKED`) dominate old data and should be down-weighted.
- Workflow synonyms and spelling variants exist (`NO-DEPLOY-YET`, `NO_DEPLOY_YET`, `DON'T-DEPLOY-YET`; `DESIGN-QA`, `DESING-QA-NEEDED`). Never synthesize a new variant.

### Complete used-label catalog

Counts are `full history / last 365 days`. Labels with zero recent use are useful for history but should not be copied automatically.

CORE:

```text
666 1/0; ALIN-QA-ENV 10/0; Alin-Tested 3/0; ALL-TMV2-EVENTS 1/0; ARTICLE-NEEDED 3/0;
BanmfjSmsdvMNKwNM 1/0; BC>GA 1/0; BE 6/4; BEFORE-CHRISTMAS 1/0; BIGCOMMERCE 27/0;
BLOCKED 18/0; BOUNCEBACKED 161/0; Bug 419/151; CAPI 1/0; CHECK-TOMORROW 1/0;
CLIENT-SIDE 9/0; CODE_FREEZE_BREAKER 1/1; CURSED! 12/0; DESIGN-QA🔵 1/0;
DEVELOPER-CHECK-AFTER-DEPLOY 1/0; DO-NOT-DEPLOY 1/0; DOC-REQUIRED 22/0; DON'T-DEPLOY-YET 1/0;
ENV 3/0; ENV_ONLY 2/0; ENV_VARIABLE_CHANGE 1/0; EXTENSION 2/0; FE 7/0; FEATURE_FLAG 1/0;
FIX-BY-1-APRIL 1/0; FIX-BY-1-JULY 1/0; GA4 3/0; HAUNTED 1/0; HIGH_PRIO 5/3;
Improvement 1/1; IN_INVESTIGATION 2/1; ld-admin 4/0; ld-news 11/0; ld-shopify-api 2/0;
LEGACY 2/0; LEO-QA_ENV 19/0; LOW_PRIO 6/4; MEDIUM_PRIO 6/1; MERGE_FIRST 1/0;
Migrated 954/18; NO_DEPLOY_YET 4/0; NO-DEPLOY-YET 15/0; NO-TEST-YET 7/0; NOT_TESTABLE 1/0;
QA-AFTER-DEPLOY 2/0; QA-TASK 2/1; Regular 1/0; REQUIRES_DOCS 7/0; REQUIRES_INDEXES 1/0;
REQUIRES_MONGO_INDEX 1/0; RESEARCH 3/2; retest-before-migration-deploy 1/0; S2 2/1; S3 8/0;
S4 5/0; S4-DPD_SPRINT_25 1/0; SERVER-SIDE 5/0; SHOPIFY 20/0; shopify-tracker 15/1;
SLA_TODAY 1/0; SLA-48-HRS 1/0; SLA-This-Sprint 1/0; STAGING 12/0; Story 455/6;
Subtask 24/0; Task 197/2; test-after-deploy 2/1; TMv2 3/2; transaction-monitor 2/0;
transaction-monitor-2 6/1; UNDER_OBSERVATION 1/0; UNTESTABLE 1/0; USER-TESTING-IN-PROGRESS 1/0;
WAITIN_CRON_JOB 1/0; Waiting on FE 1/1; WAITING-ON-GA4APISECRET 1/0; WAITING-ON-PRODUCT 2/0;
WAITING-ON-RECURRING 1/0; WORKS 10/0.
```

EXP:

```text
ADD_TRACKING 1/0; airbrake 2/0; ARTICLE-UPDATE-NEEDED 2/0; ASAP 1/0; audit-checks 2/1;
backend 2/0; BE 5/3; BETA 1/0; BIGCOMMERCE 2/0; BLOCKED 8/1; BOUNCEBACKED 51/0;
Bug 430/229; cherry-pick-to-prod 1/0; Clean-up 1/0; CODE FREEZE 1/1; courses 2/0;
CRITICAL 25/25; CURRENT_APP 5/5; CURSED! 2/0; custom-reports 1/0; DATABASE 4/2;
DEPLOY_AFTER_WA-578 1/0; DEPLOY_CALL 1/0; DESIGN-QA 13/13; DESING-QA-NEEDED 11/0;
DESTINATION_FLOW_GA4 2/0; DESTINATION_GA4 8/1; DESTINATION_GADS 4/4; DESTINATION_SEGMENT 2/2;
DEV-HELP-NEEDED 2/0; devops 4/0; DOC-REQUIRED 3/0; documentations 2/0; DOESN'T-WORK 2/0;
ENV_UPDATES 3/0; FB 1/0; FB-feed 1/0; FE 8/0; free-app 2/2; Improvement 3/2;
Intercom 4/2; INTERNAL-TOOL 2/1; investigation 3/3; ld-admin 15/0; ld-audit-checks 2/0;
ld-bigcommerce 4/0; ld-bigcommerce-frontend 11/0; ld-common 1/0; ld-emails 2/0;
ld-frontend-components-react 2/0; ld-news 142/0; ld-news-api 18/0; ld-onboarding 23/1;
ld-queue 3/0; ld-shopify 26/26; ld-shopify-api 15/1; ld-sync 1/1; ld-watcher 1/0;
legacy 2/2; LEO-QA_ENV 1/0; LEO-TEST 3/0; Migrated 825/39; MOBILE 2/1;
NO-DEPLOY-YET 5/3; NO-TEST-YET 1/0; ON-HOLD 7/0; QA-AFTER-DEPLOY 4/3; refactoring 7/0;
Regular 1/0; REVERTED 2/0; S2-MAJOR-BUG 4/0; S3 8/0; S4 5/0; security 2/0;
settings 2/2; shopify-tracker 1/0; SLA-72-HRS 1/0; SLA-This-Sprint 6/0; SOURCE_FLOW 4/0;
Story 408/30; SUB_BACKUP_BEFORE_MERGING 1/0; Subtask 26/8; Task 189/0; tech-dept 22/0;
technical-proposal 1/0; UI-ONLY 2/2; uk-age 1/0; UPDATE_FIGMA 1/0; WORKS 25/0.
```

## Routing signals

Discriminative title terms from the last 365 days:

| CORE-weighted | EXP-weighted |
|---|---|
| customizer/customiser, TMv2, checkout, tracker | billing, paywall, charge/payment |
| metafield(s), mappings, UTS, reconciliation | install flow, uninstall, dashboard |
| purchase/cart/ATC, event firing | connection(s), app state, settings |
| Redis, server-side/client-side, Microsoft Ads | Intercom, survey, invoice, plan/overage |
| Shopify Markets data behavior | embedded app, UI/component/copy |

Routing is layer-based. Identical topics can exist in both teams. Cross-team examples include missing Google Ads conversions and `segment.disabledEvents`; a settings/UI failure belongs in EXP, while a correctly saved setting that fails in event processing belongs in CORE.

## Search behavior and reliable filter sets

### Confirmed behavior

- Search matches title and description semantically; quoted text is not a guaranteed exact phrase.
- Unique account/store IDs are precise. A tested shop ID returned one exact issue.
- Customer-name search is broad and can return lexical/semantic false positives.
- `segment.disabledEvents` ranked the exact tickets first but returned dozens of general Segment issues.
- A broad `missing conversions Google Ads` search returned 152 candidates across the workspace, 42 in CORE, and 52 when filtered by `Bug`.
- Multi-filter calls are conjunctive when IDs resolve correctly.
- Duplicate project names are dangerous. `project: "Bug Reports"` resolved to an EXP-only project and returned zero CORE results despite known matches.

### Project IDs observed at snapshot

- Shared CORE/EXP `Bug Reports`: `b5492ac3-5b8f-448c-ac73-936ebd5a3e4d`.
- EXP-only `Bug Reports`: `3f374006-6e68-4d45-b57e-1aa6a56d8299`.

Resolve IDs at runtime rather than assuming these remain current. With the shared UUID, the tested CORE query returned 23 relevant candidates; with the project name it returned zero.

### Recommended calls

Exact entity:

```json
{"query":"<store/account/connection id>","limit":250,"includeArchived":true}
```

Related bug corpus:

```json
{"query":"<symptom component destination>","team":"Core","label":"Bug","limit":250,"includeArchived":true}
{"query":"<symptom component destination>","team":"Experience","label":"Bug","limit":250,"includeArchived":true}
```

Project-scoped precedent after resolving UUID:

```json
{"query":"<symptom terms>","team":"Core","project":"<project-uuid>","limit":250,"includeArchived":true}
```

Active unassigned backlog:

```json
{"team":"Experience","assignee":null,"state":"backlog","limit":250,"includeArchived":false}
```

Current cycle:

```json
{"teamId":"<team-uuid>","type":"current"}
```

Then use its returned cycle ID in `list_issues`. Reporter and custom fields are not filterable in the current MCP schema; fetch the candidate set and filter those fields locally. Multiple labels cannot be specified in one `list_issues` call; filter one label server-side and intersect the rest locally.

## Similarity and duplicate patterns

- EXP produced 42 duplicate outcomes in the last year versus CORE's 8.
- Of those, confirmed relation targets were same-team for 6/8 CORE and 19/42 EXP; four duplicates crossed CORE/EXP.
- Duplicate relation hygiene is incomplete: 1/8 CORE and 20/42 EXP duplicate-state issues had no `duplicateOf` target.
- Confirmed cross-team examples include `EXP-1930 → CORE-1740`, `EXP-1733 → CORE-1596`, `EXP-1657 → CORE-1568`, and `CORE-1566 → EXP-1524`.
- Exact/near-title clusters recur around missing Google Ads conversions, app embeds, install/billing blockers, login loops, disabled events, and uninstall webhooks.
- Title similarity must be combined with failing layer, identifiers, and customer needs; several similarly titled tickets are project slices rather than duplicates.

Customer linkage often appears as issue-level customer needs rather than workspace `Customer` records. `CORE-1698`, for example, aggregates multiple customer needs and related issues around missing Google Ads conversions. Escalate repeated customer needs even when labels or titles differ.

## Active aging and bottlenecks

Active non-archived age baseline:

| Metric | CORE | EXP |
|---|---:|---:|
| Median | 61.8d | 33.4d |
| P90 | 245.4d | 140.6d |
| P95 | 255.2d | 148.2d |

Status-specific active ages:

| Team/status | Count | Median | P90 | Max |
|---|---:|---:|---:|---:|
| CORE Backlog | 25 | 159.6d | 245.4d | 260.5d |
| CORE Todo | 12 | 18.1d | 57.5d | 262.5d |
| CORE In Progress | 9 | 6.5d | 9.6d | 9.6d |
| CORE Triage | 2 | 5.8d | 9.5d | 10.5d |
| EXP Backlog | 49 | 127.5d | 140.8d | 238.1d |
| EXP Bug reports | 8 | 98.5d | 238.1d | 267.3d |
| EXP Code review | 20 | 2.5d | 3.1d | 83.6d |
| EXP Ready to test | 9 | 8.6d | 9.0d | 10.4d |
| EXP In progress | 3 | 7.4d | 9.2d | 9.6d |
| EXP Triage | 2 | 5.4d | 7.0d | 7.4d |
| EXP Bouncedback | 1 | 115.4d | 115.4d | 115.4d |

For active issues at least 90 days old:

- CORE: 16; 75% no labels, 88% no priority, 94% backlog-type, 31% unassigned, no `BLOCKED` labels or `blockedBy` relations.
- EXP: 41; 85% no labels, 90% no priority, 98% backlog-type, 39% unassigned, no `BLOCKED` labels.
- The dominant pattern is unmanaged or intentional project backlog, not explicit dependency blocking.
- EXP aging clusters heavily in `Engineering Roadmap`, `Paywall migration`, and `Expired tokens handling`; review them as project scope rather than isolated incidents.
- Old customer bugs are a separate risk class: repeated customer needs on an aging issue should override the “just backlog” interpretation.

## Intake spikes and workflow bottlenecks

- CORE intake increased in April–June 2026 (42, 30, 37), mainly `Bug Reports` and `Event customiser`, with 18–22 `Bug` labels per month.
- EXP peaked in November 2025 (82), February 2026 (84), and March 2026 (85). These correspond to Embedded app/design QA, Paywall migration, Engineering Roadmap, and Bug Reports—not a clean seasonal effect.
- July 2026 EXP shifted to a concentrated `ld-shopify` program: 53/73 issues were reported by one program owner, with 19 in code review and 9 ready to test. Volume spikes may represent project decomposition rather than incident volume.
- Queue bottlenecks should therefore be detected by state age and cluster context, not raw monthly counts alone.

## Refresh procedure

Recompute this reference when team workflows or labels materially change, and at least quarterly:

1. Paginate `list_issues` for CORE and EXP with `includeArchived: true`.
2. Analyze full history and trailing 365 days separately.
3. Exclude archived/completed/canceled/duplicate issues from active age.
4. Refresh label counts/combinations, priority resolution, active status ages, duplicate relations, project IDs, and routing n-grams.
5. Record the snapshot date and limitations; never overwrite empirical findings with undocumented assumptions.
