/-!
`check_rate_limit` in functions/utils.rs: a token bucket per user and operation. A request
reads (tokens, lastRefill). Until a whole token has refilled it subtracts one token from
whatever the row holds by then. Once one has, it rewrites the row with the whole tokens less
the one it spends, only if the row is unchanged since its read. Requests race freely.

A refill is a fraction of a token. Measured in millisecond ticks and in units of 1/3,600,000
token, it is `ms × refill_per_hour` units and a request costs `unit = 3,600,000`, all whole
numbers, so this model is exact. The Rust counts in the same units.
Assumption: DynamoDB conditional writes are atomic; clocks never run backwards.
-/
namespace Proofs.RateLimit

structure Bucket where
  tokens : Nat
  last : Nat
  deriving DecidableEq

structure St where
  bucket : Bucket
  /-- Requests allowed so far (a ghost counter). -/
  allowed : Nat := 0
  procs : Nat → Option (Bucket × Nat) := fun _ => none

/-- With `wholeRow` a refill is conditioned on the whole row it read. Without it, only on
lastRefill, which a subtraction leaves alone. -/
structure Variant where
  wholeRow : Bool

def refilled (max refill : Nat) (b : Bucket) (now : Nat) : Nat :=
  min max (b.tokens + (now - b.last) * refill)

/-- The part of a bucket that is whole tokens. -/
def whole (unit held : Nat) : Nat := held / unit * unit

/-- The row a refill writes: the whole tokens less the one spent, and lastRefill moved on only
by the time they took, so an unfinished token's time is kept. -/
def refill1 (max refill unit : Nat) (b : Bucket) (now : Nat) : Bucket :=
  let held := refilled max refill b now
  ⟨whole unit held - unit, now - (held - whole unit held) / refill⟩

def St.set (s : St) (p : Nat) (x : Option (Bucket × Nat)) : St :=
  { s with procs := fun q => if q = p then x else s.procs q }

def rowMatches (v : Variant) (cur seen : Bucket) : Bool :=
  if v.wholeRow then cur == seen else cur.last == seen.last

/-- An allowed request, which leaves this row. -/
def St.allow (s : St) (b : Bucket) : St := { s with bucket := b, allowed := s.allowed + 1 }

inductive Step (v : Variant) (max refill unit : Nat) : St → St → Prop
  /-- A request reads the row at time `now`, which is never before lastRefill. -/
  | read (s : St) (p now : Nat) (hidle : s.procs p = none) (hnow : s.bucket.last ≤ now) :
      Step v max refill unit s (s.set p (some (s.bucket, now)))
  /-- It subtracts a token from the row as it is now, whatever it read. -/
  | subtract (s : St) (p : Nat) (hok : unit ≤ s.bucket.tokens) :
      Step v max refill unit s ((s.set p none).allow ⟨s.bucket.tokens - unit, s.bucket.last⟩)
  /-- A whole token refilled since the row it read, so it rewrites the row if it still matches. -/
  | refill (s : St) (p : Nat) (b : Bucket) (now : Nat) (hp : s.procs p = some (b, now))
      (hm : rowMatches v s.bucket b = true)
      (hdue : whole unit b.tokens < whole unit (refilled max refill b now)) :
      Step v max refill unit s ((s.set p none).allow (refill1 max refill unit b now))
  /-- A refused, denied or failed request returns. -/
  | done (s : St) (p : Nat) : Step v max refill unit s (s.set p none)

inductive Reachable (v : Variant) (max refill unit : Nat) (t0 : Nat) : St → Prop
  | init (tokens : Nat) (h : tokens ≤ max) : Reachable v max refill unit t0 { bucket := ⟨tokens, t0⟩ }
  | step (s t : St) : Reachable v max refill unit t0 s → Step v max refill unit s t →
      Reachable v max refill unit t0 t

structure Inv (max refill unit t0 : Nat) (s : St) : Prop where
  budget : s.allowed * unit + s.bucket.tokens ≤ max + (s.bucket.last - t0) * refill
  tokensLe : s.bucket.tokens ≤ max
  lastGe : t0 ≤ s.bucket.last
  procs : ∀ p b now, s.procs p = some (b, now) → b.last ≤ now

