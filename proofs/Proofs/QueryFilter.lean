/-!
`buildFilter` in functions/query/index.ts turns a caller's filters into the S3 Vectors
filter. Tenant isolation rests on it: every query is ANDed with the caller's own userId,
and no caller-supplied condition can name userId.
Assumption: S3 Vectors applies `$and` as a conjunction.
-/
namespace Proofs.QueryFilter

/-- One condition `{ key: { op: value } }`; values are opaque here. -/
structure Cond (V : Type) where
  key : String
  op : String
  value : V

def allowedKeys : List String := ["authors", "documentId", "folder", "mimeType", "modality", "tags", "title", "year"]

/-- A caller's filter entry: a scalar, or an object of operators. `valid` stands for the
operator and value checks, which do not affect isolation. -/
inductive Entry (V : Type)
  | scalar (v : V)
  | ops (os : List (String × V))

/-- One filter entry: userId is skipped, an unknown or invalid one is refused. -/
def filterStep (valid : String → Entry V → Bool) (acc : List (Cond V)) (f : String × Entry V) :
    Except String (List (Cond V)) :=
  if f.1 = "userId" then Except.ok acc
  else if f.1 ∉ allowedKeys ∨ !valid f.1 f.2 then Except.error s!"Unsupported filter: {f.1}"
  else match f.2 with
    | .scalar v => Except.ok (acc ++ [⟨f.1, "$eq", v⟩])
    | .ops os => Except.ok (acc ++ os.map fun o => ⟨f.1, o.1, o.2⟩)

def buildFilter (valid : String → Entry V → Bool) (model user : V)
    (filters : List (String × Entry V)) : Except String (List (Cond V)) :=
  filters.foldlM (filterStep valid) [⟨"embeddingModel", "$eq", model⟩, ⟨"userId", "$eq", user⟩]

def userConds (l : List (Cond V)) : List (String × V) :=
  (l.filter (·.key == "userId")).map fun c => (c.op, c.value)

