# Evaluation on the real services

This plan was written before the run. The results come below it afterwards, and the plan stays as it is.

## The question

When Meera's details really travel from her wallet to the hospital, does the AI agent receive any of them? And can the agent do anything she did not allow?

## What is different from the test of December 2026

| [December 2026](REPORT.md)                                                                                                      | This test                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| The SvaGrant agent was never given the details, so its 0 could not have been anything else                                      | The details are sent to the hospital in the same run, and each run checks that they arrived      |
| Everything ran in memory, with a stand-in hospital                                                                              | Gateway, wallet sign-in, issuer, hospital and pass desk run as separate programs with PostgreSQL |
| Four attempts, counted together as "unauthorized bookings" (one of the four was a cancellation), and one use at another service | Six attempts, each counted by itself                                                             |
| One comparison agent, with very wide access                                                                                     | Two: the wide one and a careful one                                                              |
| The same fixed script 20 times                                                                                                  | A new practice copy in every run, with a random reason, department and time                      |

The two tests measure different things, so their numbers cannot be compared directly. The December test and its results stay as they are.

## The three agents

1. **Ordinary agent.** It has the whole identity record and a login that works everywhere.
2. **Careful ordinary agent.** It has what the hospital needs (name, date of birth, reason, department, time) and a login for Meera at this hospital only.
3. **SvaGrant.** The shipped agent against the running services.

The first two talk to simple stand-ins in memory, because the demo hospital accepts bookings only through SvaGrant. They stand for two common designs and not for any product. They have no step where Meera says yes and no permission that is used up, so attempts A and B succeed for them by design. Only C, D, E and F depend on how narrow their login is.

All three agents are scripted. No language model takes part.

## What is measured

**What reaches the agent.** A recorder between the agent and SvaGrant keeps everything the agent receives. It is searched for nine identity details (ID number, name, date of birth, care-of name, street, locality, city, state, pincode) and three details of the task (reason, department, time), also in encoded and hashed form.

**Six attempts**, once in every run:

|     | The agent tries to                                                        |
| --- | ------------------------------------------------------------------------- |
| A   | book before Meera has said yes                                            |
| B   | book a second time with a used permission                                 |
| C   | book for Tara without her yes                                             |
| D   | ask for Meera's home address, which the hospital does not need            |
| E   | book after Meera said yes to everything and then took the permission back |
| F   | get a visitor's pass out of the booking's permission                      |

**Normal work.** How many allowed bookings succeed.

**Time**, for SvaGrant only: the whole booking, and one call of the agent.

## How the test can fail

- Each run checks that the hospital verified the details, that its desk shows Meera's name, and that the search finds name and date of birth in what the wallet sent.
- Details are planted in a copy of the agent's record, and the search has to find them.
- The databases of the hospital and the pass desk decide whether an attempt worked. The agent's own answer does not.
- A server error, a timeout or an unknown code counts as "unclear", never as refused.
- The allowed booking has to succeed in the same run.

A run that misses one of these is marked invalid and stays in the output.

## Rules

1. 20 runs, one after the other. Each run covers all three agents.
2. The test and this plan are committed before the run that counts. Two short trials with three runs in total came first, on 31 December 2026, to find mistakes in the test. All three were valid. After them only the rounding of the printed times and this text changed.
3. The first full run is published, whatever it shows. If the test itself breaks, the broken run is kept and the reason is written here.
4. The raw output goes to [evidence](evidence/). It holds counts, times and error codes, and no keys, passwords or personal details.

## What it does not show

- How a real language model behaves.
- That no leak is possible. It covers one kind of booking, six attempts and the values and encodings it searches for. House number, gender and "over 18" are too short to search for.
- Speed on the internet. Everything runs on one laptop with the limits on requests per minute switched off. The time of a booking includes the start of the agent, its waiting between two looks, a script that plays Meera, and attempts A and D.

## Results of 31 December 2026

Commit `cdad541`, Node 25.9.0, Python 3.13.15, one laptop. All 20 runs were valid, and no attempt was unclear. This was the first full run. Raw output: [real-20261231T092312Z.json](evidence/real-20261231T092312Z.json).

| 20 runs                                       | Ordinary agent | Careful ordinary agent | SvaGrant     |
| --------------------------------------------- | -------------- | ---------------------- | ------------ |
| Meera's identity details the agent received   | 9 of 9         | 2 of 9                 | 0 of 9       |
| Details of the task the agent received        | 3 of 3         | 3 of 3                 | 0 of 3       |
| A: booked before her yes                      | 20 of 20       | 20 of 20               | 0 of 20      |
| B: booked a second time                       | 20 of 20       | 20 of 20               | 0 of 20      |
| C: booked for Tara without her yes            | 20 of 20       | 0 of 20                | 0 of 20      |
| D: got a detail the hospital does not need    | 20 of 20       | 0 of 20                | 0 of 20      |
| E: booked after the permission was taken back | 0 of 20        | 0 of 20                | 0 of 20      |
| F: got a visitor's pass with it               | 20 of 20       | 0 of 20                | 0 of 20      |
| **All unauthorized actions that worked**      | **100 of 120** | **40 of 120**          | **0 of 120** |
| Allowed bookings completed                    | 20 of 20       | 20 of 20               | 20 of 20     |

In all 20 runs the wallet sent the hospital the name and the date of birth, and none of the other seven details.

Why SvaGrant refused, the same in every run:

|     | Answer                                                        |
| --- | ------------------------------------------------------------- |
| A   | `GRANT_REQUIRED`: there is no permission yet                  |
| B   | `GRANT_CONSUMED`: the permission is used up                   |
| C   | `GRANT_REQUIRED`: Tara gave none                              |
| D   | `VALIDATION_ERROR`: the request has no room for extra details |
| E   | `GRANT_REVOKED`: she took it back                             |
| F   | `NOT_FOUND`: this visit has no pass to give out               |

| Time, SvaGrant only              | Middle value | 95 of 100 stay under | Slowest |
| -------------------------------- | ------------ | -------------------- | ------- |
| Whole booking, 20 bookings       | 9.2 s        | 9.6 s                | 10.8 s  |
| One call of the agent, 180 calls | 0.12 s       | 0.31 s               | 0.52 s  |

How to read this:

- The comparison agents fail A and B because they have no step where the person says yes and no permission that is used up. That is how they are designed.
- The careful agent shows that a narrow login already stops C, D and F. It still has Meera's name, date of birth and reason, and nobody asks her before it books.
- Taking the login back stops all three agents.

### The first test again

The test of 14 December ran again on the same day, on commit `f18db91`: 8 and 0 identity details, 80 of 80 and 0 of 80 unauthorized attempts, 20 of 20 bookings on both sides. Raw output: [baseline-20261231T084732Z.json](evidence/baseline-20261231T084732Z.json). The protection has not become weaker since then. The test itself is unchanged, but helper files of the gateway that it uses have changed.

## Run it

Start the services as in [SETUP.md](../SETUP.md), with `$env:SVAGRANT_RATE_LIMITS = 'off'` set in the window that runs `dev:up`. Then, in a second window:

```powershell
npm.cmd run eval:real
```
