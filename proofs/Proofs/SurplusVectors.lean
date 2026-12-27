/-!
What search still finds of a replaced file. Search reads the vector store, which has no
conditional writes, so a vector must be removed by whoever may have left it there.

This follows one chunk id that the new file does not use, through `finalize_replacement` and
then the new file's chunk run. Both list the chunk rows, delete the listed vectors, delete the
listed rows and delete the listed vectors again. Around them, runs for the old file go on: they
write rows, and embeds that claimed a row earlier write their vector late and then either mark
the row, find it refused and still there, or find it gone and delete their vector.

Assumptions: DynamoDB transactions are atomic and strong reads see them; no embed claims a row
of the old file after `reindexedAt` is written, and no chunk run for the old file writes rows
after the new file's chunk run has listed them; a run that starts a cleanup finishes it, since
a retry lists only the rows that are left; an embed that wrote a vector gets to settle it.
-/
namespace Proofs.SurplusVectors

/-- Where the replacement is. A cleanup's four steps repeat in the new file's chunk run. -/
inductive Phase where
  | start | listed | cleared | unrowed | cleaned
  | stamped | relisted | recleared | reunrowed | finished
  deriving DecidableEq

structure St where
  phase : Phase := .start
  /-- The chunk row, and whether it is EMBEDDED. -/
  row : Option Bool := none
  /-- The last list of rows had this one. -/
  inList : Bool := false
  vector : Bool := false
  /-- Embeds that claimed the row and have not written their vector. -/
  claimed : Nat := 0
  /-- Embeds that wrote their vector and have not settled it. -/
  written : Nat := 0
  /-- Embeds that found the row gone and are about to delete the vector. -/
  removing : Nat := 0

/-- Which parts of the cleanup exist. Without `relist` the chunk run trusts chunkCount, which
the replacement cleared. Without `clearAgain` a cleanup deletes vectors only before the rows. -/
structure Variant where
  relist : Bool
  clearAgain : Bool

def fixed : Variant := ⟨true, true⟩

def Phase.beforeStamp : Phase → Bool
  | .start | .listed | .cleared | .unrowed | .cleaned => true
  | _ => false

def Phase.beforeRelist : Phase → Bool
  | .stamped => true
  | p => p.beforeStamp

inductive Step (v : Variant) : St → St → Prop
  /-- A chunk run for the old file writes the row, unless it is EMBEDDED. -/
  | oldRow (s : St) (hp : s.phase.beforeRelist = true) (hr : s.row ≠ some true) :
      Step v s { s with row := some false }
  | claim (s : St) (hp : s.phase.beforeStamp = true) (hr : s.row = some false) :
      Step v s { s with claimed := s.claimed + 1 }
  | putVector (s : St) (n : Nat) (h : s.claimed = n + 1) :
      Step v s { s with claimed := n, written := s.written + 1, vector := true }
  /-- mark_chunk_embedded succeeds. -/
  | mark (s : St) (n : Nat) (h : s.written = n + 1) (hp : s.phase.beforeStamp = true)
      (hr : s.row = some false) : Step v s { s with written := n, row := some true }
  /-- The mark is refused, but the row is there, so the vector is left alone. -/
  | leave (s : St) (n : Nat) (h : s.written = n + 1) (hr : s.row ≠ none) :
      Step v s { s with written := n }
  | findGone (s : St) (n : Nat) (h : s.written = n + 1) (hr : s.row = none) :
      Step v s { s with written := n, removing := s.removing + 1 }
  | removeOwn (s : St) (n : Nat) (h : s.removing = n + 1) :
      Step v s { s with removing := n, vector := false }
  | list (s : St) (h : s.phase = .start) :
      Step v s { s with phase := .listed, inList := s.row.isSome }
  | clear (s : St) (h : s.phase = .listed) :
      Step v s { s with phase := .cleared, vector := s.vector && !s.inList }
  | dropRow (s : St) (h : s.phase = .cleared) :
      Step v s { s with phase := .unrowed, row := if s.inList then none else s.row }
  | clearAgain (s : St) (h : s.phase = .unrowed) :
      Step v s { s with phase := .cleaned, vector := s.vector && !(v.clearAgain && s.inList) }
  /-- The conditional META write that sets reindexedAt. -/
  | stamp (s : St) (h : s.phase = .cleaned) : Step v s { s with phase := .stamped }
  /-- remove_surplus_chunks in the new file's chunk run. Every row it sees here predates the
  stamp, so its createdAt filter keeps none of them. -/
  | relist (s : St) (h : s.phase = .stamped) :
      Step v s { s with phase := .relisted, inList := v.relist && s.row.isSome }
  | reclear (s : St) (h : s.phase = .relisted) :
      Step v s { s with phase := .recleared, vector := s.vector && !s.inList }
  | redropRow (s : St) (h : s.phase = .recleared) :
      Step v s { s with phase := .reunrowed, row := if s.inList then none else s.row }
  | reclearAgain (s : St) (h : s.phase = .reunrowed) :
      Step v s { s with phase := .finished, vector := s.vector && !(v.clearAgain && s.inList) }

