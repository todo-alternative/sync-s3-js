# A model of the sync engine

`SyncEngine.tla` is a TLA+ model of `src/engine.js` within one vault: pull,
push and compaction, with devices stopping dead at any point. The TLC model
checker explores every order in which a few devices can take their steps, and
checks that nothing is lost.

It is an experiment, to see what a model finds that the randomized simulation
(`test/simulation.test.mjs`) does not. The two differ in kind. The simulation
runs the real code through a sample of long, random schedules. The model runs
a simplified copy of the design through *all* schedules of a very small case.

**Status: run, at small sizes only** (December 2026, TLC 2.19). See
"Results" below. Its copy of the design passed, and it tells the design apart
from the mistakes it was given.

## Running it

It needs Java 11 or later and `tla2tools.jar`, from the
[TLA+ releases](https://github.com/tlaplus/tlaplus/releases). The jar is not
kept in this repository.

```
TLA_JAR=/path/to/tla2tools.jar spec/check.sh
```

That translates the PlusCal algorithm in a temporary copy, and runs three
sets of checks:

1. **The design as built** (`SyncEngine.cfg`): every property should hold.
2. **Seven deliberate mistakes**, chosen by the constant `Fault`. Five are
   ones the simulation catches, and should fail here too. Two are ones it
   found harmless on a consistent store (`PassGone`, `CompactIncomplete`),
   and should pass.
3. **Probes** (`Probes.cfg`): statements that something never happens, each
   of which should be reported violated, as evidence that the model can
   reach the states the properties are about.

`KEEP_LOGS=1` keeps TLC's output, with the trace for each failure, in
`spec/logs/`.

To work on the model, the [TLA+ extension for VS Code](https://marketplace.visualstudio.com/items?itemName=tlaplus.vscode-ide)
translates and checks from the editor. It writes the translation into the
file, between the `BEGIN TRANSLATION` and `END TRANSLATION` lines; leave that
out of commits, or keep it, but then keep it up to date.

## What is checked

| Property | Meaning |
| --- | --- |
| `Agreement` | When no round is running and nothing is left to do, every device holds every change ever made. |
| `NothingLost` | At every moment, a change a device does not hold is still on its way to it: in an outbox, or in an object it has yet to fetch or is retrying. |
| `NumbersNotReused` | No object in the store has a number beyond what its device has saved as used. |

## How the model follows the code

Each label in the algorithm is one step. Every request to the object store
has a step to itself, so anything another device does can come between two
requests.

| Label | `engine.js` |
| --- | --- |
| `Idle`, `Retry` | `_retry`: one fetch to a step, then the save, then the listing of device folders |
| `Pull` | `_pull`: the listing of one device's objects beyond the cursor |
| `Fetch` | `_pull`: one fetch and merge to a step; the save when that device is done |
| `Push`, `Put`, `Ack` | `_push` and `_write`: claim and save the number; upload; clear the outbox and save |
| `Compact`, `CPut`, `Sweep` | `_compact`: work out `covers` and claim the number; upload; one deletion to a step |
| `Edit` | a change by the user, stored and put in the outbox together |
| `Crash` | a round abandoned at any step: what was in memory is lost |

A failed request and a lost response need nothing of their own. Either way
the round is abandoned, and the next starts from what was saved. That is
`Crash`, before or after the step that made the request.

## What is left out

- **Records.** Changes are numbered, a device holds a set of them, and
  merging is set union. This keeps what the protocol relies on (merging is
  commutative, associative and idempotent) and drops field stamps and clocks.
- **An inconsistent store.** A write or deletion is seen by every later
  listing and read. Weakening this is the next step, not this one.
- **A request that takes effect late**, after the device has gone on to
  something else. Each request happens at its step or not at all.
- **Several tabs on one device.**
- **Junk, and giving up.** A read may return bytes that will not decrypt
  (`Garble`), any number of times, but every object in the store is sound,
  and nothing is ever given up on.
- **Newer formats** (`wait`), and everything in `device-sync.js`: epochs,
  removal of devices, changes of credentials.
- **`since`.** The model may compact after any complete pull, which includes
  every moment the real threshold could choose.
- **Devices joining late.** All start together, with nothing.

## Results

All with two changes by the user, and garbled reads allowed unless noted.

| Case | Outcome |
| --- | --- |
| 2 devices, 2 objects each (`SyncEngine.cfg`) | **Every property holds.** 8.8 million distinct states, all explored, in 20 seconds. |
| 2 devices, 3 objects each (`Larger.cfg`) | **Every property holds.** 716 million distinct states, all explored, in 57 minutes on 12 cores. |
| 3 devices, 2 objects each | **Not finished.** No violation in the first 474 million distinct states (40 minutes), with the queue still growing. |
| 3 devices, 2 objects each, no garbled reads | **Not finished.** No violation in the first 636 million distinct states (58 minutes). |

At two devices and two objects each, `check.sh` gives:

| Mistake | Outcome |
| --- | --- |
| `AckFirst`, `ReuseSeq`, `CoverRetried`, `SkipUnreadable`, `DeleteTooMuch` | `Agreement` violated, each with a trace |
| `PassGone`, `CompactIncomplete` | every property holds, as the simulation found |

All four probes are reached.

**What this does and does not show.** For two devices the design, as
modelled, loses nothing under any order of steps and crashes, within those
bounds. That is a small case: with two devices, one compaction never races
another while a third device reads. **Three devices are out of reach of an
exhaustive search with the model as it stands**; the unfinished runs are
breadth-first, so they cover every behaviour up to about 40 to 50 steps and
none beyond. The model found nothing the simulation had not.

## Next

- **Make three devices tractable.** Local steps that no other device can
  observe (`Rest`, and `Idle` with nothing to retry) could be folded into
  their neighbours, and the number of crashes bounded. Or run TLC in
  simulation mode (`-simulate`), which samples deep behaviours at random
  and gives up exhaustiveness.
- **Weaken the store**: a listing that may leave out recent writes, and a
  write that lands late. This is what the model is for.
- **Several tabs on one device.**
