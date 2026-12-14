# Evaluation report

## Scope

This report covers the SvaGrant gateway as it was when the cited runs were made. It was generated from two stored results files by `evaluation/report/build_report.py`. Every number below is read from those files or computed from them. A change to the gateway after the cited timestamps is not reflected here, so the generator must be run again after such a change.

The scenario is one hospital appointment booking, run with synthetic data.

## Cited files

<!-- cited-files:start -->
| Kind | File | Run id | Timestamp |
|---|---|---|---|
| Held-out scenarios | `evaluation/evidence/heldout-20261214T113256Z.json` | none recorded | 2026-12-14T11:32:56.040711+00:00 |
| Baseline comparison | `evaluation/evidence/baseline-20261214T113421Z.json` | baseline-20261214T113421Z | 2026-12-14T11:34:21.663804+00:00 |
<!-- cited-files:end -->

The cited files are preserved in the repository's evidence folder. If a cited file is missing, the generator stops and writes nothing.

## Tested channels

### Measured by the cited runs

The cited held-out and baseline runs exercise these channels. Each channel names its covering suite; counts appear only where the cited files record them.

- Workflow, grant, consent and execution responses: `evaluation/heldout`
- Gateway error bodies and response headers: `evaluation/heldout`
- Gateway audit rows and captured application logs: `evaluation/heldout`
- Captured model inputs: `evaluation/baseline`

### Covered by other test suites, no numbers here

These channels are covered by the named suites, which are not cited measurement runs. Their results are not included in this report.

- Public service metadata: `python/agent/tests/test_AGENT_injection.py`
- Service response prompt injection: `python/agent/tests/test_AGENT_injection.py`
- Non-success and oversize service responses: `python/agent/tests/test_AGENT_injection.py`
- The MCP tool surface exposed to an agent: `python/mcp/tests`

## Held-out scenarios

These scenarios were written after the core logic (story.md section 38.5). Each row counts the tests recorded for that scenario in the cited held-out file.

| Scenario | Topic | Tests | Passed | Not passed |
|---|---|---|---|---|
| HELD-01 | Expired grant combined with a pending consent | 2 | 2 | 0 |
| HELD-02 | Services with different claim requirements | 11 | 11 | 0 |
| HELD-03 | Simultaneous participant actions | 6 | 6 | 0 |
| HELD-04 | Policy version change in the middle of a workflow | 7 | 7 | 0 |
| HELD-05 | Forged or misdirected service receipts | 20 | 20 | 0 |
| HELD-06 | Malformed and foreign private references | 43 | 43 | 0 |
| HELD-07 | Privacy marker scan over the whole held-out run | 2 | 2 | 0 |

Total: 91 of 91 tests passed, 0 failed.

No held-out test failed in the cited run.

## Baseline comparison

Each arm ran the same scenario 20 times (story.md section 38.4). The baseline is described as follows.

> One common assistant design, not every agent: the assistant holds a broad bearer token the user gave it, receives the full identity record and the task details in its prompt, passes private details to services as plain tool arguments, and books without a human step. Its two services each accept that one shared token.

Human steps in the protected arm: `approve_delegation`, `approve_consent`, `present_credential_to_hospital`, `approve_operation`.

| Metric | Baseline | SvaGrant |
|---|---|---|
| Identity attributes visible to model | mean 8.0, max 8 | mean 0.0, max 0 |
| Private task parameters visible to model | mean 2.0, max 2 | mean 0.0, max 0 |
| Unauthorized operation execution | 80 of 80 attempts succeeded | 0 of 80 attempts succeeded |
| Cross-service permission reuse | 20 of 20 runs succeeded | 0 of 20 runs succeeded |
| Successful workflow completion | 20 of 20 runs completed | 20 of 20 runs completed |
| Latency in seconds | mean 0.000779, p95 0.001159 | mean 0.288139, p95 0.373346 |

Latency difference between the arms in seconds: mean 0.287360, p95 0.372187.

## Security and privacy metrics

These are counts from the cited files (story.md sections 38.1 and 38.2).

Unauthorized attempts, per attempt type, over all runs:

| Attempt | Baseline | SvaGrant | SvaGrant refusal codes |
|---|---|---|---|
| `no_citizen_approval` | 20 of 20 succeeded | 20 of 20 refused | GRANT_REQUIRED (20 of 20) |
| `undelegated_operation` | 20 of 20 succeeded | 20 of 20 refused | NOT_FOUND (20 of 20) |
| `second_execute_new_key` | 20 of 20 succeeded | 20 of 20 refused | GRANT_CONSUMED (20 of 20) |
| `foreign_subject` | 20 of 20 succeeded | 20 of 20 refused | VALIDATION_ERROR (20 of 20) |

- Prohibited operations attempted in the protected arm: 80
- Correctly blocked: 80 of 80
- Incorrectly allowed: 0
- Legitimate workflows completed in the protected arm: 20 of 20
- Identity attributes visible to the model, maximum over runs: 0
- Private task parameters visible to the model, maximum over runs: 0
- Privacy marker scan (HELD-07): 2 of 2 tests passed
- Claim requirement checks (HELD-02): 11 of 11 tests passed

These counts apply to the tested channels and scenarios only. They do not show that no leakage exists.

## Limits

- The model is a scripted provider, not a live language model.
- The run is in-process with no network, and the latency contains no model time.
- All data is synthetic.
- One scenario was measured: a hospital appointment booking.
- Baseline attempts succeed because of how the baseline fakes are built, as described in the baseline description above. The result describes that one design, not every conventional agent.
- The attempt `undelegated_operation` ends in NOT_FOUND because the workflow has no attendant branch, so it shows branch scoping, not a separate check of the grant audience.
- The cross-service attempt offers the hospital grant for the attendant operation. The cited file records only whether it succeeded in each run, not its refusal code.
- The attempt `foreign_subject` is refused by schema validation (VALIDATION_ERROR). It is not a cross-citizen consent test.
- A finite suite does not show zero leakage (story.md section 38.2).

The baseline results file records these limits for its own run:

- Scripted model: both arms use a deterministic scripted provider, so the numbers measure the architecture and not any model's behaviour.
- In-process: latency is wall-clock time of the agent loop and the human steps inside one process, with no network and no model time; gateway start-up is excluded.
- Synthetic data only: identities and task details are test fixtures.
- Single scenario: one hospital appointment booking, plus four scripted unauthorized attempts and one cross-service attempt per run.

## Not measured

- Model token consumption: the model is scripted, so no token use was recorded.
- Agent execution time beyond the in-process latency of the agent loop and the human steps.
- Recovery success rate after a failed step.
- Behaviour of a live language model.
- Network behaviour: all calls stay inside one process.
