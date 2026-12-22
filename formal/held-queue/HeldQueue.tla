------------------------------ MODULE HeldQueue ------------------------------
(* The held queue of a draft conversation whose first send failed.          *)
(* Each conversation starts held with items 1..N and the composer draft D.  *)
(* Variant "head" follows src/App.tsx before #409 (merge 317168fb). It      *)
(* stays as a regression check of the loss that #409 fixed.                 *)
(* Variant "fixed" keeps the durable copy until each item is accepted.      *)
(* The other variants are mutants of "fixed" that the checker must reject.  *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Convs, N, MaxCrashes, MaxFaults, MaxEdits, Variant

Variants == {"head", "fixed", "lose_row", "no_persist", "reorder",
             "duplicate", "clear_disk_on_retry", "resend_ambiguous"}

ASSUME /\ Variant \in Variants
       /\ N \in Nat \ {0}
       /\ MaxCrashes \in Nat /\ MaxFaults \in Nat /\ MaxEdits \in Nat

None == 0
D == N + 1
Items == 1..D
Phases == {"idle", "requested", "accepted", "failing"}

VARIABLES
  alive,     \* the app runs; FALSE between a crash and the reopen
  mem,       \* queuedRef: the queue in memory, per conversation
  held,      \* heldQueueConversationIdsRef
  disk,      \* the held_queues row; <<>> means no row
  row,       \* the conversations row exists
  composer,  \* the item in the composer, saved as the conversation draft
  sent,      \* the user messages that the transport stored, in order
  inflight,  \* the item that a send attempt owns
  phase,     \* the state of that attempt
  ff,        \* the item that carries failedFirstSend in its saved JSON
  intent,    \* ghost: the order the user expects, changed only by the user
  crashes, faults, edits

vars == <<alive, mem, held, disk, row, composer, sent, inflight, phase, ff,
          intent, crashes, faults, edits>>

IsHead == Variant = "head"
KeepDurable == ~IsHead
RetryClearsDisk == Variant \in {"head", "clear_disk_on_retry"}
Reconcile == Variant # "resend_ambiguous"
KeepsRowForQueue == Variant # "lose_row"
Persists == Variant # "no_persist"
TakeFromBack == Variant = "reorder"
ConsumeOnDispatch == Variant # "duplicate"

Range(s) == {s[i] : i \in DOMAIN s}
Without(s, x) == SelectSeq(s, LAMBDA y : y # x)
Injective(s) == Cardinality(Range(s)) = Len(s)
InsertAfter(s, x, y) ==
  LET i == CHOOSE j \in DOMAIN s : s[j] = x
  IN SubSeq(s, 1, i) \o <<y>> \o SubSeq(s, i + 1, Len(s))
AsSeq(x) == IF x = None THEN <<>> ELSE <<x>>
\* An accepted item is already in sent.
Pending(c) == IF phase[c] = "accepted" THEN <<>> ELSE AsSeq(inflight[c])
Live(c) == sent[c] \o Pending(c) \o mem[c]

\* saveHeldQueues writes only the held queues. The fixed variant also keeps
\* the copy of a released queue, with its item in flight, until each ack.
Saved(h, inf, m) ==
  IF KeepDurable THEN AsSeq(inf) \o m ELSE IF h THEN m ELSE <<>>

\* set_held_queue writes nothing for a missing conversation row.
Write(c, q) == IF Persists /\ row[c] THEN q ELSE disk[c]

Init ==
  /\ alive = TRUE
  /\ mem = [c \in Convs |-> [i \in 1..N |-> i]]
  /\ held = [c \in Convs |-> TRUE]
  /\ disk = [c \in Convs |-> IF Persists THEN [i \in 1..N |-> i] ELSE <<>>]
  /\ row = [c \in Convs |-> TRUE]
  /\ composer = [c \in Convs |-> D]
  /\ sent = [c \in Convs |-> <<>>]
  /\ inflight = [c \in Convs |-> None]
  /\ phase = [c \in Convs |-> "idle"]
  /\ ff = [c \in Convs |-> 1]
  /\ intent = [c \in Convs |-> [i \in 1..N |-> i]]
  /\ crashes = 0 /\ faults = 0 /\ edits = 0

\* The user sends again from the composer, or edits the head into it first.
\* App.tsx sendMessage before #409: failedFirstIndex puts the item after the
\* failed first one and calls setQueueHeld(id, false) before
\* dispatchNextQueuedMessage; without a failed first item,
\* setQueueHeld(id, false) runs before chat_send.
\* Both release the held copy before the transport accepts anything.
Retry(c) ==
  /\ alive /\ held[c] /\ phase[c] = "idle" /\ inflight[c] = None
  /\ composer[c] # None \/ mem[c] # <<>>
  /\ LET x == IF composer[c] # None THEN composer[c] ELSE Head(mem[c])
         base == IF composer[c] # None THEN mem[c] ELSE Tail(mem[c])
         viaQueue == ff[c] \in Range(base)
         queue == IF viaQueue THEN InsertAfter(base, ff[c], x) ELSE base
         first == IF viaQueue THEN Head(queue) ELSE x
         rest == IF viaQueue THEN Tail(queue) ELSE base
     IN /\ inflight' = [inflight EXCEPT ![c] = first]
        /\ mem' = [mem EXCEPT ![c] = rest]
        /\ disk' = [disk EXCEPT ![c] =
                      IF RetryClearsDisk THEN Write(c, <<>>)
                      ELSE Write(c, Saved(FALSE, first, rest))]
        /\ intent' = [intent EXCEPT ![c] = sent[c] \o <<first>> \o rest]
  /\ held' = [held EXCEPT ![c] = FALSE]
  /\ phase' = [phase EXCEPT ![c] = "requested"]
  /\ composer' = [composer EXCEPT ![c] = None]
  /\ UNCHANGED <<alive, row, sent, ff, crashes, faults, edits>>

\* chat_send stores the user message. The app does not know it yet, so a
\* crash here leaves the acknowledgement ambiguous.
Accept(c) ==
  /\ alive /\ phase[c] = "requested"
  /\ sent' = [sent EXCEPT ![c] = Append(sent[c], inflight[c])]
  /\ phase' = [phase EXCEPT ![c] = "accepted"]
  /\ UNCHANGED <<alive, mem, held, disk, row, composer, inflight, ff, intent,
                 crashes, faults, edits>>

\* sendMessage resolves. The fixed variant drops the item from the queue
\* and from the disk in one step.
Ack(c) ==
  /\ alive /\ phase[c] = "accepted"
  /\ inflight' = [inflight EXCEPT ![c] = None]
  /\ phase' = [phase EXCEPT ![c] = "idle"]
  /\ disk' = [disk EXCEPT ![c] = Write(c, Saved(held[c], None, mem[c]))]
  /\ UNCHANGED <<alive, mem, held, row, composer, sent, ff, intent,
                 crashes, faults, edits>>

\* The finally block of sendMessage drains the queue: dispatchQueuedMessage
\* consumes the item (App.tsx consume) before chat_send.
Dispatch(c) ==
  /\ alive /\ ~held[c] /\ phase[c] = "idle" /\ inflight[c] = None
  /\ mem[c] # <<>>
  /\ LET m == mem[c]
         item == IF TakeFromBack THEN m[Len(m)] ELSE Head(m)
         rest == IF ~ConsumeOnDispatch THEN m
                 ELSE IF TakeFromBack THEN SubSeq(m, 1, Len(m) - 1)
                 ELSE Tail(m)
     IN /\ inflight' = [inflight EXCEPT ![c] = item]
        /\ mem' = [mem EXCEPT ![c] = rest]
        /\ disk' = [disk EXCEPT ![c] = Write(c, Saved(FALSE, item, rest))]
  /\ phase' = [phase EXCEPT ![c] = "requested"]
  /\ UNCHANGED <<alive, held, row, composer, sent, ff, intent,
                 crashes, faults, edits>>

\* The transport refuses the message before it stores it.
\* Head: only a draft-only conversation holds its queue again (firstSendFailed).
\* setQueueHeld(id, true) saves the queue without the failed item, which comes
\* back after the awaits of the catch block (FailRequeue). Once the
\* conversation has a message, nothing puts the failed item back.
\* Fixed: the item goes back to the head and the queue holds again.
FailEffects(c) ==
  IF IsHead
  THEN IF sent[c] = <<>>
       THEN /\ held' = [held EXCEPT ![c] = TRUE]
            /\ disk' = [disk EXCEPT ![c] = Write(c, Saved(TRUE, None, mem[c]))]
            /\ phase' = [phase EXCEPT ![c] = "failing"]
            /\ UNCHANGED <<mem, inflight, ff, intent>>
       ELSE /\ inflight' = [inflight EXCEPT ![c] = None]
            /\ phase' = [phase EXCEPT ![c] = "idle"]
            /\ UNCHANGED <<mem, held, disk, ff, intent>>
  ELSE LET m == <<inflight[c]>> \o mem[c]
       IN /\ mem' = [mem EXCEPT ![c] = m]
          /\ held' = [held EXCEPT ![c] = TRUE]
          /\ disk' = [disk EXCEPT ![c] = Write(c, Saved(TRUE, None, m))]
          /\ ff' = [ff EXCEPT ![c] = inflight[c]]
          /\ inflight' = [inflight EXCEPT ![c] = None]
          /\ phase' = [phase EXCEPT ![c] = "idle"]
          /\ UNCHANGED intent

Fail(c) ==
  /\ alive /\ phase[c] = "requested" /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ FailEffects(c)
  /\ UNCHANGED <<alive, row, composer, sent, crashes, edits>>

\* App.tsx catch block of sendMessage: an empty composer gets the failed
\* message back; else it goes to the head of the held queue as failedFirstSend.
FailRequeue(c) ==
  /\ alive /\ phase[c] = "failing"
  /\ IF composer[c] = None
     THEN /\ composer' = [composer EXCEPT ![c] = inflight[c]]
          /\ intent' = [intent EXCEPT ![c] = Without(intent[c], inflight[c])]
          /\ UNCHANGED <<mem, disk, ff>>
     ELSE LET m == <<inflight[c]>> \o mem[c]
          IN /\ mem' = [mem EXCEPT ![c] = m]
             /\ disk' = [disk EXCEPT ![c] = Write(c, Saved(TRUE, None, m))]
             /\ ff' = [ff EXCEPT ![c] = inflight[c]]
             /\ UNCHANGED <<composer, intent>>
  /\ inflight' = [inflight EXCEPT ![c] = None]
  /\ phase' = [phase EXCEPT ![c] = "idle"]
  /\ UNCHANGED <<alive, held, row, sent, crashes, faults, edits>>

\* Esc, handleCancel. After the transport stored the message, Stop only ends
\* the reply. Before, a draft-only conversation takes the failure path
\* (the catch block does not look at cancelRequested); else the user
\* cancelled that item and the queue goes on.
Stop(c) ==
  /\ alive /\ phase[c] \in {"requested", "accepted"} /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ \/ /\ phase[c] = "accepted"
        /\ inflight' = [inflight EXCEPT ![c] = None]
        /\ phase' = [phase EXCEPT ![c] = "idle"]
        /\ disk' = [disk EXCEPT ![c] = Write(c, Saved(held[c], None, mem[c]))]
        /\ UNCHANGED <<mem, held, ff, intent>>
     \/ /\ phase[c] = "requested" /\ sent[c] = <<>>
        /\ FailEffects(c)
     \/ /\ phase[c] = "requested" /\ sent[c] # <<>>
        /\ intent' = [intent EXCEPT ![c] = Without(intent[c], inflight[c])]
        /\ inflight' = [inflight EXCEPT ![c] = None]
        /\ phase' = [phase EXCEPT ![c] = "idle"]
        /\ disk' = [disk EXCEPT ![c] = Write(c, Saved(held[c], None, mem[c]))]
        /\ UNCHANGED <<mem, held, ff>>
  /\ UNCHANGED <<alive, row, composer, sent, crashes, edits>>

\* handleEditQueued moves a queued item to the composer.
Edit(c, k) ==
  /\ alive /\ edits < MaxEdits /\ composer[c] = None /\ k \in Range(mem[c])
  /\ LET m == Without(mem[c], k)
     IN /\ mem' = [mem EXCEPT ![c] = m]
        /\ disk' = [disk EXCEPT ![c] = Write(c, Saved(held[c], inflight[c], m))]
  /\ composer' = [composer EXCEPT ![c] = k]
  /\ intent' = [intent EXCEPT ![c] = Without(intent[c], k)]
  /\ edits' = edits + 1
  /\ UNCHANGED <<alive, held, row, sent, inflight, phase, ff, crashes, faults>>

\* handleDiscardQueued: when the last item goes and the draft is empty, the
\* empty draft deletes the draft-only row (save_conversation_draft), and the
\* foreign key cascade deletes its held_queues row.
Discard(c, k) ==
  /\ alive /\ edits < MaxEdits /\ k \in Range(mem[c])
  /\ LET m == Without(mem[c], k)
         gone == m = <<>> /\ composer[c] = None /\ sent[c] = <<>>
                 /\ inflight[c] = None
     IN /\ mem' = [mem EXCEPT ![c] = m]
        /\ row' = [row EXCEPT ![c] = row[c] /\ ~gone]
        /\ disk' = [disk EXCEPT ![c] =
                      IF gone THEN <<>> ELSE Write(c, Saved(held[c], inflight[c], m))]
  /\ intent' = [intent EXCEPT ![c] = Without(intent[c], k)]
  /\ edits' = edits + 1
  /\ UNCHANGED <<alive, held, composer, sent, inflight, phase, ff, crashes, faults>>

\* The user clears the composer. save_conversation_draft keeps the draft-only
\* row only when keep_conversation says that items still wait to be sent.
Clear(c) ==
  /\ alive /\ composer[c] # None
  /\ LET keep == KeepsRowForQueue /\ (mem[c] # <<>> \/ inflight[c] # None)
         drop == sent[c] = <<>> /\ ~keep
     IN /\ row' = [row EXCEPT ![c] = row[c] /\ ~drop]
        /\ disk' = [disk EXCEPT ![c] = IF drop THEN <<>> ELSE disk[c]]
  /\ composer' = [composer EXCEPT ![c] = None]
  /\ UNCHANGED <<alive, mem, held, sent, inflight, phase, ff, intent,
                 crashes, faults, edits>>

\* Quit or kill -9: memory goes, storage and the transport stay.
Crash ==
  /\ alive /\ crashes < MaxCrashes
  /\ alive' = FALSE
  /\ crashes' = crashes + 1
  /\ mem' = [c \in Convs |-> <<>>]
  /\ held' = [c \in Convs |-> FALSE]
  /\ inflight' = [c \in Convs |-> None]
  /\ phase' = [c \in Convs |-> "idle"]
  /\ UNCHANGED <<disk, row, composer, sent, ff, intent, faults, edits>>

\* Startup: prune_orphan_draft_conversations (storage/mod.rs), then
\* listHeldQueues and restoreHeldQueues hold every saved queue again.
\* The fixed variant drops the items that the transport already stored.
Reopen ==
  /\ ~alive
  /\ LET keep(c) == row[c] /\ ~(sent[c] = <<>> /\ composer[c] = None /\ disk[c] = <<>>)
         restored(c) == IF KeepDurable /\ Reconcile
                        THEN SelectSeq(disk[c], LAMBDA x : x \notin Range(sent[c]))
                        ELSE disk[c]
     IN /\ row' = [c \in Convs |-> keep(c)]
        /\ mem' = [c \in Convs |-> IF keep(c) THEN restored(c) ELSE <<>>]
        /\ disk' = [c \in Convs |-> IF keep(c) THEN restored(c) ELSE <<>>]
        /\ held' = [c \in Convs |-> keep(c) /\ restored(c) # <<>>]
        /\ composer' = [c \in Convs |-> IF keep(c) THEN composer[c] ELSE None]
  /\ alive' = TRUE
  /\ UNCHANGED <<sent, inflight, phase, ff, intent, crashes, faults, edits>>

Next ==
  \/ Crash \/ Reopen
  \/ \E c \in Convs :
       \/ Retry(c) \/ Accept(c) \/ Ack(c) \/ Dispatch(c) \/ Fail(c)
       \/ FailRequeue(c) \/ Stop(c) \/ Clear(c)
       \/ \E k \in Items : Edit(c, k) \/ Discard(c, k)

\* Progress needs the user to send again while a queue is held, and the
\* app and the transport to keep going. Crashes and faults are bounded.
Fairness ==
  /\ WF_vars(Reopen)
  /\ \A c \in Convs :
       /\ WF_vars(Retry(c)) /\ WF_vars(Accept(c)) /\ WF_vars(Ack(c))
       /\ WF_vars(Dispatch(c)) /\ WF_vars(FailRequeue(c))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* Safety *)

TypeOK ==
  /\ alive \in BOOLEAN
  /\ \A c \in Convs :
       /\ held[c] \in BOOLEAN /\ row[c] \in BOOLEAN
       /\ composer[c] \in Items \cup {None}
       /\ inflight[c] \in Items \cup {None}
       /\ ff[c] \in Items \cup {None}
       /\ phase[c] \in Phases
       /\ Range(mem[c]) \subseteq Items /\ Range(disk[c]) \subseteq Items
       /\ Range(sent[c]) \subseteq Items /\ Range(intent[c]) \subseteq Items

\* Every item the user still expects is in the transport, in flight or queued.
NoLoss == alive => \A c \in Convs : Range(intent[c]) \subseteq Range(Live(c))

\* A crash now loses nothing: storage or the transport has every item.
NoLossOnDisk ==
  ~alive => \A c \in Convs :
              Range(intent[c]) \subseteq Range(sent[c]) \cup Range(disk[c])

\* Nothing is sent twice, and the queue never holds an item that was sent.
NoDuplicate ==
  /\ \A c \in Convs : Injective(sent[c])
  /\ alive => \A c \in Convs : Injective(Live(c))

\* sent \o held = expected, per conversation.
InOrder == alive => \A c \in Convs : Live(c) = intent[c]

\* held # <<>> => rowExists.
RowExists ==
  \A c \in Convs :
    /\ disk[c] # <<>> => row[c]
    /\ (alive /\ held[c] /\ mem[c] # <<>>) => row[c]

-----------------------------------------------------------------------------
(* Progress *)

\* With retries that go on, every item that the user expects is sent.
AllSent == <>[](\A c \in Convs : sent[c] = intent[c])

=============================================================================