/-- A settled document to replace: a vector there has its row. -/
def Initial (s : St) : Prop :=
  s.phase = .start ∧ s.claimed = 0 ∧ s.written = 0 ∧ s.removing = 0 ∧
    (s.vector = true → s.row ≠ none)

inductive Reachable (v : Variant) : St → Prop
  | init (s : St) : Initial s → Reachable v s
  | step (s t : St) : Reachable v s → Step v s t → Reachable v t

structure Inv (s : St) : Prop where
  /-- Whoever removes the vector: the row's next cleanup, an embed, or a running cleanup. -/
  owned : s.vector = true → s.row ≠ none ∨ 0 < s.written ∨ 0 < s.removing ∨
    ((s.phase = .unrowed ∨ s.phase = .reunrowed) ∧ s.inList = true)
  /-- Once the new run has listed the rows, a row still there was in its list. -/
  seen : s.phase = .relisted ∨ s.phase = .recleared → s.row ≠ none → s.inList = true
  gone : s.phase = .reunrowed ∨ s.phase = .finished → s.row = none

theorem inv_step (s t : St) (hi : Inv s) (h : Step fixed s t) : Inv t := by
  obtain ⟨ho, hs, hg⟩ := hi
  cases h <;> constructor <;> 
    simp_all [fixed, Phase.beforeStamp, Phase.beforeRelist, Option.isSome_iff_ne_none] <;> grind

theorem inv_reachable (s : St) (h : Reachable fixed s) : Inv s := by
  induction h with
  | init s h =>
    obtain ⟨hp, _, _, _, hv⟩ := h
    exact ⟨fun h => Or.inl (hv h), by simp [hp], by simp [hp]⟩
  | step s t _ hst ih => exact inv_step s t ih hst

/-- After the new file's chunk run has cleaned up, and once the embeds that were still running
have settled, nothing of the old file is left under a chunk id the new file does not use. -/
theorem no_old_text (s : St) (h : Reachable fixed s) (hp : s.phase = .finished)
    (hw : s.written = 0) (hr : s.removing = 0) : s.vector = false ∧ s.row = none := by
  obtain ⟨ho, _, hg⟩ := inv_reachable s h
  refine ⟨?_, hg (.inr hp)⟩
  cases hv : s.vector with
  | false => rfl
  | true => have := ho hv; simp_all

/-- With chunkCount gone and no new list, a row an old chunk run wrote and embedded during the
replacement's cleanup stays, and so does its vector. -/
theorem old_text_without_relist :
    ∃ s, Reachable ⟨false, true⟩ s ∧ s.phase = .finished ∧ s.written = 0 ∧ s.removing = 0 ∧
      s.vector = true := by
  let s0 : St := {}
  let s1 : St := { s0 with phase := .listed }
  let s2 : St := { s1 with row := some false }
  let s3 : St := { s2 with claimed := 1 }
  let s4 : St := { s3 with claimed := 0, written := 1, vector := true }
  let s5 : St := { s4 with written := 0, row := some true }
  refine ⟨{ s5 with phase := .finished }, ?_, rfl, rfl, rfl, rfl⟩
  have r1 : Reachable ⟨false, true⟩ s1 := .step _ _ (.init s0 (by simp [Initial, s0])) (.list s0 rfl)
  have r2 : Reachable ⟨false, true⟩ s2 := .step _ _ r1 (.oldRow s1 rfl nofun)
  have r3 : Reachable ⟨false, true⟩ s3 := .step _ _ r2 (.claim s2 rfl rfl)
  have r4 : Reachable ⟨false, true⟩ s4 := .step _ _ r3 (.putVector s3 0 rfl)
  have r5 : Reachable ⟨false, true⟩ s5 := .step _ _ r4 (.mark s4 0 rfl rfl rfl)
  have r6 := Reachable.step _ _ r5 (.clear s5 rfl)
  have r7 := Reachable.step _ _ r6 (.dropRow _ rfl)
  have r8 := Reachable.step _ _ r7 (.clearAgain _ rfl)
  have r9 := Reachable.step _ _ r8 (.stamp _ rfl)
  have r10 := Reachable.step _ _ r9 (.relist _ rfl)
  have r11 := Reachable.step _ _ r10 (.reclear _ rfl)
  have r12 := Reachable.step _ _ r11 (.redropRow _ rfl)
  exact Reachable.step _ _ r12 (.reclearAgain _ rfl)

