import Proofs.EmbedProtocol
import Proofs.Lifecycle
import Proofs.RateLimit

/-!
The DynamoDB condition expressions behind the concurrency models. Each one is a syntax tree
with a meaning (`eval`) and a spelling (`render`). The theorems show that the write goes
through exactly when the guard its model assumes holds, and the anchors are the rendered
trees, so the text in the code is the text that was proved about.

Assumption: DynamoDB gives `=`, `<>`, `<`, `>=`, IN and attribute_exists the meaning in `eval`.
Its docs leave `<>` on a missing attribute open, so `missing` stands for either answer and
every theorem holds for both. Timestamps are numbers here: the code writes fixed-width ISO
strings, whose byte order is time order.
-/
namespace Proofs.Conditions

inductive Val
  | str (s : String)
  | num (n : Nat)
  deriving DecidableEq

/-- A stored item by attribute name; a missing item has no attribute at all. -/
abbrev Item := String → Option Val

inductive Cond
  | present (a : String)
  | absent (a : String)
  | eq (a v : String)
  | ne (a v : String)
  | lt (a v : String)
  | ge (a v : String)
  | notIn (a : String) (vs : List String)
  | and (l r : Cond)
  | or (l r : Cond)

def numCmp (f : Nat → Nat → Bool) : Option Val → Val → Bool
  | some (.num x), .num y => f x y
  | _, _ => false

def eval (missing : Bool) (vals : String → Val) (item : Item) : Cond → Bool
  | .present a => (item a).isSome
  | .absent a => (item a).isNone
  | .eq a v => item a == some (vals v)
  | .ne a v => match item a with
    | none => missing
    | some x => x != vals v
  | .lt a v => numCmp (fun x y => decide (x < y)) (item a) (vals v)
  | .ge a v => numCmp (fun x y => decide (y ≤ x)) (item a) (vals v)
  | .notIn a vs => !vs.any fun v => item a == some (vals v)
  | .and l r => eval missing vals item l && eval missing vals item r
  | .or l r => eval missing vals item l || eval missing vals item r

/-- The expression as the code spells it: an OR under an AND is put in parentheses. -/
def render : Cond → String
  | .present a => s!"attribute_exists({a})"
  | .absent a => s!"attribute_not_exists({a})"
  | .eq a v => s!"{a} = {v}"
  | .ne a v => s!"{a} <> {v}"
  | .lt a v => s!"{a} < {v}"
  | .ge a v => s!"{a} >= {v}"
  | .notIn a vs => s!"NOT {a} IN ({", ".intercalate vs})"
  | .and l r => s!"{group l} AND {group r}"
  | .or l r => s!"{render l} OR {render r}"
where
  group : Cond → String
    | .or l r => s!"({render (.or l r)})"
    | c => render c

infixr:35 " AND " => Cond.and
infixr:30 " OR " => Cond.or

/-! ### The document row -/

open Lifecycle (Status)

def statusName : Status → String
  | .uploaded => "UPLOADED" | .queued => "QUEUED" | .parsing => "PARSING" | .parsed => "PARSED"
  | .chunking => "CHUNKING" | .chunked => "CHUNKED" | .embedding => "EMBEDDING"
  | .embedded => "EMBEDDED" | .failed => "FAILED" | .updating => "UPDATING" | .deleting => "DELETING"

theorem statusName_inj (a b : Status) : statusName a = statusName b ↔ a = b := by
  cases a <;> cases b <;> decide

/-- The META row Lifecycle.lean's document stands for; `token` is its replacementToken. -/
def docItem (token : Nat) : Option Lifecycle.Doc → Item
  | none => fun _ => none
  | some d => fun a =>
    if a = "pk" then some (.str "DOC") else if a = "#s" then some (.str (statusName d.status))
    else if a = "updatedAt" then some (.num d.leaseAt)
    else if a = "replacementToken" then d.replacement.map fun _ => .num token
    else if a = "replacementExpiresAt" then d.replacement.map .num
    else none

