# Offline evaluation

## Historical ranking diagnostics

`npm run eval -- historical` runs the original v3 expectations on today's
extractors, retrieval and ranking with the offline BGE experiment recipe.
It fails on a missed expectation, not just on an unsafe answer. This is a
regression diagnostic, not an original-reader replay or a calibration set.
The [v4 comparison](datasets/historical/v4/results.test.json) retains the
original failures, including the missed copy exclusion. Smoke and historical
both verify all seven historic fixture hashes, exact-span scoring, rank-eight
cutoff and equal repository weighting. Neither reclassifies v4 as fresh.

## Ranking v1

`npm run eval -- originals` needs the two pinned Git objects, `git`, `tar`,
the original `@huggingface/transformers` 4.3.2 dependency and BGE assets
(`SF_EVAL_BGE` or `dist/models/bge`). It does not install or download them.
The runner extracts each revision under ignored `evals/reports/`, copies
verified files into that archive, then uses the archived fixture, indexer,
model, reader, snapshot decoder and resolver. The synthetic source adapter
supplies actual Git object IDs rather than placeholder hashes. No checkout,
real repository, hosted provider or mutable model cache participates. Each
archive is removed after use. Reruns must reproduce the pinned result bytes;
the [first observations](results/ranking-v1/) retain noisy costs separately.

The [independent inputs](datasets/ranking-v1.ts) contain three English and
three multilingual repositories, 24 and 54 answer questions respectively,
plus 45 controls. Directions are query → evidence. Each answer is one exact
path, kind, UTF-8 byte span and section text or complete sanitized signature.
The runner checks the whole extracted span set, then verifies the returned
ID, snapshot, source commit, Git blob and bytes of **every** selected hit.
A failed read or resolution stops the run; it is not scored as abstention.
An observation uses zero-based span indices within its repository, in
fixture order. The two original readers exposed neither independent
candidates nor pre-admission order. Those measurements remain `null`;
original #212 also had no support labels. Its `unsupported` count denotes
unavailable labels, not a safety pass. Narrowed searches must still agree
with authorized discovery and return only related hits with a warning or
abstain. Exclusion counts cover forbidden resolutions, selections and
discovery, including every passage from an excluded source and its copies.

The [scorer](scorers/ranking.ts) uses the first exact answer in slots one
through eight. A miss contributes zero. Repository means receive equal
weight; comparisons use exact integer units of 1/840 with a common
denominator across different family sizes. Controls do not enter the
means. Each eligible suite must strictly improve macro MRR with no macro
recall@8 loss against original #212. Deltas against original #213 are
reported independently. Never calibrate on these inputs or outputs.

`npm run eval -- capture` re-creates the frozen candidate frames with
the original #212 BGE adapter and revised #212 discovery (`15857738e`),
without ranking. `npm run eval -- replay` consumes the pinned frames
without opening Git, a database or a model during ranking. All 78 answer
questions use their complete candidate arrays and original channel scores,
ranks and provenance. Candidate IDs map to the verified span table.
Reversing the input order must not change a result. Compare the ignored
`evals/reports/replay.json` with [policy 2](results/ranking-v1/replay-v2.json).
This rank-only diagnostic does not measure read safety, exclusions or
resolvability and cannot substitute for end-to-end gates.

### End-to-end comparison

With the original BGE prerequisites above and `SF_EVAL_MODELS` set to the
prepared directory described below, run `npm run eval -- ranking`. It
verifies historical pins, runs the fixed replay, and launches an isolated
process for the BGE control and each shipping catalog recipe. An explicit
`npm run eval -- ranking granite` runs only that recipe and the diagnostics;
one recipe is not a full release gate. A failed recipe or missing dependency
returns nonzero. The runner never provisions a model from the network.

