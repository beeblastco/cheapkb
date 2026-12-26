/-!
`isDocumentInFlight` and `skewTolerantNow` in functions/utils.ts, in milliseconds. A date that
is missing or does not parse is `none`, as JavaScript's NaN fails every comparison.
-/
namespace Proofs.InFlight

structure Row where
  status : String
  updatedAt : Option Nat
  replacementExpiresAt : Option Nat

def graceMs : Nat := 15 * 60 * 1000
def uploadedMs : Nat := 15 * 60 * 1000
def processingMs : Nat := 60 * 60 * 1000
def skewMs : Nat := 60 * 1000

def settledStatuses : List String := ["DELETING", "EMBEDDED", "FAILED", "UPDATING"]

def windowMs (status : String) : Nat := if status = "UPLOADED" then uploadedMs else processingMs

/-- `now - updatedAt < window` is written without subtraction, so a stamp ahead of the clock
counts, as it does in the code. -/
def inFlight (r : Row) (now : Nat) : Bool :=
  r.replacementExpiresAt.any (fun e => decide (now < e + graceMs)) ||
    (!settledStatuses.contains r.status &&
      r.updatedAt.any (fun u => decide (now < u + windowMs r.status)))

/-- A document that counts at some time counted at every earlier one. The ingest adapter
charges a first file without the cap only while this holds 60 seconds from now, so the upload
cap counts that file for the whole invocation. -/
theorem inFlight_earlier (r : Row) (t now : Nat) (hle : t ≤ now) (h : inFlight r now = true) :
    inFlight r t = true := by
  simp only [inFlight, Bool.or_eq_true, Bool.and_eq_true, Option.any_eq_true, decide_eq_true_eq] at h ⊢
  rcases h with ⟨e, he, h⟩ | ⟨hs, u, hu, h⟩
  · exact Or.inl ⟨e, he, by omega⟩
  · exact Or.inr ⟨hs, u, hu, by omega⟩

/-- No document counts forever: past its window and any replacement's grace it stops. -/
theorem inFlight_ends (r : Row) (now : Nat)
    (hu : ∀ u, r.updatedAt = some u → u + processingMs ≤ now)
    (he : ∀ e, r.replacementExpiresAt = some e → e + graceMs ≤ now) : inFlight r now = false := by
  have hw : windowMs r.status ≤ processingMs := by unfold windowMs; split <;> decide
  cases h : inFlight r now with
  | false => rfl
  | true =>
    simp only [inFlight, Bool.or_eq_true, Bool.and_eq_true, Option.any_eq_true, decide_eq_true_eq] at h
    rcases h with ⟨e, h1, h2⟩ | ⟨_, u, h1, h2⟩
    · have := he e h1; omega
    · have := hu u h1; omega

/-- A settled document counts only while a replacement can still land. -/
theorem settled_counts_only_replacement (r : Row) (now : Nat) (hs : r.status ∈ settledStatuses)
    (h : inFlight r now = true) : ∃ e, r.replacementExpiresAt = some e ∧ now < e + graceMs := by
  simp only [inFlight, Bool.or_eq_true, Bool.and_eq_true, Option.any_eq_true, decide_eq_true_eq] at h
  rcases h with h | ⟨h, _⟩
  · exact h
  · simp [hs] at h

def skewNow (last : Option Nat) (now : Nat) : Nat :=
  match last with
  | some l => if now < l ∧ l - now ≤ skewMs then l else now
  | none => now

/-- The clock the rate limiter and storage accrual use never trails a write that is at most the
skew allowance ahead, and is itself at most that far ahead of the real one. -/
theorem skewNow_bounds (last now : Nat) (h : last ≤ now + skewMs) :
    last ≤ skewNow (some last) now ∧ now ≤ skewNow (some last) now ∧
      skewNow (some last) now ≤ now + skewMs := by
  unfold skewNow; dsimp only; split <;> omega

/-- A stamp further ahead is a bad clock and is ignored. -/
theorem skewNow_ignores_bad_clock (last now : Nat) (h : now + skewMs < last) :
    skewNow (some last) now = now := by
  unfold skewNow; dsimp only; split <;> omega

/-- Source the model above stands for; the proof tests fail when any of it changes. -/
def anchors : List (String × String) :=
  [("functions/utils.ts", "const IN_FLIGHT_WINDOW_MS = 60 * 60 * 1000;"),
   ("functions/utils.ts", "export const REPLACEMENT_TTL_MS = 15 * 60 * 1000;"),
   ("functions/utils.ts", "export const LATE_REPLACEMENT_GRACE_MS = 15 * 60 * 1000;"),
   ("functions/logic/lifecycle.rs", "const IN_FLIGHT_WINDOW_MS: i64 = 60 * 60 * 1000;"),
   ("functions/logic/lifecycle.rs", "const LATE_REPLACEMENT_GRACE_MS: i64 = 15 * 60 * 1000;"),
   ("functions/logic/lifecycle.rs", "pub(crate) const MAX_CLOCK_SKEW_MS: i64 = 60 * 1000;"),
   ("functions/logic/lifecycle.rs", "const REPLACEMENT_TTL_MS: i64 = 15 * 60 * 1000;"),
   ("functions/admin/upload.rs", "if is_document_in_flight(&document, now) {"),
   ("functions/utils.rs", "pub const REPLACEMENT_TTL_MS: i64 = 15 * 60 * 1000;"),
   ("functions/utils.rs", "pub const LATE_REPLACEMENT_GRACE_MS: i64 = 15 * 60 * 1000;")]

end Proofs.InFlight