/-- The status placeholders, and `:heldSince` and `:token` as given. -/
def docVals (held token : Nat) : String → Val := fun v =>
  if v = ":deleting" then .str "DELETING" else if v = ":embedded" then .str "EMBEDDED"
  else if v = ":failed" then .str "FAILED" else if v = ":updating" then .str "UPDATING"
  else if v = ":queued" then .str "QUEUED" else if v = ":heldSince" then .num held
  else if v = ":token" then .num token else .str v

def notDeleting : Cond := .present "pk" AND .ne "#s" ":deleting"
def startStage : Cond := .present "pk" AND .notIn "#s" [":deleting", ":embedded"]
def sweeperFail : Cond := .present "pk" AND .notIn "#s" [":deleting", ":embedded", ":failed", ":updating"]
def leaseHeld : Cond := .eq "#s" ":updating" AND .eq "updatedAt" ":heldSince"
def replacementHeld : Cond := .eq "replacementToken" ":token" AND .ne "#s" ":deleting"
def stillQueued : Cond := .eq "#s" ":queued"

/-- `Step.pipeline` and the guarded `Step.ingestFailure`: the row exists and is not DELETING. -/
theorem notDeleting_iff (m : Bool) (h t : Nat) (d : Option Lifecycle.Doc) :
    eval m (docVals h t) (docItem t d) notDeleting = true ↔ ∃ x, d = some x ∧ x.status ≠ .deleting := by
  cases d with
  | none => simp [eval, notDeleting, docItem]
  | some x => cases hs : x.status <;> simp [eval, notDeleting, docItem, docVals, hs, statusName]

theorem startStage_iff (m : Bool) (h t : Nat) (d : Option Lifecycle.Doc) :
    eval m (docVals h t) (docItem t d) startStage = true ↔
      ∃ x, d = some x ∧ x.status ≠ .deleting ∧ x.status ≠ .embedded := by
  cases d with
  | none => simp [eval, startStage, docItem]
  | some x => cases hs : x.status <;> simp [eval, startStage, docItem, docVals, hs, statusName]

/-- The sweeper fails only documents still in the pipeline: never one that is deleted, being
deleted, settled or held by an edit. -/
theorem sweeperFail_iff (m : Bool) (h t : Nat) (d : Option Lifecycle.Doc) :
    eval m (docVals h t) (docItem t d) sweeperFail = true ↔
      ∃ x, d = some x ∧ x.status ≠ .deleting ∧ x.status ≠ .updating ∧
        Lifecycle.settled x.status = false := by
  cases d with
  | none => simp [eval, sweeperFail, docItem]
  | some x =>
    cases hs : x.status <;>
      simp [eval, sweeperFail, docItem, docVals, hs, statusName, Lifecycle.settled]

/-- `Step.release`: only the edit that took the lease can release it. -/
theorem leaseHeld_iff (m : Bool) (h t : Nat) (d : Option Lifecycle.Doc) :
    eval m (docVals h t) (docItem t d) leaseHeld = true ↔
      ∃ x, d = some x ∧ x.status = .updating ∧ x.leaseAt = h := by
  cases d with
  | none => simp [eval, leaseHeld, docItem]
  | some x => cases hs : x.status <;> simp [eval, leaseHeld, docItem, docVals, hs, statusName]

/-- `Step.finalize`: a reservation is pending and the document is not DELETING. -/
theorem replacementHeld_iff (m : Bool) (h t : Nat) (d : Option Lifecycle.Doc) :
    eval m (docVals h t) (docItem t d) replacementHeld = true ↔
      ∃ x e, d = some x ∧ x.replacement = some e ∧ x.status ≠ .deleting := by
  cases d with
  | none => simp [eval, replacementHeld, docItem]
  | some x =>
    cases hr : x.replacement <;> cases hs : x.status <;>
      simp [eval, replacementHeld, docItem, docVals, hr, hs, statusName]

