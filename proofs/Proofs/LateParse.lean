/-!
A parse can still be running when its file is replaced: SQS delivered its message twice, or it
is a retry. It would write the old file's text under the key the new file's parse uses, and the
chunk stage would index it as current, since it stamps rows later than the last reset.

A reset is a write of META's `reindexedAt`, by a replacement or a reindex. The parse reads it when
it starts and marks the document PARSED only while it is the same. Its chunk message carries it
with the S3 version of the text it wrote, and the chunk stage drops a message with another reset.

Assumptions: DynamoDB conditional writes are atomic; every reset writes a new `reindexedAt`; a parse
that read a reset reads the file that reset stands for, not one still being uploaded over it; and a
reindex from the stored text finds the current file's, so it does not run in the moment between a
late parse's write and the delete of that version.
-/
namespace Proofs.LateParse

/-- Text parsed from file `text` by a run that read reset `gen`. -/
structure Parsed where
  gen : Nat
  text : Nat

structure St where
  /-- How often the document was reset, which `reindexedAt` stands for. -/
  gen : Nat := 0
  file : Nat := 0
  /-- Which file's text the latest S3 version of the parsed copy holds. -/
  latest : Nat := 0
  parsing : List Parsed := []
  queued : List Parsed := []
  /-- Chunk rows: `gen` is the last reset their run saw, which their createdAt is later than. -/
  rows : List Parsed := []

/-- Which guards exist: the chunk stage's check of the message's reset, and its read of the exact
version the parse wrote. The condition on PARSED is always there: it keeps the stored copy, which a
later reindex reads, from staying the old file's. -/
structure Variant where
  checkChunk : Bool
  ownVersion : Bool

def fixed : Variant := ⟨true, true⟩

inductive Step (v : Variant) : St → St → Prop
  /-- start_stage returns the row, and the parse reads the raw file. -/
  | start (s : St) : Step v s { s with parsing := s.parsing ++ [⟨s.gen, s.file⟩] }
  /-- It stores the text before it marks the document, whether or not the mark will pass. -/
  | store (s : St) (p : Parsed) (hp : p ∈ s.parsing) : Step v s { s with latest := p.text }
  | mark (s : St) (p : Parsed) (hp : p ∈ s.parsing) (h : p.gen = s.gen) :
      Step v s { s with queued := s.queued ++ [p] }
  /-- A chunk run for a delivered message; any message can be delivered again. -/
  | chunk (s : St) (p : Parsed) (hp : p ∈ s.queued) (h : v.checkChunk = true → p.gen = s.gen) :
      Step v s { s with rows := s.rows ++ [⟨s.gen, if v.ownVersion then p.text else s.latest⟩] }
  | replace (s : St) : Step v s { s with gen := s.gen + 1, file := s.file + 1 }
  /-- A reindex that starts from the stored text queues a chunk message for its own reset. -/
  | reindex (s : St) : Step v s { s with gen := s.gen + 1, queued := s.queued ++ [⟨s.gen + 1, s.file⟩] }

inductive Reachable (v : Variant) : St → Prop
  | init : Reachable v {}
  | step (s t : St) : Reachable v s → Step v s t → Reachable v t

/-- Text that names the last reset is the current file's. -/
def Good (s : St) (p : Parsed) : Prop := p.gen ≤ s.gen ∧ (p.gen = s.gen → p.text = s.file)

structure Inv (s : St) : Prop where
  parsing : ∀ p ∈ s.parsing, Good s p
  queued : ∀ p ∈ s.queued, Good s p
  rows : ∀ p ∈ s.rows, Good s p

