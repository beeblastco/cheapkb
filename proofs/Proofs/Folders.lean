/-!
Folder paths. `parseFolder` in functions/utils.ts reads a path into its stored form, "a/b/" or
"" for the top level, and `isOwnedInScope` compares a row's folder with the folder an agent's
key is limited to by string prefix. The theorems show that a stored path is always well formed
and that the prefix test means "the same folder or one under it", never a sibling whose name
starts the same way.

Text is a list of characters. `nfc`, `trimBlank` (JavaScript's `!name.trim()`), `units` (UTF-16
length) and `bytes` (UTF-8 length) are parameters.
-/
namespace Proofs.Folders

structure Text where
  nfc : List Char → List Char
  trimBlank : List Char → Bool
  units : List Char → Nat
  bytes : List Char → Nat

/-- Unicode category Cc, the regex `\p{Cc}`. -/
def isControl (c : Char) : Bool := c.toNat < 32 || (127 ≤ c.toNat && c.toNat < 160)

/-- `String.prototype.split("/")`. -/
def split : List Char → List (List Char)
  | [] => [[]]
  | c :: cs =>
    if c = '/' then [] :: split cs
    else match split cs with
      | [] => [[c]]
      | n :: ns => (c :: n) :: ns

/-- A stored path: each name followed by a slash. -/
def path (names : List (List Char)) : List Char := names.flatMap (· ++ ['/'])

def nameError (t : Text) (name : List Char) : Option String :=
  if t.trimBlank name ∨ name = ['.'] ∨ name = ['.', '.'] then
    some "Folder names must not be blank, . or .."
  else if 100 < t.units name then some "Each folder name must be 100 characters or fewer"
  else if name.any isControl then some "Folder names must not contain control characters"
  else none

def dropSlash (p : List Char) : List Char := if p.getLast? = some '/' then p.dropLast else p

def parse (t : Text) (value : List Char) : Except String (List Char) :=
  if value = [] then .ok [] else
    let p := t.nfc value
    if p.head? = some '/' then .error "Folder must not start with /" else
      let names := split (dropSlash p)
      match names.findSome? (nameError t) with
      | some e => .error e
      | none =>
        if 512 < t.bytes (path names) then .error "Folder path must be 512 bytes or fewer"
        else .ok (path names)

theorem split_no_slash : ∀ (p : List Char), ∀ n ∈ split p, '/' ∉ n
  | [] => by simp [split]
  | c :: cs => by
    have ih := split_no_slash cs
    unfold split; split
    · intro n hn; rcases List.mem_cons.1 hn with rfl | hn
      · simp
      · exact ih n hn
    · rename_i hc
      split
      · intro n hn; simp at hn; subst hn; simp; exact fun h => hc h.symm
      · rename_i n ns hs
        rw [hs] at ih
        intro x hx; rcases List.mem_cons.1 hx with rfl | hx
        · simp only [List.mem_cons, not_or]
          exact ⟨fun h => hc h.symm, ih n (List.mem_cons_self ..)⟩
        · exact ih x (List.mem_cons_of_mem _ hx)

/-- What every stored path satisfies: names that are not blank, "." or "..", hold no slash or
control character and are at most 100 long, in a path of at most 512 bytes. -/
def WellFormed (t : Text) (folder : List Char) : Prop :=
  ∃ names, folder = path names ∧ (names ≠ [] → t.bytes folder ≤ 512) ∧
    ∀ n ∈ names, '/' ∉ n ∧ t.trimBlank n = false ∧ n ≠ ['.'] ∧ n ≠ ['.', '.'] ∧
      t.units n ≤ 100 ∧ n.any isControl = false

theorem parse_wellFormed (t : Text) (value folder : List Char) (h : parse t value = .ok folder) :
    WellFormed t folder := by
  unfold parse at h; dsimp only at h
  split at h
  · cases h; exact ⟨[], rfl, fun h => absurd rfl h, by simp⟩
  · split at h
    · cases h
    · split at h
      · cases h
      · rename_i hn
        split at h
        · cases h
        · rename_i hb
          cases h
          refine ⟨_, rfl, fun _ => by omega, fun n hmem => ⟨split_no_slash _ n hmem, ?_⟩⟩
          have he := List.findSome?_eq_none_iff.1 hn n hmem
          unfold nameError at he
          split at he
          · cases he
          · rename_i h1
            split at he
            · cases he
            · rename_i h2
              split at he
              · cases he
              · rename_i h3
                simp only [not_or, Bool.not_eq_true] at h1 h3
                exact ⟨h1.1, h1.2.1, h1.2.2, by omega, h3⟩

/-! ### The prefix test -/