/-- The first charge of a file needs QUEUED, so it never touches a DELETING document. -/
theorem stillQueued_not_deleting (m : Bool) (h t : Nat) (d : Option Lifecycle.Doc)
    (hq : eval m (docVals h t) (docItem t d) stillQueued = true) :
    ∃ x, d = some x ∧ x.status ≠ .deleting := by
  cases d with
  | none => simp [eval, stillQueued, docItem] at hq
  | some x => cases hs : x.status <;> simp_all [eval, stillQueued, docItem, docVals, statusName]

/-! ### Taking a settled document

`reserve`, `reindex` and `acquire` write over the status they read, `:expected`, which the
handlers check first. The rest of their guard is that no replacement can still land. -/

/-- The document row with its owner and file identity, which these conditions also check. -/
def ownedItem (token : Nat) (owner : String) (dedupe : Option String) (d : Option Lifecycle.Doc) : Item :=
  fun a => if d.isNone then none else if a = "userId" then some (.str owner)
    else if a = "dedupeKey" then dedupe.map .str else docItem token d a

def takeVals (user key : String) (read : Status) (readAt limit : Nat) : String → Val := fun v =>
  if v = ":userId" then .str user else if v = ":dedupeKey" then .str key
  else if v = ":expected" ∨ v = ":current" then .str (statusName read)
  else if v = ":updatedAt" then .num readAt
  else if v = ":now" ∨ v = ":replacementCutoff" then .num limit else .str v

def noLateReplacement : Cond :=
  .absent "replacementToken" OR .absent "replacementExpiresAt" OR .lt "replacementExpiresAt" ":replacementCutoff"
def reserveSettled : Cond :=
  .eq "userId" ":userId" AND .eq "#s" ":expected" AND
    (.absent "replacementToken" OR .lt "replacementExpiresAt" ":now") AND
    (.absent "dedupeKey" OR .eq "dedupeKey" ":dedupeKey")
def reindexRead : Cond :=
  .eq "#s" ":current" AND .eq "updatedAt" ":updatedAt" AND noLateReplacement

/-- `Step.reserve`: the document still has the status that was read, belongs to the caller, and
any reservation on it has expired. -/
theorem reserveSettled_sound (m : Bool) (t : Nat) (owner user key : String) (dedupe : Option String)
    (read : Status) (readAt now : Nat) (d : Option Lifecycle.Doc)
    (h : eval m (takeVals user key read readAt now) (ownedItem t owner dedupe d) reserveSettled = true) :
    ∃ x, d = some x ∧ x.status = read ∧ owner = user ∧ ∀ e, x.replacement = some e → e < now := by
  cases d with
  | none => simp [eval, reserveSettled, ownedItem] at h
  | some x =>
    simp only [eval, reserveSettled, ownedItem, docItem, takeVals, Bool.and_eq_true] at h
    obtain ⟨h1, h2, h3, _⟩ := h
    refine ⟨x, rfl, (statusName_inj _ _).1 (by simpa using h2), by simpa using h1, fun e he => ?_⟩
    simpa [he, numCmp] using h3

/-- The replacement guard of `Step.acquire` and `Step.reindex`, `pendingReplacement = false`, for
the cutoff the handlers send: the current time less the grace. -/
theorem noLateReplacement_iff (m : Bool) (t : Nat) (owner user key : String) (dedupe : Option String)
    (read : Status) (readAt now : Nat) (p : Lifecycle.Params) (hg : p.grace ≤ now) (x : Lifecycle.Doc) :
    eval m (takeVals user key read readAt (now - p.grace)) (ownedItem t owner dedupe (some x))
      noLateReplacement = true ↔ Lifecycle.pendingReplacement p x now = false := by
  cases hr : x.replacement with
  | none => simp [eval, noLateReplacement, ownedItem, docItem, Lifecycle.pendingReplacement, hr]
  | some e =>
    simp [eval, noLateReplacement, ownedItem, docItem, takeVals, Lifecycle.pendingReplacement, hr, numCmp]
    omega