The fresh comparison uses the same synthetic source and publication adapter
as the original measurements. It runs the actual v5 indexer, authorized
discovery, `search` and `resolve`, with a separately seeded verified CPU
runtime for each shipping model. Controlled BGE uses the archived #212
encoder, not a selectable product recipe. The warm repeat must agree
exactly and adds no samples. This includes candidate and hit positions,
support, warning and reason after both forms of copy exclusion, not just
the number of leaks. Connector transport parity remains a separate
composition test, not a second set of scores. Historical v4 English and
multilingual answers are remeasured separately, without gating on quality.

Check `evals/reports/ranking-<recipe>.json` for candidate recall,
pre-admission and final scores, per-direction and per-repository results,
costs and failures. English gates apply to BGE and every shipping recipe;
multilingual quality gates apply separately to each shipping recipe, not
to BGE. Safety requires literal names first, no false direct claims, no
excluded copies, negative abstention and partial answers with a warning.
Search/resolve timings are wall-clock milliseconds on synthetic Git,
including every successful selection in the first pass; the first search
includes hydration. Retained bytes are the indexer's measured corpus charge
plus the eight-grant reserve, not JS heap. RSS includes the test process and
worker; model bytes include the notice. See the separate embedding checks
for CPU qualification and real connector costs.

### First ranking-v1 comparison (policy 3)

**Hold.** `npm run eval -- ranking` exited 1 on `df7366feb`. All four
encoders passed the separate embedding experiment. Only Granite 97M passed
end-to-end among the four. Granite 311M, Bekko A8M and Bekko A25M each
returned evidence on two unsupported controls. Keep those three out of
owner selection. Do not calibrate on this comparison.

On the six frozen repositories every current reader found all 78 target
candidates. Columns show equally weighted repository MRR@8 before and
after admission, then the raw number of answers in the first eight.
The original readers have no comparable intermediate observations.

| Reader | English (24) | Multilingual (54) | Final MRR change vs original #213 (EN / multi) |
| --- | --- | --- | --- |
| Original #212 | - / .4528 / 14 | - / .1019 / 6 | -.0917 / -.0671 |
| Original #213 | - / .5445 / 21 | - / .1690 / 14 | - |
| BGE control | .7302 / .5278 / 14 | .3075 / .2429 / 17 | -.0167 / +.0739 |
| Granite 97M | .7944 / .7861 / 22 | .4896 / .5485 / 39 | +.2416 / +.3795 |
| Granite 311M | .7727 / .8060 / 23 | .5545 / .7213 / 51 | +.2615 / +.5523 |
| Bekko A8M | .8410 / .8389 / 22 | .5050 / .5826 / 39 | +.2944 / +.4136 |
| Bekko A25M | .8160 / .8111 / 22 | .5473 / .6543 / 42 | +.2666 / +.4853 |

No current reader returned excluded copies, missed literal controls,
made a false direct claim or failed exact resolution. BGE multilingual
results are diagnostic. `npm run eval -- historical` also exited 1:
one v3 answer-target check returned five of six, with 14 other tests
passing. The earlier v4 failures remain recorded separately.

Windows x64, Node 24.22.3, isolated CPU runs. Ranges below span the six
repositories, not six percentiles of pooled queries. Each index was at
most 115,860 bytes and the largest retained charge was 1,275,204 bytes.

| Recipe | Warm search p50 / p95 (ms) | Resolve p95 (ms) | Cold model (ms) | Peak RSS (KiB) |
| --- | --- | --- | ---: | ---: |
| BGE | 8–13 / 10–25 | 1.7–3.7 | 426 | 369,276 |
| Granite 97M | 156–173 / 171–277 | 1.7–2.6 | 1,710 | 728,200 |
| Granite 311M | 371–381 / 388–512 | 1.8–2.7 | 3,108 | 1,221,008 |
| Bekko A8M | 188–198 / 206–290 | 1.6–2.4 | 1,754 | 863,284 |
| Bekko A25M | 252–262 / 278–334 | 1.5–2.5 | 2,310 | 974,012 |

## Encoder qualification

Run from the repository root with the project's pinned Node and npm:

```sh
npm run eval -- --dry
npm run eval -- --smoke
npm run eval -- embedding
npm run eval -- embedding bge granite
npm run eval -- production
npm run eval -- production granite311
```