theorem inv_step (s t : St) (hi : Inv s) (h : Step fixed s t) : Inv t := by
  obtain ⟨h1, h2, h3⟩ := hi
  have keep : ∀ {l : List Parsed} {q : Parsed}, (∀ p ∈ l, Good s p) → Good s q →
      ∀ p ∈ l ++ [q], Good s p := by
    intro l q hl hq p hp
    rcases List.mem_append.1 hp with hp | hp
    · exact hl p hp
    · rw [List.mem_singleton.1 hp]; exact hq
  have old : ∀ {l : List Parsed} (f : Nat), (∀ p ∈ l, Good s p) →
      ∀ p ∈ l, p.gen ≤ s.gen + 1 ∧ (p.gen = s.gen + 1 → p.text = f) := by
    intro l f hl p hp; have := (hl p hp).1; exact ⟨by omega, by omega⟩
  cases h with
  | start => exact ⟨keep h1 ⟨Nat.le_refl _, fun _ => rfl⟩, h2, h3⟩
  | store => exact ⟨h1, h2, h3⟩
  | mark p hp _ => exact ⟨h1, keep h2 (h1 p hp), h3⟩
  | chunk p hp h => exact ⟨h1, h2, keep h3 ⟨Nat.le_refl _, fun _ => (h2 p hp).2 (h rfl)⟩⟩
  | replace => exact ⟨old _ h1, old _ h2, old _ h3⟩
  | reindex =>
    refine ⟨old _ h1, fun p hp => ?_, old _ h3⟩
    rcases List.mem_append.1 hp with hp | hp
    · exact old _ h2 p hp
    · rw [List.mem_singleton.1 hp]; exact ⟨Nat.le_refl _, fun _ => rfl⟩

/-- Every chunk row newer than the last reset holds the current file's text, however late a parse
or chunk message of an older file is. The embed stage drops the older rows. -/
theorem current_rows_hold_current_file (s : St) (h : Reachable fixed s) :
    ∀ p ∈ s.rows, p.gen = s.gen → p.text = s.file := by
  have hi : Inv s := by
    induction h with
    | init => exact ⟨nofun, nofun, nofun⟩
    | step s t _ hst ih => exact inv_step s t ih hst
  exact fun p hp => (hi.rows p hp).2

/-- With only the condition on PARSED, a chunk message queued just before the replacement still
has its old text indexed as current. -/
theorem old_text_without_checkChunk :
    ∃ s, Reachable ⟨false, true⟩ s ∧ ∃ p ∈ s.rows, p.gen = s.gen ∧ p.text ≠ s.file := by
  have r1 : Reachable ⟨false, true⟩ _ := .step _ _ .init (.start _)
  have r2 := Reachable.step _ _ r1 (.mark _ ⟨0, 0⟩ (by simp) rfl)
  have r3 := Reachable.step _ _ r2 (.replace _)
  have r4 := Reachable.step _ _ r3 (.chunk _ ⟨0, 0⟩ (by simp) nofun)
  exact ⟨_, r4, ⟨1, 0⟩, by simp, rfl, by simp⟩

/-- A chunk run that reads the latest version can find the old text a late parse just stored. -/
theorem old_text_without_ownVersion :
    ∃ s, Reachable ⟨true, false⟩ s ∧ ∃ p ∈ s.rows, p.gen = s.gen ∧ p.text ≠ s.file := by
  have r1 : Reachable ⟨true, false⟩ _ := .step _ _ .init (.start _)
  have r2 := Reachable.step _ _ r1 (.replace _)
  have r3 := Reachable.step _ _ r2 (.start _)
  have r4 := Reachable.step _ _ r3 (.mark _ ⟨1, 1⟩ (by simp) rfl)
  have r5 := Reachable.step _ _ r4 (.store _ ⟨0, 0⟩ (by simp))
  have r6 := Reachable.step _ _ r5 (.chunk _ ⟨1, 1⟩ (by simp) (fun _ => rfl))
  exact ⟨_, r6, ⟨1, 0⟩, by simp, rfl, by simp⟩

/-- Source the model above stands for; the proof tests fail when any of it changes.
The conditions on PARSED and CHUNKING are anchored in Conditions.lean. -/
def anchors : List (String × String) :=
  [("functions/parse/mod.rs", "let reindexed_at = text(&document, \"reindexedAt\");"),
   ("functions/parse/mod.rs", "remove_own_text(written).await?;"),
   ("functions/parse/mod.rs", "\"reindexedAt\": reindexed_at,"),
   ("functions/parse/mod.rs", "message[\"parsedVersion\"] = version_id.as_str().into();"),
   ("functions/chunk/mod.rs", "start_stage(document_id, &table_name, \"CHUNKING\", &now, reindexed_at).await?;"),
   ("functions/chunk/mod.rs", ".set_version_id(parsed_version.map(str::to_owned))"),
   ("functions/admin/reindex.rs", "\"reindexedAt\": now,")]

end Proofs.LateParse