theorem unit_le_whole (unit held low : Nat) (h : low < whole unit held) : unit ≤ whole unit held := by
  have hq : 0 < held / unit := Nat.pos_of_ne_zero fun h0 => by simp [whole, h0] at h
  exact Nat.le_mul_of_pos_left unit hq

theorem lt_of_whole_lt (unit a b : Nat) (h : whole unit a < whole unit b) : a < whole unit b := by
  have hq : a / unit < b / unit := Nat.lt_of_mul_lt_mul_right h
  have hu : 0 < unit := Nat.pos_of_ne_zero fun h0 => by simp [whole, h0] at h
  have ha : a < (a / unit + 1) * unit := by
    rw [Nat.mul_comm]; exact Nat.lt_mul_div_succ a hu
  exact Nat.lt_of_lt_of_le ha (Nat.mul_le_mul_right unit hq)

/-- A refill moves lastRefill on, and adds no more than that time is worth. -/
theorem refill1_spec (max refill unit : Nat) (b : Bucket) (now : Nat) (hn : b.last ≤ now)
    (hdue : whole unit b.tokens < whole unit (refilled max refill b now)) :
    let next := refill1 max refill unit b now
    b.last < next.last ∧ next.last ≤ now ∧ next.tokens + unit ≤ max ∧
      next.tokens + unit ≤ b.tokens + (next.last - b.last) * refill := by
  have hu := unit_le_whole _ _ _ hdue
  have hlt := lt_of_whole_lt _ _ _ hdue
  have hw : whole unit (refilled max refill b now) ≤ refilled max refill b now := Nat.div_mul_le_self _ _
  have hmin : refilled max refill b now ≤ b.tokens + (now - b.last) * refill := Nat.min_le_right _ _
  have hmax : refilled max refill b now ≤ max := Nat.min_le_left _ _
  simp only [refill1]
  generalize refilled max refill b now = held at *
  generalize whole unit held = w at *
  have hd : (held - w) / refill * refill ≤ held - w := Nat.div_mul_le_self _ _
  generalize (held - w) / refill = d at *
  have hdn : d < now - b.last := Nat.lt_of_mul_lt_mul_right (a := refill) (by omega)
  have hsplit : (now - d - b.last) * refill = (now - b.last) * refill - d * refill := by
    rw [← Nat.sub_mul]; congr 1; omega
  refine ⟨by omega, by omega, by omega, ?_⟩
  rw [hsplit]; omega

theorem inv_step (max refill unit t0 : Nat) (s t : St) (hi : Inv max refill unit t0 s)
    (h : Step ⟨true⟩ max refill unit s t) : Inv max refill unit t0 t := by
  obtain ⟨h1, h2, h3, h4⟩ := hi
  cases h with
  | read p now hidle hnow =>
    refine ⟨h1, h2, h3, fun q b n hq => ?_⟩
    simp only [St.set] at hq; split at hq
    · cases hq; exact hnow
    · exact h4 q b n hq
  | subtract p hok =>
    refine ⟨?_, ?_, h3, fun q b n hq => ?_⟩
    · show (s.allowed + 1) * unit + (s.bucket.tokens - unit) ≤ max + (s.bucket.last - t0) * refill
      rw [Nat.succ_mul]; omega
    · show s.bucket.tokens - unit ≤ max; omega
    · simp only [St.allow, St.set] at hq; split at hq
      · cases hq
      · exact h4 q b n hq
  | refill p b now hp hm hdue =>
    simp only [rowMatches, ite_true, beq_iff_eq] at hm
    subst hm
    obtain ⟨hlast, -, hle, hadd⟩ := refill1_spec max refill unit s.bucket now (h4 p _ _ hp) hdue
    simp only [St.allow, St.set]
    generalize refill1 max refill unit s.bucket now = next at *
    have hsplit : (next.last - t0) * refill =
        (s.bucket.last - t0) * refill + (next.last - s.bucket.last) * refill := by
      rw [← Nat.add_mul]; congr 1; omega
    refine ⟨?_, by show next.tokens ≤ max; omega, by show t0 ≤ next.last; omega, fun q b' n hq => ?_⟩
    · show (s.allowed + 1) * unit + next.tokens ≤ max + (next.last - t0) * refill
      rw [Nat.succ_mul]; omega
    · simp only at hq; split at hq
      · cases hq
      · exact h4 q b' n hq
  | done p =>
    refine ⟨h1, h2, h3, fun q b n hq => ?_⟩
    simp only [St.set] at hq; split at hq
    · cases hq
    · exact h4 q b n hq

