----------------------------- MODULE SyncEngine -----------------------------
(***************************************************************************)
(* A model of the sync engine (src/engine.js) within one vault: pull,      *)
(* push, compact, and a device stopping dead at any point.                 *)
(*                                                                         *)
(* It is a model of the design, not of the code. What it leaves out is     *)
(* listed in README.md beside this file. In brief:                         *)
(*                                                                         *)
(*   - A record is not modelled. The user's changes are numbered 1, 2, ... *)
(*     and what a device holds is the set of changes it has heard of.      *)
(*     Merging is then set union, which is commutative, associative and    *)
(*     idempotent, as merging records is.                                  *)
(*   - The object store is consistent: a write or a deletion is seen by    *)
(*     every later listing and read.                                       *)
(*   - Encryption, junk written by others, giving up on an unreadable      *)
(*     object, newer formats, and several tabs on one device are left out. *)
(*                                                                         *)
(* The engine is the PlusCal algorithm. What happens to it from outside    *)
(* (the user changing something, a device stopping) is in TLA+ after the   *)
(* translation.                                                            *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Dev,       \* the devices
  MaxEdits,  \* how many changes the user makes in all
  MaxSeq,    \* how many objects one device may write
  Garble,    \* TRUE if a read may return bytes that will not decrypt
  Fault      \* "none", or the name of a deliberate mistake (see below)

(***************************************************************************)
(* The deliberate mistakes. Each is one the randomized simulation is known *)
(* to catch, or to find harmless (docs/sync.md, "Verification"). A model   *)
(* that cannot tell them apart from the real design is too coarse to       *)
(* trust.                                                                  *)
(*                                                                         *)
(*   AckFirst           the outbox is cleared before the upload            *)
(*   ReuseSeq           a sequence number is not saved before it is used   *)
(*   CoverRetried       compaction covers an object still being retried    *)
(*   SkipUnreadable     an unreadable object is passed over, not retried   *)
(*   DeleteTooMuch      compaction deletes more than this device merged    *)
(*   PassGone           the cursor moves past a listed object that is gone *)
(*   CompactIncomplete  compaction runs after a pull that was cut short    *)
(*                                                                         *)
(* The last two are the ones found harmless on a consistent store.         *)
(***************************************************************************)
Faults == {"none", "AckFirst", "ReuseSeq", "CoverRetried", "SkipUnreadable",
           "DeleteTooMuch", "PassGone", "CompactIncomplete"}

ASSUME /\ MaxEdits \in Nat /\ MaxSeq \in Nat
       /\ Garble \in BOOLEAN
       /\ Fault \in Faults

Edits == 1..MaxEdits
Seqs  == 1..MaxSeq

Min(S) == CHOOSE n \in S : \A m \in S : n <= m

(***************************************************************************)
(* What the engine keeps per target (engine.js, _loadState):               *)
(*   seq     the last sequence number this device has used                 *)
(*   cursor  for each other device, the last of its objects merged here    *)
(*   retry   for each other device, its objects that could not be read     *)
(* `since` is left out: the model may compact after any complete pull.     *)
(***************************************************************************)
Fresh == [seq    |-> 0,
          cursor |-> [o \in Dev |-> 0],
          retry  |-> [o \in Dev |-> {}]]

States == [seq    : 0..MaxSeq,
           cursor : [Dev -> 0..MaxSeq],
           retry  : [Dev -> SUBSET Seqs]]

(***************************************************************************)
(* Up to which of device o's objects a compaction by a device in state st  *)
(* may say it covers (engine.js, _compact): all it has merged, which is    *)
(* everything up to its cursor except what it is still trying to read.     *)
(***************************************************************************)
Covered(st, o) ==
  LET r == st.retry[o] IN
  IF Fault = "DeleteTooMuch" THEN MaxSeq
  ELSE IF r = {} \/ Fault = "CoverRetried" THEN st.cursor[o]
  ELSE IF Min(r) - 1 < st.cursor[o] THEN Min(r) - 1
  ELSE st.cursor[o]

NoCovers == [o \in Dev |-> 0]

\* The devices are interchangeable, which lets the checker skip states that
\* differ only in which device is which.
DevSymmetry == Permutations(Dev)

(* --algorithm SyncEngine {

variables
  \* The object store. objs[d] is the set of sequence numbers under device
  \* d's folder; body[d][n] is the set of changes in object n.
  objs = [d \in Dev |-> {}],
  body = [d \in Dev |-> [n \in Seqs |-> {}]],
  \* Each device's local storage, which survives a crash: the records, the
  \* outbox, and the engine's saved state.
  replica = [d \in Dev |-> {}],
  outbox  = [d \in Dev |-> {}],
  disk    = [d \in Dev |-> Fresh],
  \* The engine's state in memory during a round. Lost in a crash.
  mem     = [d \in Dev |-> Fresh],
  \* How many changes the user has made so far, on any device.
  made = 0;

\* One device, running rounds of sync for ever. Each label is one step:
\* everything from a label to the next happens at once, and anything another
\* device does, or a crash, comes between steps. Every request to the store
\* is in a step of its own.
process (device \in Dev)
  variables
    todo   = {},        \* _retry: objects still to try again this round
    peers  = {},        \* _pull: device folders listed and not yet read
    peer   = self,      \* _pull: the device being read
    keys   = {},        \* _pull: that device's objects listed and not yet fetched
    sawAll = TRUE,      \* _pull: nothing was left for a later round
    sent   = {},        \* _push, _compact: the changes in the object being written
    covers = NoCovers;  \* _compact: what the new object makes redundant
{
Idle:
  while (TRUE) {
    todo := {k \in Dev \X Seqs : k[2] \in mem[self].retry[k[1]]};

    \* ---- _retry: fetch again each object that could not be read before.
Retry:
    while (todo # {}) {
      with (k \in todo) {
        todo := todo \ {k};
        if (k[2] \notin objs[k[1]]) {
          \* Gone: a compaction elsewhere deleted it.
          mem[self].retry[k[1]] := mem[self].retry[k[1]] \ {k[2]};
        } else {
          either {
            \* Readable at last. Merged durably, then forgotten.
            replica[self] := replica[self] \cup body[k[1]][k[2]];
            mem[self].retry[k[1]] := mem[self].retry[k[1]] \ {k[2]};
          } or {
            \* Still unreadable. It stays in retry.
            await Garble;
          }
        }
      }
    };
    if (\E o \in Dev : mem[self].retry[o] # {}) { disk[self] := mem[self] };

    \* ---- _pull: list the device folders.
    peers := {o \in Dev \ {self} : objs[o] # {}};

Pull:
    while (peers # {}) {
      \* List one device's objects beyond the cursor.
      with (o \in peers) {
        peer  := o;
        peers := peers \ {o};
        keys  := {n \in objs[o] : n > mem[self].cursor[o] /\ n \notin mem[self].retry[o]};
      };
Fetch:
      \* Fetch them in order, one request to a step.
      while (keys # {}) {
        with (n = Min(keys)) {
          if (n \notin objs[peer]) {
            \* Listed, but deleted since. Stop reading this device.
            if (Fault = "PassGone") {
              mem[self].cursor[peer] := n;
              keys := keys \ {n};
            } else {
              sawAll := FALSE;
              keys := {};
            }
          } else {
            either {
              \* Merged durably; only then does the cursor move.
              replica[self] := replica[self] \cup body[peer][n];
              mem[self].cursor[peer] := n;
              keys := keys \ {n};
            } or {
              \* Unreadable: set aside for later rounds, and carry on. The
              \* cursor does not move to it, though a later object may move
              \* the cursor past it.
              await Garble;
              if (Fault = "SkipUnreadable") {
                mem[self].cursor[peer] := n;
              } else {
                mem[self].retry[peer] := mem[self].retry[peer] \cup {n};
              };
              keys := keys \ {n};
            }
          }
        }
      };
      disk[self] := mem[self];
    };

    \* ---- _push: upload the outbox as our next object.
Push:
    if (outbox[self] # {} /\ mem[self].seq < MaxSeq) {
      \* Read the outbox, then claim the number and save that it is claimed.
      sent := outbox[self];
      mem[self].seq := mem[self].seq + 1;
      if (Fault # "ReuseSeq") { disk[self] := mem[self] };
      if (Fault = "AckFirst") { outbox[self] := {} };
Put:
      objs[self] := objs[self] \cup {mem[self].seq};
      body[self][mem[self].seq] := sent;
Ack:
      \* Only what was sent is cleared: a change made meanwhile stays.
      outbox[self] := outbox[self] \ sent;
      disk[self] := mem[self];
    };

    \* ---- _compact: upload everything, then delete what that makes redundant.
Compact:
    if ((sawAll \/ Fault = "CompactIncomplete") /\ mem[self].seq < MaxSeq) {
      either {
        goto Rest;
      } or {
        covers := [o \in Dev |-> IF o = self THEN mem[self].seq
                                             ELSE Covered(mem[self], o)];
        sent := replica[self];
        mem[self].seq := mem[self].seq + 1;
        disk[self] := mem[self];
      }
    } else {
      goto Rest;
    };
CPut:
    objs[self] := objs[self] \cup {mem[self].seq};
    body[self][mem[self].seq] := sent;
Sweep:
    \* One deletion to a step, lowest number first within a folder.
    while (\E o \in Dev : \E n \in objs[o] : n <= covers[o]) {
      with (o \in {x \in Dev : \E n \in objs[x] : n <= covers[x]}) {
        with (n = Min({m \in objs[o] : m <= covers[o]})) {
          objs[o] := objs[o] \ {n};
          body[o][n] := {};
        }
      }
    };

    \* ---- the round is over. The next starts from what was saved.
Rest:
    mem[self] := disk[self];
    todo := {}; peers := {}; peer := self; keys := {};
    sawAll := TRUE; sent := {}; covers := NoCovers;
  }
}

} *)
\* BEGIN TRANSLATION
\* END TRANSLATION

-----------------------------------------------------------------------------
(***************************************************************************)
(* The world outside the engine.                                           *)
(***************************************************************************)

\* The user changes something on device d. The change is stored and put in
\* the outbox in one local transaction (store-js, replica.js).
Edit(d) ==
  /\ made < MaxEdits
  /\ made' = made + 1
  /\ replica' = [replica EXCEPT ![d] = @ \cup {made + 1}]
  /\ outbox'  = [outbox  EXCEPT ![d] = @ \cup {made + 1}]
  /\ UNCHANGED <<objs, body, disk, mem, pc, todo, peers, peer, keys, sawAll, sent, covers>>

\* Device d stops in the middle of a round: the tab is closed, the process is
\* killed, or a request fails and the round is abandoned. What was in memory
\* is gone; what was saved, and what reached the store, stays. A response
\* that is lost is the same thing: the step that made the request has
\* happened and the one after it has not.
Crash(d) ==
  /\ pc[d] \notin {"Idle", "Rest"}
  /\ pc'     = [pc     EXCEPT ![d] = "Idle"]
  /\ mem'    = [mem    EXCEPT ![d] = disk[d]]
  /\ todo'   = [todo   EXCEPT ![d] = {}]
  /\ peers'  = [peers  EXCEPT ![d] = {}]
  /\ peer'   = [peer   EXCEPT ![d] = d]
  /\ keys'   = [keys   EXCEPT ![d] = {}]
  /\ sawAll' = [sawAll EXCEPT ![d] = TRUE]
  /\ sent'   = [sent   EXCEPT ![d] = {}]
  /\ covers' = [covers EXCEPT ![d] = NoCovers]
  /\ UNCHANGED <<objs, body, replica, outbox, disk, made>>

World == \E d \in Dev : Edit(d) \/ Crash(d)

SyncSpec == Init /\ [][Next \/ World]_vars

-----------------------------------------------------------------------------
(***************************************************************************)
(* What must hold.                                                         *)
(***************************************************************************)

TypeOK ==
  /\ objs    \in [Dev -> SUBSET Seqs]
  /\ body    \in [Dev -> [Seqs -> SUBSET Edits]]
  /\ replica \in [Dev -> SUBSET Edits]
  /\ outbox  \in [Dev -> SUBSET Edits]
  /\ disk    \in [Dev -> States]
  /\ mem     \in [Dev -> States]
  /\ made    \in 0..MaxEdits

Made == 1..made

\* Nothing is going on and nothing is left to do: no round is running, no
\* outbox holds anything, no object is waiting to be read again, and no
\* device has an object beyond another's cursor for it.
Quiescent ==
  \A d \in Dev :
    /\ pc[d] = "Idle"
    /\ outbox[d] = {}
    /\ \A o \in Dev : mem[d].retry[o] = {}
    /\ \A o \in Dev \ {d} : \A n \in objs[o] : n <= mem[d].cursor[o]

\* The claim in docs/sync.md: the scheme converges and loses nothing. When
\* there is nothing left to do, every device holds every change ever made.
Agreement == Quiescent => \A d \in Dev : replica[d] = Made

\* A stronger statement of the same thing, true at every moment and not only
\* at rest: a change a device does not yet hold is still on its way to it.
\* Either it is in some outbox, to be uploaded in an object with a new number,
\* or it is in an object that the device has yet to fetch or is retrying.
OnItsWay(d, e) ==
  \/ \E o \in Dev : e \in outbox[o]
  \/ \E o \in Dev \ {d} : \E n \in objs[o] :
       /\ e \in body[o][n]
       /\ n > mem[d].cursor[o] \/ n \in mem[d].retry[o]

NothingLost == \A d \in Dev : \A e \in Made : e \in replica[d] \/ OnItsWay(d, e)

\* A sequence number never comes to mean different content: what is saved as
\* the last number used is never behind an object in the store.
NumbersNotReused == \A d \in Dev : \A n \in objs[d] : n <= disk[d].seq

-----------------------------------------------------------------------------
(***************************************************************************)
(* Checks on the model itself. Each of these is the denial of something    *)
(* that ought to be able to happen, so the checker should report every one *)
(* of them violated, with a trace that shows it happening. If one holds,   *)
(* the model cannot reach the states the properties above are about, and   *)
(* their passing means nothing. Probes.cfg runs these.                     *)
(***************************************************************************)

\* Every device comes to rest holding every change.
NeverSettles == ~(Quiescent /\ made = MaxEdits)

\* The same, after a compaction has deleted something.
NeverSettlesAfterCompaction ==
  ~(Quiescent /\ made = MaxEdits /\ \E d \in Dev : \E n \in 1..disk[d].seq : n \notin objs[d])

\* A reader finds an object it listed already deleted.
NeverFindsOneGone == \A d \in Dev : ~(pc[d] = "Fetch" /\ ~sawAll[d])

\* An unreadable object is deleted by a compaction elsewhere while a device
\* is still retrying it.
NeverLosesARetriedObject ==
  \A d \in Dev : \A o \in Dev : \A n \in mem[d].retry[o] : n \in objs[o]

=============================================================================