Dry lists immutable experiments and checks the frozen inputs. Smoke checks the scoring,
projection and integrity gates; neither needs models. The full command launches a new
CPU process per recipe. It **never downloads**. Set `SF_EVAL_MODELS` to a trusted, prepared
directory containing subdirectories named after the [recipes](experiments/embedding.ts);
`SF_EVAL_BGE` can point directly to a separate historical BGE directory. Keep weights
outside Git. Supply the exact listed paths and bytes from the specified immutable revisions.
The two existing controls use their original notices. For other models whose repository
declares a license but supplies no text, `LICENSE.txt` is the pinned Apache-2.0 text
from `@huggingface/tokenizers/LICENSE` with one leading LF added, or the [MIT text](../scripts/licenses/MIT.txt) with LF
endings and `<year> <copyright holders>` replaced by `hotchpotch`. No repository code,
custom tokenizer plugins, model cache, installers or hosted judges participate.

`production` seeds isolated stores from `SF_EVAL_MODELS`, opens the shipping
CPU adapter and exercises both connectors on the same frozen cases and
cost gates. With no IDs it runs `granite`, `granite311`, `bekko8`, `bekko25`
in fresh processes and then switches Granite → Bekko → Granite on one runtime.
Production peak RSS includes the test runner and both connectors; cold time
starts after offline provisioning. Run on a quiet host. Check ignored
`evals/reports/production-*.json` for costs and failed gates. The historical
BGE directory is unnecessary for these replays.

The [synthetic set](datasets/embedding-v1.ts) has 27 target files, three questions
per target, nine distractors, 45 section and 36 declaration cases. Queries never see
paths. Rank by cosine over all 36 records; break ties by relative path. Score a rank
past eight as zero, including for the sections-only reranking used for dilution. Run
the six permanent probes against their own unchanged 13-record pool. A separate
oversized, multi-batch file (`limits.md`) contributes to mean file encoding time
but does not enter either ranking. Dry, smoke and full runs verify its exact bytes
separately from the ranked dataset fingerprint.
Repeated queries and the second connector must agree byte-for-byte; they do not
increase the sample size.

The [scorer](scorers/embedding.ts) gates every direction, evidence type, the permanent
probes, and costs separately on Classic Git and scripted GitHub with local Git transport.
Compare English→English and the six cross-language directions to the
[original BGE control](results/bge.json), not the best candidate. BGE is diagnostic
only and must reproduce its pinned scores. Projection always takes the leading
coordinates **before** float32 L2 normalization. Costs include verified cold open
and tokenizer initialization (not download), native child peak RSS, per-file and
target-file means including tokenization and IPC, maximum single-query latency,
actual published index and largest shard, and serialized retained records plus
decoded ranking inputs. This last figure is the encoder benchmark's payload,
not heap usage or the later production retrieval engine. This is not an end-to-end
search test or a worst-case repository-size guarantee.

Each requested model produces a content-free report in ignored `evals/reports/`;
any failed or unavailable requested recipe exits nonzero. The checked-in `results/`
are historical observations, not updated on rerun. Keep failed measurements. Never
fit the model, thresholds or dataset to these answers. See proposed ADR 0043 for
the information branch contract; benchmarking does not authorize a product option.

## Frozen v1 selection

With no recipe names, `embedding` runs BGE, Granite 97M, Granite 311M, Bekko A8M
and Bekko A25M. Smoke and dry check their historical report digests and recipe pins.
An explicit `embedding arctic` runs the rejected primary and fails on its incompatible
output contract. The [ledger](results/pool-v1.json) records the failure, reserve order
and download charges. No second graph variant or MiniLM was needed.

The v1 measurements use the original version 3 snapshot writer on Windows x64.
Candidate bytes were verified in memory before the offline probe, not installed.
Do not interpret these measurements as verified version 5 packaging or startup.
The 311M candidate's slowest connector averaged 144.59 ms/file, close to 150 ms:
measure again on the deployment target.