/-- `Step.reindex`: the row is the one that was read, with no replacement pending. -/
theorem reindexRead_sound (m : Bool) (t : Nat) (owner user key : String) (dedupe : Option String)
    (read : Status) (readAt now : Nat) (p : Lifecycle.Params) (hg : p.grace ≤ now) (d : Option Lifecycle.Doc)
    (h : eval m (takeVals user key read readAt (now - p.grace)) (ownedItem t owner dedupe d) reindexRead = true) :
    ∃ x, d = some x ∧ x.status = read ∧ Lifecycle.pendingReplacement p x now = false := by
  cases d with
  | none => simp [eval, reindexRead, ownedItem] at h
  | some x =>
    simp only [reindexRead] at h
    rw [eval, Bool.and_eq_true] at h
    obtain ⟨h1, h2⟩ := h
    rw [eval, Bool.and_eq_true] at h2
    refine ⟨x, rfl, (statusName_inj _ _).1 ?_, (noLateReplacement_iff m t owner user key dedupe read readAt now p hg x).1 h2.2⟩
    simpa [eval, ownedItem, docItem, takeVals] using h1

/-! ### Chunk rows and the embedding counter -/

/-- A chunk row. Before it is EMBEDDED its status is missing or something else. -/
def chunkItem (other : Option String) : Option EmbedProtocol.Row → Item
  | none => fun _ => none
  | some r => fun a =>
    if a = "pk" then some (.str "DOC") else if a = "createdAt" then some (.num r.gen)
    else if a = "#s" then (if r.embedded then some (.str "EMBEDDED") else other.map .str)
    else none

def chunkVals (gen resetAt : Nat) : String → Val := fun v =>
  if v = ":embedded" then .str "EMBEDDED" else if v = ":createdAt" then .num gen
  else if v = ":reindexedAt" then .num resetAt else .str v

def markChunk : Cond :=
  .present "pk" AND .eq "createdAt" ":createdAt" AND (.absent "#s" OR .ne "#s" ":embedded")
/-- No embed holds the chunk: it was never claimed, or its claim is older than the lease. -/
def claimFree : Cond := .absent "embedClaimedAt" OR .lt "embedClaimedAt" ":expired"
def putChunkFirst : Cond := .absent "pk" OR .ne "#s" ":embedded" AND claimFree
def putChunkAfterReset : Cond :=
  .absent "pk" OR .ne "#s" ":embedded" AND claimFree OR .lt "createdAt" ":reindexedAt"

/-- `Step.mark`'s row guard: the row exists, has the message's generation and is not EMBEDDED. -/
theorem markChunk_iff (m : Bool) (other : Option String) (ho : other ≠ some "EMBEDDED") (g ra : Nat)
    (r : Option EmbedProtocol.Row) :
    eval m (chunkVals g ra) (chunkItem other r) markChunk = true ↔
      ∃ x, r = some x ∧ x.gen = g ∧ x.embedded = false := by
  cases r with
  | none => simp [eval, markChunk, chunkItem]
  | some x =>
    cases he : x.embedded <;> cases other <;>
      simp_all [eval, markChunk, chunkItem, chunkVals]

/-- A chunk row with the time an embed claimed it, if one did. -/
def claimedItem (claim : Option Nat) (item : Item) : Item := fun a =>
  if a = "embedClaimedAt" then claim.map .num else item a

def putVals (gen resetAt expired : Nat) : String → Val := fun v =>
  if v = ":expired" then .num expired else chunkVals gen resetAt v

/-- Whether an embed may still be working on the chunk. -/
def isHeld (claim : Option Nat) (expired : Nat) : Bool := claim.any fun c => decide (expired ≤ c)

/-- `Step.chunkRow`'s guard is `mayPut`, and a row an embed holds is only written over when it is
from before the reset. A write refused for its claim changes nothing, so it is no step. A chunk
row always has a status, which `other` gives. -/
theorem putChunk_iff (m : Bool) (other : String) (ho : other ≠ "EMBEDDED") (s : EmbedProtocol.St)
    (i g ra expired : Nat) (claim : Option Nat) :
    eval m (putVals g ra expired) (claimedItem claim (chunkItem (some other) (s.rows i)))
      putChunkAfterReset =
      (EmbedProtocol.mayPut s i ra &&
        (!isHeld claim expired || (s.rows i).all fun r => decide (r.gen < ra))) := by
  cases hr : s.rows i with
  | none => simp [eval, putChunkAfterReset, claimedItem, chunkItem, EmbedProtocol.mayPut, hr]
  | some x =>
    cases he : x.embedded <;> cases claim <;>
      simp_all [eval, putChunkAfterReset, claimFree, claimedItem, chunkItem, putVals, chunkVals,
        EmbedProtocol.mayPut, isHeld, numCmp] <;>
      grind