theorem fold_spec (valid : String → Entry V → Bool) (user : V) :
    ∀ (filters : List (String × Entry V)) (acc out : List (Cond V)),
      userConds acc = [("$eq", user)] → filters.foldlM (filterStep valid) acc = Except.ok out →
      userConds out = [("$eq", user)] ∧ acc <+: out
  | [], acc, out, h, hf => by
    simp only [List.foldlM_nil, pure, Except.pure, Except.ok.injEq] at hf; subst hf
    exact ⟨h, List.prefix_refl _⟩
  | f :: fs, acc, out, h, hf => by
    simp only [List.foldlM_cons, bind, Except.bind] at hf
    cases hs : filterStep valid acc f with
    | error e => rw [hs] at hf; cases hf
    | ok acc' =>
      rw [hs] at hf
      have hstep : userConds acc' = [("$eq", user)] ∧ acc <+: acc' := by
        unfold filterStep at hs
        split at hs
        · cases hs; exact ⟨h, List.prefix_refl _⟩
        · rename_i hk
          have hk' : (f.1 == "userId") = false := by simpa using hk
          split at hs
          · cases hs
          · split at hs
            · cases hs
              exact ⟨by simp [userConds, List.filter_append, hk'] at h ⊢; exact h, List.prefix_append _ _⟩
            · cases hs
              rename_i os _
              have hnone : (os.map fun o => (⟨f.1, o.1, o.2⟩ : Cond V)).filter (·.key == "userId") = [] := by
                simp [List.filter_map, Function.comp_def, hk']
              refine ⟨?_, List.prefix_append _ _⟩
              unfold userConds at h ⊢
              rw [List.filter_append, hnone, List.append_nil]; exact h
      obtain ⟨h1, h2⟩ := fold_spec valid user fs acc' out hstep.1 hf
      exact ⟨h1, hstep.2.trans h2⟩

/-- Every query is restricted to the caller: the filter's only userId condition is
`$eq` the caller's id, whatever the caller sends, and it is always present. -/
theorem caller_isolated (valid : String → Entry V → Bool) (model user : V)
    (filters : List (String × Entry V)) (out : List (Cond V))
    (h : buildFilter valid model user filters = .ok out) :
    userConds out = [("$eq", user)] ∧
      out.take 2 = [⟨"embeddingModel", "$eq", model⟩, ⟨"userId", "$eq", user⟩] := by
  obtain ⟨h1, h2⟩ := fold_spec valid user filters _ out (by simp [userConds]) h
  refine ⟨h1, ?_⟩
  obtain ⟨rest, rfl⟩ := h2
  simp

/-! ### Folder keys

`scopeFilters` runs before `buildFilter` for a key limited to a folder. `scope` is that folder and
`isPath` reads a string value; paths are lists of characters. -/

/-- The operators already on `folder`; a scalar is an equality. -/
def folderOps : Option (Entry V) → List (String × V)
  | none => []
  | some (.ops os) => os
  | some (.scalar v) => [("$eq", v)]

/-- Sets a key in place, or adds it at the end, as assigning to a JavaScript object does. -/
def setKey (k : String) (v : α) : List (String × α) → List (String × α)
  | [] => [(k, v)]
  | (k', v') :: rest => if k' = k then (k, v) :: rest else (k', v') :: setKey k v rest

def scopeFilters (toPath : V → Option (List Char)) (ofPath : List Char → V) (scope : List Char)
    (filters : List (String × Entry V)) : Except String (List (String × Entry V)) :=
  if scope = [] then .ok filters else
    let ops := folderOps (filters.lookup "folder")
    match ops.lookup "$startsWith" with
    | none => .ok (setKey "folder" (.ops (setKey "$startsWith" (ofPath scope) ops)) filters)
    | some v => match toPath v with
      | none => .ok (setKey "folder" (.ops ops) filters)
      | some p =>
        if scope.isPrefixOf p then
          .ok (setKey "folder" (.ops (setKey "$startsWith" v ops)) filters)
        else if p.isPrefixOf scope then
          .ok (setKey "folder" (.ops (setKey "$startsWith" (ofPath scope) ops)) filters)
        else .error "This key only reaches folder"

theorem setKey_mem (k : String) (v : α) : ∀ l : List (String × α), (k, v) ∈ setKey k v l
  | [] => by simp [setKey]
  | (k', v') :: rest => by
    unfold setKey; split
    · simp
    · exact List.mem_cons_of_mem _ (setKey_mem k v rest)

theorem mem_of_lookup {l : List (String × α)} {k : String} {v : α} (h : l.lookup k = some v) :
    (k, v) ∈ l := by
  obtain ⟨l1, l2, rfl, _⟩ := List.lookup_eq_some_iff.1 h; simp

/-- Every operator of an accepted entry ends up as a condition of the filter. -/
theorem fold_keeps (valid : String → Entry V → Bool) (key : String) (hk : key ≠ "userId")
    (os : List (String × V)) :
    ∀ (filters : List (String × Entry V)) (acc out : List (Cond V)),
      filters.foldlM (filterStep valid) acc = Except.ok out →
      (∀ c ∈ acc, c ∈ out) ∧ ((key, .ops os) ∈ filters →
        valid key (.ops os) = true ∧ ∀ o ∈ os, ⟨key, o.1, o.2⟩ ∈ out)
  | [], acc, out, hf => by
    simp only [List.foldlM_nil, pure, Except.pure, Except.ok.injEq] at hf; subst hf
    exact ⟨fun _ h => h, by simp⟩
  | f :: fs, acc, out, hf => by
    simp only [List.foldlM_cons, bind, Except.bind] at hf
    cases hs : filterStep valid acc f with
    | error e => rw [hs] at hf; cases hf
    | ok acc' =>
      rw [hs] at hf
      obtain ⟨h1, h2⟩ := fold_keeps valid key hk os fs acc' out hf
      have hacc : ∀ c ∈ acc, c ∈ acc' := by
        intro c hc; unfold filterStep at hs
        split at hs
        · cases hs; exact hc
        · split at hs
          · cases hs
          · split at hs <;> cases hs <;> exact List.mem_append_left _ hc
      refine ⟨fun c hc => h1 c (hacc c hc), fun hm => ?_⟩
      rcases List.mem_cons.1 hm with rfl | hm
      · unfold filterStep at hs
        simp only [hk, ite_false] at hs
        split at hs
        · cases hs
        · rename_i hv
          simp only [not_or, Bool.not_eq_true'] at hv
          cases hs
          exact ⟨by simpa using hv.2, fun o ho => h1 _ (List.mem_append_right _ (List.mem_map.2 ⟨o, ho, rfl⟩))⟩
      · exact h2 hm

/-- A search with a folder key always carries a `$startsWith` on `folder` that lies inside the
key's folder, whatever the caller sends. As conditions are ANDed, every result is inside it. -/
theorem folder_key_isolated (valid : String → Entry V → Bool) (toPath : V → Option (List Char))
    (ofPath : List Char → V) (hof : ∀ p, toPath (ofPath p) = some p) (model user : V)
    (hstr : ∀ os v, valid "folder" (.ops os) = true → ("$startsWith", v) ∈ os → (toPath v).isSome)
    (scope : List Char) (hs : scope ≠ []) (filters narrowed : List (String × Entry V))
    (out : List (Cond V)) (h1 : scopeFilters toPath ofPath scope filters = .ok narrowed)
    (h2 : buildFilter valid model user narrowed = .ok out) :
    ∃ v p, ⟨"folder", "$startsWith", v⟩ ∈ out ∧ toPath v = some p ∧ scope <+: p := by
  have key : ∀ os, narrowed = setKey "folder" (.ops os) filters →
      valid "folder" (.ops os) = true ∧ ∀ o ∈ os, ⟨"folder", o.1, o.2⟩ ∈ out := fun os he =>
    (fold_keeps valid "folder" (by decide) os narrowed _ out h2).2 (he ▸ setKey_mem _ _ _)
  have done : ∀ v p ops, toPath v = some p → scope <+: p →
      narrowed = setKey "folder" (.ops (setKey "$startsWith" v ops)) filters →
      ∃ v p, ⟨"folder", "$startsWith", v⟩ ∈ out ∧ toPath v = some p ∧ scope <+: p :=
    fun v p ops hv hp he => ⟨v, p, (key _ he).2 _ (setKey_mem _ _ _), hv, hp⟩
  unfold scopeFilters at h1
  simp only [hs, ite_false] at h1
  split at h1
  · cases h1; exact done _ _ _ (hof scope) (List.prefix_refl _) rfl
  · rename_i v hl
    split at h1
    · rename_i hn
      cases h1
      obtain ⟨hv, _⟩ := key _ rfl
      have := hstr _ v hv (mem_of_lookup hl)
      rw [hn] at this; cases this
    · rename_i p hp
      split at h1
      · rename_i hpre
        cases h1; exact done v p _ hp (List.isPrefixOf_iff_prefix.1 hpre) rfl
      · split at h1
        · cases h1; exact done _ _ _ (hof scope) (List.prefix_refl _) rfl
        · cases h1

/-- Source the model above stands for; the proof tests fail when any of it changes. -/
def anchors : List (String × String) :=
  [("functions/query/index.ts", "if (!scope) return filters;"),
   ("functions/query/index.ts", "!prefix.startsWith(scope) &&\n    !scope.startsWith(prefix)"),
   ("functions/query/index.ts", "typeof prefix === \"string\" && prefix.startsWith(scope) ? prefix : scope;"),
   ("functions/query/index.ts", "return { ...filters, folder: conditions };"),
   ("functions/query/index.ts", "if (key === \"userId\") continue;"),
   ("functions/query/index.ts", "{ userId: { $eq: userId } },"),
   ("functions/query/index.ts", "return { $and: conditions };"),
   ("functions/logic/query_filter.rs", "if key == \"userId\" {\n            continue;"),
   ("functions/logic/query_filter.rs", "json!({ \"userId\": { \"$eq\": user_id } }),"),
   ("functions/logic/query_filter.rs", "Ok(json!({ \"$and\": conditions }))"),
   ("functions/logic/query_filter.rs", "scoped.insert(\"folder\".to_string(), Value::Object(conditions));"),
   ("functions/query/mod.rs", "let filters = scope_filters(filters, scope)?;"),
   ("functions/query/mod.rs", "filter: build_filter(filters.as_ref(), user_id, &embedding_model())?,"),
   ("functions/query/mod.rs", ".filter(to_document(&request.filter))")]

end Proofs.QueryFilter