theorem name_prefix {a b x y : List Char} (ha : '/' ∉ a) (hb : '/' ∉ b)
    (h : a ++ '/' :: x <+: b ++ '/' :: y) : a = b ∧ x <+: y := by
  induction a generalizing b with
  | nil =>
    cases b with
    | nil => exact ⟨rfl, by simpa using h⟩
    | cons c cs =>
      simp only [List.nil_append, List.cons_append, List.cons_prefix_cons] at h
      exact absurd (h.1 ▸ List.mem_cons_self ..) hb
  | cons c cs ih =>
    cases b with
    | nil =>
      simp only [List.nil_append, List.cons_append, List.cons_prefix_cons] at h
      exact absurd (h.1 ▸ List.mem_cons_self ..) ha
    | cons d ds =>
      simp only [List.cons_append, List.cons_prefix_cons] at h
      obtain ⟨h1, h2⟩ := ih (fun hm => ha (List.mem_cons_of_mem _ hm))
        (fun hm => hb (List.mem_cons_of_mem _ hm)) h.2
      exact ⟨by rw [h.1, h1], h2⟩

/-- The string prefix test on stored paths is the folder test: "a/b/" reaches "a/b/" and
"a/b/c/", and never "a/bc/". -/
theorem startsWith_iff_folder (scope folder : List (List Char)) (hs : ∀ n ∈ scope, '/' ∉ n)
    (hf : ∀ n ∈ folder, '/' ∉ n) : path scope <+: path folder ↔ scope <+: folder := by
  constructor
  · intro h
    induction scope generalizing folder with
    | nil => exact List.nil_prefix
    | cons a as ih =>
      cases folder with
      | nil => simp [path] at h
      | cons b bs =>
        have h' : a ++ '/' :: path as <+: b ++ '/' :: path bs := by simpa [path] using h
        obtain ⟨rfl, h2⟩ := name_prefix (hs a (List.mem_cons_self ..)) (hf b (List.mem_cons_self ..)) h'
        exact List.cons_prefix_cons.2 ⟨rfl, ih bs (fun n hn => hs n (List.mem_cons_of_mem _ hn))
          (fun n hn => hf n (List.mem_cons_of_mem _ hn)) h2⟩
  · rintro ⟨rest, rfl⟩
    exact ⟨path rest, by simp [path]⟩

/-! ### Row access -/

/-- The fields `isOwnedInScope` reads. A missing folder is the top level. -/
structure DocRow where
  userId : Option String
  folder : Option (List Char)
  movingTo : Option (List Char)

def ownedInScope (d : Option DocRow) (user : String) (scope : List Char) : Bool :=
  match d with
  | none => false
  | some d => d.userId == some user && scope.isPrefixOf (d.folder.getD []) &&
      scope.isPrefixOf (d.movingTo.getD scope)

/-- A row a key can reach belongs to the caller, sits inside the key's folder, and any queued
move keeps it there. -/
theorem owned_sound (d : Option DocRow) (user : String) (scope : List Char)
    (h : ownedInScope d user scope = true) :
    ∃ r, d = some r ∧ r.userId = some user ∧ scope <+: r.folder.getD [] ∧
      ∀ to, r.movingTo = some to → scope <+: to := by
  cases d with
  | none => cases h
  | some r =>
    simp only [ownedInScope, Bool.and_eq_true, beq_iff_eq, List.isPrefixOf_iff_prefix] at h
    exact ⟨r, rfl, h.1.1, h.1.2, fun to ht => by simpa [ht] using h.2⟩

/-- A key without a folder reaches every row of its owner and no one else's. -/
theorem owned_whole_account (r : DocRow) (user : String) :
    ownedInScope (some r) user [] = true ↔ r.userId = some user := by
  simp [ownedInScope]

/-- Source the model above stands for; the proof tests fail when any of it changes. -/
def anchors : List (String × String) :=
  [("functions/utils.ts", "const MAX_FOLDER_BYTES = 512;"),
   ("functions/utils.ts", "const MAX_FOLDER_NAME_LENGTH = 100;"),
   ("functions/utils.ts", "(document.folder ?? \"\").startsWith(scope) &&"),
   ("functions/utils.ts", "(document.movingTo ?? scope).startsWith(scope)"),
   ("functions/logic/folders.rs", "const MAX_FOLDER_BYTES: usize = 512;"),
   ("functions/logic/folders.rs", "const MAX_FOLDER_NAME_LENGTH: usize = 100;"),
   ("functions/logic/folders.rs", "&& text(\"folder\").unwrap_or(\"\").starts_with(scope)"),
   ("functions/logic/folders.rs", "&& text(\"movingTo\").unwrap_or(scope).starts_with(scope)"),
   ("functions/query/mod.rs", "is_owned_in_scope(rows.get(text(metadata, \"documentId\")), user_id, scope)"),
   ("functions/admin/delete.rs", "document.filter(|document| is_owned_in_scope(Some(document), &user_id, &scope))"),
   ("functions/admin/reindex.rs", "document.filter(|document| is_owned_in_scope(Some(document), &user_id, &scope))"),
   ("functions/admin/update.rs", "document.filter(|document| is_owned_in_scope(Some(document), &user_id, &scope))"),
   ("functions/admin/delete.rs", "if !is_owned_in_scope(current.as_ref(), user_id, scope) {")]

end Proofs.Folders