/-- Without a reindex the shorter condition is the same guard with `ra = 0`. -/
theorem putChunkFirst_iff (m : Bool) (other : String) (ho : other ≠ "EMBEDDED")
    (s : EmbedProtocol.St) (i g expired : Nat) (claim : Option Nat) :
    eval m (putVals g 0 expired) (claimedItem claim (chunkItem (some other) (s.rows i)))
      putChunkFirst =
      (EmbedProtocol.mayPut s i 0 && (!isHeld claim expired || (s.rows i).isNone)) := by
  cases hr : s.rows i with
  | none => simp [eval, putChunkFirst, claimedItem, chunkItem, EmbedProtocol.mayPut, hr]
  | some x =>
    cases he : x.embedded <;> cases claim <;>
      simp_all [eval, putChunkFirst, claimFree, claimedItem, chunkItem, putVals, chunkVals,
        EmbedProtocol.mayPut, isHeld, numCmp] <;>
      grind

/-- META for the counter: reindexedAt is missing until the first reset. -/
def metaItem (status : Status) (count resetAt : Nat) : Item := fun a =>
  if a = "pk" then some (.str "DOC") else if a = "#s" then some (.str (statusName status))
  else if a = "embeddedCount" then some (.num count)
  else if a = "reindexedAt" then (if resetAt = 0 then none else some (.num resetAt)) else none

def metaVals (gen expected : Nat) : String → Val := fun v =>
  if v = ":deleting" then .str "DELETING" else if v = ":s" then .str "EMBEDDED"
  else if v = ":createdAt" then .num gen
  else if v = ":expected" ∨ v = ":count" then .num expected else .str v

def countChunk : Cond :=
  .present "pk" AND .ne "#s" ":deleting" AND (.absent "reindexedAt" OR .lt "reindexedAt" ":createdAt")
def finishEmbed : Cond :=
  .present "pk" AND .ge "embeddedCount" ":expected" AND .ne "#s" ":s" AND .ne "#s" ":deleting"
def finishChunk : Cond := .present "pk" AND .ge "embeddedCount" ":count" AND .ne "#s" ":deleting"

/-- `Step.mark`'s freshness guard: only a chunk written after the last reset is counted. -/
theorem countChunk_iff (m : Bool) (st : Status) (count resetAt g n : Nat) (hg : 0 < g) :
    eval m (metaVals g n) (metaItem st count resetAt) countChunk = true ↔
      st ≠ .deleting ∧ resetAt < g := by
  by_cases h0 : resetAt = 0
  · subst h0; cases st <;> simp [eval, countChunk, metaItem, metaVals, statusName, hg]
  · cases st <;> simp [eval, countChunk, metaItem, metaVals, statusName, h0, numCmp]

def parsedFirst : Cond := .present "pk" AND .ne "#s" ":deleting" AND .absent "reindexedAt"
def parsedAgain : Cond := .present "pk" AND .ne "#s" ":deleting" AND .eq "reindexedAt" ":reindexedAt"

/-- `Step.mark` in LateParse.lean: a parse finishes only while the reset it read is the last one.
Without one yet the shorter condition is used. -/
theorem parsed_iff (m : Bool) (st : Status) (count resetAt seen : Nat) :
    eval m (fun v => if v = ":reindexedAt" then .num seen else .str "DELETING")
        (metaItem st count resetAt) (if seen = 0 then parsedFirst else parsedAgain) = true ↔
      st ≠ .deleting ∧ resetAt = seen := by
  by_cases hs : seen = 0 <;> by_cases h0 : resetAt = 0 <;> cases st <;>
    simp [eval, parsedFirst, parsedAgain, metaItem, statusName, hs, h0] <;> omega