theorem inv_reachable (max refill unit t0 : Nat) (s : St) (h : Reachable ⟨true⟩ max refill unit t0 s) :
    Inv max refill unit t0 s := by
  induction h with
  | init tokens ht => exact ⟨by simp; omega, ht, Nat.le_refl _, fun _ _ _ h => nomatch h⟩
  | step s t _ hst ih => exact inv_step max refill unit t0 s t ih hst

/-- However requests interleave, the bucket admits at most its size plus what it refilled
since it was created: no token is spent twice. With max = 50 tokens and refillPerHour = 50,
that is at most 50 + 50 per hour requests. -/
theorem allowed_le_budget (max refill unit t0 : Nat) (s : St)
    (h : Reachable ⟨true⟩ max refill unit t0 s) :
    s.allowed * unit ≤ max + (s.bucket.last - t0) * refill := by
  have := (inv_reachable max refill unit t0 s h).budget; omega

/-- Conditioned on lastRefill alone, a refill would undo the subtractions since its read: two
tokens and one refilled would allow four requests. -/
theorem old_check_double_spends :
    ∃ s, Reachable ⟨false⟩ 2 1 1 0 s ∧ s.bucket.last = 1 ∧ s.allowed = 4 := by
  let s0 : St := { bucket := ⟨2, 0⟩ }
  let s1 := (s0.set 1 none).allow ⟨1, 0⟩
  let s2 := s1.set 0 (some (⟨1, 0⟩, 1))
  let s3 := (s2.set 1 none).allow ⟨0, 0⟩
  let s4 := (s3.set 0 none).allow ⟨1, 1⟩
  let s5 := (s4.set 1 none).allow ⟨0, 1⟩
  refine ⟨s5, ?_, rfl, rfl⟩
  have r0 : Reachable ⟨false⟩ 2 1 1 0 s0 := .init 2 (Nat.le_refl _)
  have r1 : Reachable ⟨false⟩ 2 1 1 0 s1 := .step _ _ r0 (.subtract s0 1 (by decide))
  have r2 : Reachable ⟨false⟩ 2 1 1 0 s2 := .step _ _ r1 (.read s1 0 1 rfl (by decide))
  have r3 : Reachable ⟨false⟩ 2 1 1 0 s3 := .step _ _ r2 (.subtract s2 1 (by decide))
  have r4 : Reachable ⟨false⟩ 2 1 1 0 s4 := .step _ _ r3 (.refill s3 0 ⟨1, 0⟩ 1 rfl rfl (by decide))
  exact .step _ _ r4 (.subtract s4 1 (by decide))

/-- What one request decides from the row it read: the row it expects to leave, or none when it
is refused. An unchanged lastRefill means a subtraction. A stamp more than `skew` ahead of the
clock is a bad clock, so the bucket refills. -/
def take (max refill unit skew : Nat) (b : Bucket) (now : Nat) : Option Bucket :=
  let held := if now + skew < b.last then max else refilled max refill b now
  if whole unit held < unit then none
  else if whole unit held = whole unit b.tokens then some ⟨b.tokens - unit, b.last⟩
  else some ⟨whole unit held - unit, now - (held - whole unit held) / refill⟩