/-- With one vector delete, an embed that writes its vector after that delete and marks its row
before the row is deleted leaves a vector no row names, which no later cleanup can find. -/
theorem old_text_without_clearAgain :
    ∃ s, Reachable ⟨true, false⟩ s ∧ s.phase = .finished ∧ s.written = 0 ∧ s.removing = 0 ∧
      s.vector = true := by
  let s0 : St := { row := some false }
  let s1 : St := { s0 with claimed := 1 }
  let s2 : St := { s1 with phase := .listed, inList := true }
  let s3 : St := { s2 with phase := .cleared }
  let s4 : St := { s3 with claimed := 0, written := 1, vector := true }
  let s5 : St := { s4 with written := 0, row := some true }
  refine ⟨{ s5 with phase := .finished, row := none, inList := false }, ?_, rfl, rfl, rfl, rfl⟩
  have r1 : Reachable ⟨true, false⟩ s1 := .step _ _ (.init s0 (by simp [Initial, s0])) (.claim s0 rfl rfl)
  have r2 : Reachable ⟨true, false⟩ s2 := .step _ _ r1 (.list s1 rfl)
  have r3 : Reachable ⟨true, false⟩ s3 := .step _ _ r2 (.clear s2 rfl)
  have r4 : Reachable ⟨true, false⟩ s4 := .step _ _ r3 (.putVector s3 0 rfl)
  have r5 : Reachable ⟨true, false⟩ s5 := .step _ _ r4 (.mark s4 0 rfl rfl rfl)
  have r6 := Reachable.step _ _ r5 (.dropRow s5 rfl)
  have r7 := Reachable.step _ _ r6 (.clearAgain _ rfl)
  have r8 := Reachable.step _ _ r7 (.stamp _ rfl)
  have r9 := Reachable.step _ _ r8 (.relist _ rfl)
  have r10 := Reachable.step _ _ r9 (.reclear _ rfl)
  have r11 := Reachable.step _ _ r10 (.redropRow _ rfl)
  exact Reachable.step _ _ r11 (.reclearAgain _ rfl)

/-- Source the model above stands for; the proof tests fail when any of it changes. -/
def anchors : List (String × String) :=
  [("functions/s3/ingest_adapter.rs", "delete_document_chunk_records(&chunk_items, &table_name).await?;\n    // An old embed may have written a vector and counted it before its row was deleted.\n    delete_chunk_vectors(&chunk_items, &vector_bucket_name, &vector_index_name).await?;"),
   ("functions/chunk/mod.rs", "let listed = list_document_chunk_items(document_id, &table_name).await?;"),
   ("functions/chunk/mod.rs", "text(chunk, \"createdAt\") <= reset_at && !known.contains(text(chunk, \"sk\"))"),
   ("functions/chunk/mod.rs", "delete_chunk_vectors(&surplus, &vector_bucket_name, &vector_index_name).await?;\n    delete_document_chunk_records(&surplus, &table_name).await?;\n    // An embed that saw its row just before the delete may have written its vector since.\n    delete_chunk_vectors(&surplus, &vector_bucket_name, &vector_index_name).await?;"),
   ("functions/embed/mod.rs", "(document.filter(|document| !is_deleting(document)), existing)")]

end Proofs.SurplusVectors