def startChunk : Cond :=
  .present "pk" AND .notIn "#s" [":deleting", ":embedded"] AND
    (.absent "reindexedAt" OR .eq "reindexedAt" ":parsedAfter")

/-- `Step.chunk` in LateParse.lean: a chunk run starts only while the reset its message names is
the last one. A document never loses its reset, which `hr` states. -/
theorem startChunk_iff (m : Bool) (st : Status) (count resetAt seen : Nat) (hr : resetAt = 0 → seen = 0) :
    eval m (fun v => if v = ":parsedAfter" then .num seen
        else .str (if v = ":deleting" then "DELETING" else "EMBEDDED"))
        (metaItem st count resetAt) startChunk = true ↔
      st ≠ .deleting ∧ st ≠ .embedded ∧ resetAt = seen := by
  by_cases h0 : resetAt = 0 <;> cases st <;>
    simp [eval, startChunk, metaItem, statusName, h0] <;> omega

/-- A document turns EMBEDDED only once its counter has reached the expected chunk count. -/
theorem finish_needs_count (m : Bool) (st : Status) (count resetAt g n : Nat) :
    (eval m (metaVals g n) (metaItem st count resetAt) finishEmbed = true ∨
      eval m (metaVals g n) (metaItem st count resetAt) finishChunk = true) →
      n ≤ count ∧ st ≠ .deleting := by
  cases st <;> simp [eval, finishEmbed, finishChunk, metaItem, metaVals, statusName, numCmp]

/-! ### Rows written only if unchanged -/

def rateItem (b : RateLimit.Bucket) : Item := fun a =>
  if a = "lastRefill" then some (.num b.last) else if a = "tokens" then some (.num b.tokens) else none

def rateVals (seen : RateLimit.Bucket) : String → Val := fun v =>
  if v = ":oldLr" then .num seen.last else if v = ":oldTokens" then .num seen.tokens else .str v

def tokenLeft : Cond := .ge "tokens" ":one"

/-- `Step.subtract`'s guard on the row as it is at the write. -/
theorem tokenLeft_iff (m : Bool) (unit : Nat) (cur : RateLimit.Bucket) :
    eval m (fun _ => .num unit) (rateItem cur) tokenLeft = true ↔ unit ≤ cur.tokens := by
  simp [eval, tokenLeft, rateItem, numCmp]

def bucketUnchanged : Cond := .eq "lastRefill" ":oldLr" AND .eq "tokens" ":oldTokens"

/-- `Step.spend`'s guard, `rowMatches` on the whole row. -/
theorem bucketUnchanged_iff (m : Bool) (cur seen : RateLimit.Bucket) :
    eval m (rateVals seen) (rateItem cur) bucketUnchanged = RateLimit.rowMatches ⟨true⟩ cur seen := by
  obtain ⟨t, l⟩ := cur; obtain ⟨t', l'⟩ := seen
  rw [Bool.eq_iff_iff]
  simp [eval, bucketUnchanged, rateItem, rateVals, RateLimit.rowMatches]
  exact And.comm

/-- `uploadSeq` or `TAGSEQ`, missing until the first commit. -/
def seqItem (name : String) (seq : Nat) : Item := fun a =>
  if a = name then (if seq = 0 then none else some (.num seq)) else none

def seqUnchanged (name : String) : Cond := .absent name OR .eq name ":seen"

/-- The commit guard of UploadCaps.lean and TagCap.lean, `seen = s.seq`. A sequence only
grows, so what a request saw is never past the current one, as both invariants state. -/
theorem seqUnchanged_iff (m : Bool) (name : String) (seq seen : Nat) (vals : String → Val)
    (hv : vals ":seen" = .num seen) (hle : seen ≤ seq) :
    eval m vals (seqItem name seq) (seqUnchanged name) = true ↔ seen = seq := by
  by_cases h : seq = 0
  · subst h; simp [eval, seqUnchanged, seqItem]; omega
  · simp [eval, seqUnchanged, seqItem, h, hv]; exact eq_comm