/-- On a clock that does not trail the row, `take` picks the step whose guard holds, and
refuses only when the refilled bucket holds less than one token. -/
theorem take_eq_step (max refill unit skew : Nat) (b : Bucket) (now : Nat) (hu : 0 < unit)
    (h : b.last ≤ now) (ht : b.tokens ≤ max) :
    take max refill unit skew b now =
      if refilled max refill b now < unit then none
      else if whole unit b.tokens < whole unit (refilled max refill b now) then
        some (refill1 max refill unit b now)
      else some ⟨b.tokens - unit, b.last⟩ := by
  have hle : b.tokens ≤ refilled max refill b now := Nat.le_min.2 ⟨ht, Nat.le_add_right _ _⟩
  have hw : whole unit b.tokens ≤ whole unit (refilled max refill b now) :=
    Nat.mul_le_mul_right unit (Nat.div_le_div_right hle)
  have hr : whole unit (refilled max refill b now) < unit ↔ refilled max refill b now < unit := by
    constructor
    · intro h1
      have h2 : refilled max refill b now / unit < 1 :=
        Nat.lt_of_mul_lt_mul_right (a := unit) (by simpa [whole] using h1)
      simpa using (Nat.div_lt_iff_lt_mul hu).1 h2
    · exact Nat.lt_of_le_of_lt (Nat.div_mul_le_self _ _)
  simp only [take, refill1, show ¬ now + skew < b.last by omega, ite_false, hr]
  split
  · rfl
  · split <;> split <;> first | rfl | omega

/-- Subtracting leaves nothing over the limit to refill later: every write leaves at most
`max - unit`, and then a subtraction only happens while the time since lastRefill still fits. -/
theorem subtract_only_below_max (max refill unit : Nat) (b : Bucket) (now : Nat)
    (hu : 0 < unit) (hdvd : unit ∣ max) (ht : b.tokens + unit ≤ max)
    (h : whole unit (refilled max refill b now) = whole unit b.tokens) :
    b.tokens + (now - b.last) * refill < max := by
  apply Nat.lt_of_not_le
  intro hge
  have hfull : refilled max refill b now = max := Nat.min_eq_left hge
  have hmax : whole unit max = max := Nat.div_mul_cancel hdvd
  have hlow : whole unit b.tokens ≤ b.tokens := Nat.div_mul_le_self _ _
  rw [hfull, hmax] at h; omega

/-- Even a bad clock never stores more than a full bucket less the token it spent. -/
theorem take_le_max (max refill unit skew : Nat) (b next : Bucket) (now : Nat)
    (hb : b.tokens ≤ max) (h : take max refill unit skew b now = some next) :
    next.tokens + unit ≤ max := by
  unfold take at h; dsimp only at h
  have hr : refilled max refill b now ≤ max := Nat.min_le_left _ _
  have hw : ∀ held, whole unit held ≤ held := fun held => Nat.div_mul_le_self held unit
  have h1 := hw max; have h2 := hw (refilled max refill b now); have h3 := hw b.tokens
  split at h <;> split at h <;> first | contradiction | (split at h <;> cases h <;> dsimp only <;> omega)

/-- Source the model above stands for; the proof tests fail when any of it changes.
Its DynamoDB conditions are anchored in Conditions.lean. -/
def anchors : List (String × String) :=
  [("functions/logic/rate_limit.rs", "full.min(stored + (now_ms - last_refill) * refill_per_hour as i64)"),
   ("functions/logic/rate_limit.rs", "let whole = (held / TOKEN_UNITS) as f64;"),
   ("functions/logic/rate_limit.rs", "if whole < 1.0 {"),
   ("functions/logic/rate_limit.rs", "if whole == tokens.floor() {"),
   ("functions/logic/rate_limit.rs", "return Some((tokens - 1.0, last_refill));"),
   ("functions/logic/rate_limit.rs", "let unfinished_ms = held % TOKEN_UNITS / refill_per_hour as i64;"),
   ("functions/logic/rate_limit.rs", "Some((whole - 1.0, now_ms - unfinished_ms))"),
   ("functions/utils.rs", "let now = skew_tolerant_now(stored_refill, now_ms());"),
   ("functions/utils.rs", "take_token(&bucket, now, max_tokens, refill_per_hour)"),
   ("functions/utils.rs", "let update = if stored_refill == Some(last_refill) {"),
   ("functions/utils.rs", "\"SET tokens = tokens - :one\""),
   ("functions/utils.rs", "\"SET tokens = :t, lastRefill = :lr\"")]

end Proofs.RateLimit