def countedItem (deleting : Bool) (status : String) (counted : Option Nat) : Item := fun a =>
  if a = "#s" then some (.str (if deleting then "DELETING" else status))
  else if a = "countedBytes" then counted.map .num else none

def countedVals (previous : Nat) : String → Val := fun v =>
  if v = ":deleting" then .str "DELETING" else if v = ":previous" then .num previous else .str v

def recountAgain : Cond := .eq "countedBytes" ":previous" AND .ne "#s" ":deleting"
def recountFirst : Cond := .absent "countedBytes" AND .ne "#s" ":deleting"

/-- `Step.charge`'s guard in StorageAccounting.lean: not DELETING, and countedBytes is still the
value the charge subtracts, so storage moves by exactly the new size minus the counted one. -/
theorem recount_iff (m deleting : Bool) (status : String) (hs : status ≠ "DELETING")
    (counted : Option Nat) (p : Nat) :
    (eval m (countedVals p) (countedItem deleting status counted) recountAgain = true ↔
      counted = some p ∧ deleting = false) ∧
    (eval m (countedVals p) (countedItem deleting status counted) recountFirst = true ↔
      counted = none ∧ deleting = false) := by
  cases deleting <;> cases counted <;>
    simp [eval, recountAgain, recountFirst, countedItem, countedVals, hs]

def accountUnchanged : Cond :=
  .eq "storageBytes" ":currentBytes" AND .eq "storageCostUpdatedAt" ":previousUpdate"

/-- A storage write commits only over the total and accrual time it was computed from. -/
theorem accountUnchanged_iff (m : Bool) (bytes at' seenBytes seenAt : Nat) :
    eval m (fun v => if v = ":currentBytes" then .num seenBytes else .num seenAt)
      (fun a => if a = "storageBytes" then some (.num bytes)
        else if a = "storageCostUpdatedAt" then some (.num at') else none)
      accountUnchanged = true ↔ bytes = seenBytes ∧ at' = seenAt := by
  simp [eval, accountUnchanged]

def quoted (c : Cond) : String := "\"" ++ render c ++ "\""

/-- Where the code uses each condition; the text is generated from the tree proved above. -/
def anchors : List (String × String) :=
  [("functions/utils.rs", quoted notDeleting), ("functions/utils.rs", quoted notDeleting),
   ("functions/chunk/mod.rs", quoted notDeleting),
   ("functions/parse/mod.rs", quoted parsedFirst), ("functions/parse/mod.rs", quoted parsedAgain),
   ("functions/utils.rs", quoted startStage), ("functions/utils.rs", quoted startChunk),
   ("functions/sweeper/mod.rs", quoted sweeperFail),
   ("functions/admin/update.rs", quoted leaseHeld),
   ("functions/embed/mod.rs", quoted markChunk),
   ("functions/embed/mod.rs", quoted countChunk), ("functions/embed/mod.rs", quoted countChunk),
   ("functions/chunk/mod.rs", quoted putChunkFirst),
   ("functions/chunk/mod.rs", quoted putChunkAfterReset),
   ("functions/embed/mod.rs", quoted finishEmbed),
   ("functions/chunk/mod.rs", quoted finishChunk),
   ("functions/utils.rs", quoted bucketUnchanged), ("functions/utils.rs", quoted tokenLeft),
   ("functions/admin/upload.rs", quoted (seqUnchanged "uploadSeq")),
   ("functions/tags/create.rs", quoted (seqUnchanged "seq")),
   ("functions/admin/upload.rs", quoted reserveSettled),
   ("functions/admin/reindex.rs", quoted reindexRead),
   ("functions/admin/update.rs", s!" AND ({render noLateReplacement})"),
   ("functions/s3/ingest_adapter.rs", quoted notDeleting),
   ("functions/s3/ingest_adapter.rs", quoted replacementHeld),
   ("functions/s3/ingest_adapter.rs", quoted recountAgain),
   ("functions/s3/ingest_adapter.rs", quoted recountFirst),
   ("functions/s3/ingest_adapter.rs", quoted stillQueued)]

end Proofs.Conditions
