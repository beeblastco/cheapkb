import Lean.Data.Json
import Proofs

/-!
`lake exe vectors` writes the test vectors in proofs/vectors/. Each one runs a proved
model on a deterministic input. functions/logic/tests/proofs.rs and
functions/documents/tests/proofs.rs run the Rust on the same input and expect the same output,
and the first also checks the source still contains every anchored snippet.

`lake exe vectors <dir> <seed> <rounds>` writes other random cases to another folder.
-/

open Lean (Json ToJson toJson)

namespace Vectors

/-- A deterministic pseudo-random sequence, so regenerating gives identical files. -/
def lcg (seed : Nat) : Nat := (seed * 1103515245 + 12345) % 2147483648

def pick (seed : Nat) (xs : List α) (default : α) : α := xs.getD (seed % xs.length) default

/-- Byte length of JSON.stringify(s) for a string, with the JavaScript escapes. -/
def jsonStringBytes (s : String) : Nat :=
  2 + s.toList.foldl (fun n c =>
    n + if c = '"' ∨ c = '\\' ∨ c = '\n' ∨ c = '\r' ∨ c = '\t' ∨ c.toNat = 8 ∨ c.toNat = 12 then 2
      else if c.toNat < 32 then 6 else c.utf8Size) 0

/-- JavaScript's WhiteSpace and LineTerminator code points, which `String.prototype.trim`
strips. -/
def jsIsSpace (c : Char) : Bool :=
  [9, 10, 11, 12, 13, 32, 160, 5760, 8232, 8233, 8239, 8287, 12288, 65279].contains c.toNat ||
    (8192 ≤ c.toNat && c.toNat ≤ 8202)

def jsTrim (s : String) : String :=
  String.ofList ((s.toList.dropWhile jsIsSpace).reverse.dropWhile jsIsSpace).reverse

/-- `String.prototype.toLowerCase` on ASCII, Latin-1, basic Greek and Cyrillic capitals. The
vectors use only those letters, and no final Σ, whose lowercase depends on context. -/
def jsLowerChar (c : Char) : Char :=
  let n := c.toNat
  if 65 ≤ n && n ≤ 90 then Char.ofNat (n + 32)
  else if 192 ≤ n && n ≤ 222 && n != 215 then Char.ofNat (n + 32)
  else if 913 ≤ n && n ≤ 937 && n != 930 then Char.ofNat (n + 32)
  else if 1040 ≤ n && n ≤ 1071 then Char.ofNat (n + 32)
  else if 1024 ≤ n && n ≤ 1039 then Char.ofNat (n + 80)
  else c

def jsLower (s : String) : String := String.ofList (s.toList.map jsLowerChar)

def jsonArrayBytes (xs : List String) : Nat :=
  2 + (xs.map jsonStringBytes).sum + (xs.length - 1)

def obj (fields : List (String × Json)) : Json := Json.mkObj fields

def strs (xs : List String) : Json := Json.arr (xs.map Json.str).toArray

def nats (xs : List Nat) : Json := Json.arr (xs.map fun n => toJson n).toArray

def write (dir name : String) (cases : List Json) : IO Unit := do
  IO.FS.createDirAll dir
  IO.FS.writeFile s!"{dir}/{name}.json" ((Json.arr cases.toArray).pretty 100 ++ "\n")

/-! ### truncateUtf8 -/

def word (seed n : Nat) : String :=
  String.ofList ((List.range n).map fun i => pick (seed + i * 7) "abcdéfghij€klmnop😀qrstuvwxyz ".toList 'a')

def truncateCases (seed : Nat) : List Json := Id.run do
  let fixed := ["", "hello", "héllo wörld", "€ euro €€", "emoji 😀 mix 😀😀!", "日本語のテキスト", "aé€😀aé€😀"]
  let texts := if seed = 0 then fixed else (List.range 5).map fun i => word (lcg seed + i) (seed % 30 + i)
  let mut out := []
  for text in texts do
    let bs := text.toUTF8.toList
    for maxBytes in List.range (bs.length + 2) do
      let cut := Proofs.Truncate.truncate bs maxBytes
      let expected := String.fromUTF8! (ByteArray.mk cut.toArray)
      out := out ++ [obj [("text", .str text), ("maxBytes", toJson maxBytes), ("expected", .str expected)]]
  return out

/-! ### fitFilterableMetadata -/

/-- The required fields every vector carries, as JSON and with their byte size. -/
def requiredFields : List (String × Json) :=
  [("documentId", .str "doc_0d1e"), ("userId", .str "user-7"), ("chunkId", .str "chunk_doc_0d1e_12"),
   ("modality", .str "text"), ("embeddingModel", .str "us.cohere.embed-v4:0"),
   ("pageStart", toJson (3 : Nat)), ("pageEnd", toJson (4 : Nat)), ("tokenCount", toJson (700 : Nat))]

def requiredBytes : List Nat :=
  [jsonStringBytes "doc_0d1e", jsonStringBytes "user-7", jsonStringBytes "chunk_doc_0d1e_12",
   jsonStringBytes "text", jsonStringBytes "us.cohere.embed-v4:0", 1, 1, 3]

/-- The filterable size of a record: `{` entries `}`, each `"key":value`, comma separated. -/
def metaBytes (m : Proofs.Metadata.Meta) : Nat :=
  let entries : List Nat :=
    (requiredFields.zip requiredBytes).map (fun (f, b) => jsonStringBytes f.1 + 1 + b) ++
    (m.sourceKey.toList.map fun v => jsonStringBytes "sourceKey" + 1 + jsonStringBytes v) ++
    (m.title.toList.map fun v => jsonStringBytes "title" + 1 + jsonStringBytes v) ++
    (m.tags.toList.map fun v => jsonStringBytes "tags" + 1 + jsonArrayBytes v) ++
    (m.authors.toList.map fun v => jsonStringBytes "authors" + 1 + jsonArrayBytes v)
  2 + entries.sum + (entries.length - 1)

def fits (m : Proofs.Metadata.Meta) : Bool := metaBytes m ≤ 2048

def metaJson (m : Proofs.Metadata.Meta) (extra : List (String × Json)) : Json :=
  obj (requiredFields ++ extra ++ (m.sourceKey.toList.map fun v => ("sourceKey", .str v)) ++
    (m.title.toList.map fun v => ("title", .str v)) ++ (m.tags.toList.map fun v => ("tags", strs v)) ++
    (m.authors.toList.map fun v => ("authors", strs v)))

def metadataCases (start : Nat) : List Json := Id.run do
  let mut out := []
  let mut seed := 17 + start
  for scale in [1, 20, 60, 100, 140, 300] do
    for variant in List.range 6 do
      seed := lcg seed
      let tagCount := seed % 21
      let tags := (List.range tagCount).map fun i => word (seed + i) (1 + (seed / 7 + i * 13) % scale % 100)
      let authors := (List.range (seed / 11 % 21)).map fun i => word (seed + 97 * i) (1 + (seed / 3 + i) % scale % 100)
      let m : Proofs.Metadata.Meta :=
        { sourceKey := if variant % 3 = 0 then none else some ("raw/doc_0d1e/" ++ word seed (scale % 150 + 5))
          title := if variant % 4 = 1 then none else some (word (seed + 1) (scale * 3 % 210 + 1))
          tags := if variant = 2 then none else some tags
          authors := if variant = 5 then none else some authors }
      -- text and chunkPreview are not filterable, so they never count against the cap.
      let extra : List (String × Json) := if variant % 2 = 0 then [("text", .str (word seed 3000)), ("chunkPreview", .str (word seed 200))] else []
      out := out ++ [obj [("input", metaJson m extra), ("expected", metaJson (Proofs.Metadata.fit fits m) extra)]]
  -- Records of exactly 2,048 and 2,049 filterable bytes: the first is kept whole.
  let tags := ["alpha", "beta", "gamma"]
  let base := metaBytes { title := some "", tags := some tags }
  for n in [2048 - base, 2049 - base] do
    let m : Proofs.Metadata.Meta := { title := some (String.ofList (List.replicate n 'x')), tags := some tags }
    out := out ++ [obj [("input", metaJson m []), ("expected", metaJson (Proofs.Metadata.fit fits m) [])]]
  -- Over the cap by its tags alone, with a title that fills it to the byte or is one too long.
  let titled := metaBytes { title := some "" }
  for n in [2048 - titled, 2049 - titled] do
    let m : Proofs.Metadata.Meta := { title := some (String.ofList (List.replicate n 'x')), tags := some tags }
    out := out ++ [obj [("input", metaJson m []), ("expected", metaJson (Proofs.Metadata.fit fits m) [])]]
  return out

/-! ### splitIntoChunks with a one-token-per-character tokenizer -/

/-- One chunker vector: pages, settings and the proved model's chunks or error. -/
def chunkerCase (pages : List (Nat × String)) (maxT overlap maxChunks : Nat) : Json :=
  let model : List Proofs.Chunker.Page := pages.map fun (n, t) =>
    { number := n, toks := t.toList.map Char.toNat, blank := (jsTrim t).isEmpty }
  let decode : List Nat → String := fun ts => String.ofList (ts.map Char.ofNat)
  let expected : Json := match Proofs.Chunker.chunks maxT overlap maxChunks [10, 10] decode jsTrim model with
    | .ok cs => obj [("chunks", Json.arr (cs.map fun c =>
        obj [("text", .str c.text), ("pageStart", toJson c.pageStart), ("pageEnd", toJson c.pageEnd)]).toArray)]
    | .error e => obj [("error", .str e)]
  let pagesJson := Json.arr (pages.map fun (n, t) => obj [("pageNumber", toJson n), ("text", .str t)]).toArray
  obj [("pages", pagesJson), ("maxTokens", toJson maxT), ("overlapTokens", toJson overlap),
    ("maxChunks", toJson maxChunks), ("expected", expected)]

def chunkerCases (start : Nat) : List Json := Id.run do
  let vocab := ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "x", "yz", "\n", "  ",
    "         ", "\x0c", "\u00a0", "\u3000", "ñandú", "Ωmega", "日本"]
  let mut out := []
  let mut seed := 4242 + start
  for (maxT, overlap) in [(5, 0), (5, 1), (8, 2), (13, 4), (21, 5), (50, 10), (3, 2)] do
    for maxChunks in [4, 1000] do
      for _ in List.range 4 do
        seed := lcg seed
        let pageCount := 1 + seed % 5
        let mut pages : List (Nat × String) := []
        let mut number := 1
        for p in List.range pageCount do
          seed := lcg seed
          number := number + 1 + seed % 3
          let words := (List.range (seed % 12)).map fun i => pick (seed / 5 + i * 31 + p) vocab "x"
          let text := if seed % 7 = 0 then "\x0c \u00a0" else String.intercalate " " words
          pages := pages ++ [(number, jsTrim text)]
        out := out ++ [chunkerCase pages maxT overlap maxChunks]
  -- A window of only form feeds is blank to JavaScript's trim, so it is no chunk.
  return out ++ [chunkerCase [(1, "ab\x0c\x0ccd")] 2 0 2, chunkerCase [(1, "ab\u3000\u3000cd")] 2 0 2]

/-! ### currentCycle on the Gregorian calendar -/

/-- Days since 1970-01-01 of the first of month m (0 is January), after Howard Hinnant's days_from_civil. -/
def daysFromCivil (y m : Nat) : Int :=
  let y' : Int := if m < 2 then y - 1 else y
  let era := (if y' ≥ 0 then y' else y' - 399) / 400
  let yoe := y' - era * 400
  let mp : Int := (m + 10) % 12
  let doy := (153 * mp + 2) / 5
  let doe := yoe * 365 + yoe / 4 - yoe / 100 + doy
  era * 146097 + doe - 719468

def monthOf (y0 m0 k : Nat) : Nat × Nat := (y0 + (m0 + k) / 12, (m0 + k) % 12)

def monthStart (y0 m0 : Nat) : Nat → Nat
  | 0 => (daysFromCivil y0 m0).toNat
  | k + 1 => monthStart y0 m0 k + Proofs.Billing.monthDays (monthOf y0 m0 k).1 (monthOf y0 m0 k).2

/-- The calendar the vectors use is an instance of the one the cycle theorems assume. -/
def civil (y0 m0 : Nat) : Proofs.Billing.Calendar where
  start := monthStart y0 m0
  len k := Proofs.Billing.monthDays (monthOf y0 m0 k).1 (monthOf y0 m0 k).2
  len_pos _ := Proofs.Billing.monthDays_pos _ _
  contiguous _ := rfl

def dayMs : Nat := 86400000

def cycleCases : List Json := Id.run do
  let mut out := []
  for (y, m, d) in [(2024, 0, 31), (2024, 1, 29), (2023, 0, 30), (2025, 4, 15), (2026, 11, 31), (2024, 7, 1), (2100, 0, 31)] do
    let c := civil y m
    let anchorMs := fun k => Proofs.Billing.anchor c d k * dayMs
    for k in [0, 1, 2, 5, 13] do
      for offset in [0, 1, dayMs / 2, dayMs * 3 + 7] do
        let now := anchorMs k + offset
        let idx := Proofs.Billing.cycleIndex anchorMs now 0 (now + 1)
        let created := (daysFromCivil y m).toNat * dayMs + (d - 1) * dayMs + 3600000 * 13
        out := out ++ [obj [("createdAtMs", toJson created), ("nowMs", toJson now),
          ("startMs", toJson (anchorMs idx)), ("endMs", toJson (anchorMs (idx + 1)))]]
      let edge := anchorMs (k + 1) - 1
      let idx := Proofs.Billing.cycleIndex anchorMs edge 0 (edge + 1)
      let created := (daysFromCivil y m).toNat * dayMs + (d - 1) * dayMs
      out := out ++ [obj [("createdAtMs", toJson created), ("nowMs", toJson edge),
        ("startMs", toJson (anchorMs idx)), ("endMs", toJson (anchorMs (idx + 1)))]]
  return out

/-! ### storageCostNanoUsd -/

/-- storageCostNanoUsd as the proved `piece`: 23,000,000 nano USD per GiB-month, with time
in milliseconds, so the denominator is 1000 × 2,592,000 s × 2^30 bytes. -/
def storageCost (bytes ms : Nat) : Nat :=
  Proofs.Billing.piece (1000 * 2592000 * 1073741824) 23000000 bytes ms

def storageCostCases : List Json := Id.run do
  let mut out := []
  -- 2^23 bytes for a month cost exactly half a nano USD more than a whole number.
  for bytes in [0, 1, 1000, 8388608, 52428800, 1073741824, 1610612736, 123456789012] do
    for ms in [0, 1, 999, 1000, 60000, 3600000, 86400000, 2592000000, 2678400000] do
      out := out ++ [obj [("bytes", toJson bytes), ("milliseconds", toJson ms), ("expected", toJson (storageCost bytes ms))]]
  return out

/-! ### packEmbeddingBatches -/

def emptyRequestBytes : Nat :=
  ("{\"input_type\":\"search_document\",\"inputs\":[],\"embedding_types\":[\"float\"],\"output_dimension\":1024,\"max_tokens\":128000,\"truncate\":\"RIGHT\"}").utf8ByteSize

def inputBytes (text : String) : Nat :=
  ("{\"content\":[{\"type\":\"text\",\"text\":}]}").utf8ByteSize + jsonStringBytes text

/-- A packing input: its owner, a text and how often the text repeats (to reach MBs). -/
def packItem (owner text : String) (rep : Nat) : Json × Proofs.Batching.Item :=
  (obj [("userId", .str owner), ("text", .str text), ("repeat", toJson rep)],
   { owner := owner.hash.toNat, bytes := inputBytes "" + rep * (jsonStringBytes text - 2) })

def packingCases (start : Nat) : List Json := Id.run do
  let lim : Proofs.Batching.Limits := { maxItems := 96, maxBytes := 19 * 1024 * 1024, emptyBytes := emptyRequestBytes }
  let mut inputs : List (List (Json × Proofs.Batching.Item)) := []
  let mut seed := 99 + start
  for n in [0, 1, 5, 96, 97, 150, 200, 300] do
    for owners in [1, 2, 3] do
      seed := lcg seed
      inputs := inputs ++ [(List.range n).map fun i =>
        let owner := if owners = 1 then 0 else (seed / (i / 40 + 1) + i / 37) % owners
        packItem s!"user-{owner}" (word (seed + i) (1 + (seed + i) % 40)) 1]
  -- Inputs of several MB, so the 19 MB request limit decides the split, and one too large.
  for (count, text, mb) in [(6, "a", 4), (5, "€", 2), (9, "ab\"c", 1), (3, "x", 9), (2, "😀", 3)] do
    seed := lcg seed
    inputs := inputs ++ [(List.range count).map fun i =>
      packItem s!"user-{(seed + i / 4) % 2}" text ((mb * 1048576 + (seed + i * 7919) % 900000) / text.length)]
  inputs := inputs ++ [[packItem "user-0" "a" 100, packItem "user-0" "z" (19 * 1048576)]]
  -- Requests of exactly 19 MiB and one byte more, as two inputs and as one.
  let base := inputBytes ""
  let pair := lim.maxBytes - emptyRequestBytes - 2 * base - 1 - 1000
  let single := lim.maxBytes - emptyRequestBytes - base
  inputs := inputs ++ [[packItem "user-0" "a" 1000, packItem "user-0" "b" pair],
    [packItem "user-0" "a" 1000, packItem "user-0" "b" (pair + 1)],
    [packItem "user-0" "c" single], [packItem "user-0" "c" (single + 1)]]
  return inputs.map fun items =>
    let sizes := match Proofs.Batching.packAll lim (items.map Prod.snd) with
      | .ok bs => nats (bs.map List.length)
      | .error _ => .null
    obj [("items", Json.arr (items.map Prod.fst).toArray), ("batchSizes", sizes)]

/-! ### buildFilter -/

def filtersJson (fs : List (String × Proofs.QueryFilter.Entry Json)) : Json :=
  Json.arr (fs.map fun (k, e) => match e with
    | .scalar v => Json.arr #[.str k, .str "scalar", v]
    | .ops os => Json.arr #[.str k, .str "ops", Json.arr (os.map fun (o, v) => Json.arr #[.str o, v]).toArray]).toArray

/-- One to three filters with distinct keys and operators, some of them invalid. -/
def randomFilters (seed : Nat) : List (String × Proofs.QueryFilter.Entry Json) :=
  let values : List Json := [.str "a/b/", .str "a/b/c/", .str "a/bc/", .str "a/", .str "", .str "x", toJson (3 : Nat),
    .bool false, .null, strs ["a", "b"], strs [], Json.arr #[.null]]
  let value := fun i => pick (lcg (seed + i) / 11) values .null
  let folder : String × Proofs.QueryFilter.Entry Json :=
    if seed / 64 % 3 = 0 then ("folder", .scalar (value 5))
    else ("folder", .ops ([("$startsWith", value 6), ("$eq", value 7), ("$in", value 8)].drop (seed / 256 % 4)))
  let other : List (String × Proofs.QueryFilter.Entry Json) :=
    [(pick (lcg seed / 13) ["title", "year", "tags", "userId", "color"] "title", .scalar (value 1)),
     (pick (lcg seed / 17) ["authors", "documentId", "mimeType"] "authors",
       .ops [(pick (lcg seed / 19) ["$eq", "$gte", "$in", "$ne"] "$eq", value 2)])]
  match seed / 16 % 4 with
  | 0 => [folder]
  | 1 => folder :: other.take 1
  | 2 => other.drop 1 ++ [folder]
  | _ => other

def isScalar : Json → Bool
  | .str _ | .num _ | .bool _ => true
  | _ => false

def validOperator (op : String) (v : Json) : Bool :=
  if op = "$gte" ∨ op = "$lte" then (match v with | .num _ => true | _ => false)
  else if op = "$startsWith" then (match v with | .str _ => true | _ => false)
  else if op = "$in" then (match v with
    | .arr xs => 0 < xs.size && xs.size ≤ 100 && xs.all isScalar
    | _ => false)
  else isScalar v

/-- The concrete checks buildFilter runs, as the `valid` the isolation theorem allows. -/
def validEntry (_ : String) : Proofs.QueryFilter.Entry Json → Bool
  | .scalar v => isScalar v
  | .ops os => !os.isEmpty && os.all fun (o, v) =>
      ["$eq", "$gte", "$lte", "$in", "$startsWith"].contains o && validOperator o v

def filterCases (start : Nat) : List Json := Id.run do
  let fixed : List (List (String × Proofs.QueryFilter.Entry Json)) :=
    [ [],
      [("userId", .scalar (.str "attacker"))],
      [("title", .scalar (.str "Report")), ("userId", .scalar (.str "attacker"))],
      [("year", .ops [("$gte", toJson (2020 : Nat)), ("$lte", toJson (2024 : Nat))])],
      [("tags", .ops [("$in", strs ["a", "b"])]), ("modality", .scalar (.str "text"))],
      [("userId", .ops [("$in", strs ["attacker", "victim"])]), ("documentId", .scalar (.str "doc-1"))],
      [("$or", .scalar (.str "x"))],
      [("title", .ops [("$ne", .str "x")])],
      [("year", .ops [("$gte", .str "2020")])],
      [("tags", .ops [("$in", strs [])])],
      [("authors", .ops [])],
      [("mimeType", .scalar (.bool true)), ("year", .scalar (toJson (2021 : Nat)))],
      [("folder", .ops [("$startsWith", .str "Projects/acme/")]), ("userId", .scalar (.str "attacker"))],
      [("folder", .ops [("$startsWith", toJson (1 : Nat))])] ]
  let cases := if start = 0 then fixed else (List.range 40).map fun i => randomFilters (lcg (start + i))
  return cases.map fun fs =>
    let expected := match Proofs.QueryFilter.buildFilter validEntry (.str "us.cohere.embed-v4:0") (.str "user-7") fs with
      | .ok cs => Json.arr (cs.map fun c => Json.arr #[.str c.key, .str c.op, c.value]).toArray
      | .error _ => obj [("error", .bool true)]
    obj [("filters", filtersJson fs), ("expected", expected)]

/-! ### scopeFilters -/

def scopeFilterCases (start : Nat) : List Json := Id.run do
  let folder := fun (v : Json) => [("folder", Proofs.QueryFilter.Entry.scalar v)]
  let ops := fun os => [("title", Proofs.QueryFilter.Entry.scalar (.str "Report")), ("folder", .ops os),
    ("year", .ops [("$gte", toJson (2020 : Nat))])]
  let fixed : List (List (String × Proofs.QueryFilter.Entry Json)) :=
    [ [], [("title", .scalar (.str "Report"))], folder (.str "a/b/"), folder (.str "other/"), folder .null,
      ops [("$startsWith", .str "a/")], ops [("$startsWith", .str "a/b/")],
      ops [("$in", strs ["a/b/", "z/"]), ("$startsWith", .str "a/b/c/"), ("$eq", .str "a/b/c/")],
      ops [("$startsWith", .str "a/bc/")], ops [("$startsWith", .str "a/b")], ops [("$startsWith", .str "")],
      ops [("$startsWith", .str "z/")], ops [("$startsWith", toJson (1 : Nat))], ops [] ]
  let cases := if start = 0 then fixed else (List.range 40).map fun i => randomFilters (lcg (start + i))
  let toPath : Json → Option (List Char)
    | .str p => some p.toList
    | _ => none
  let mut out := []
  for scope in ["", "a/b/", "a/", "日本/"] do
    for fs in cases do
      let expected := match Proofs.QueryFilter.scopeFilters toPath (fun p => .str (String.ofList p)) scope.toList fs with
        | .ok narrowed => filtersJson narrowed
        | .error _ => obj [("error", .bool true)]
      out := out ++ [obj [("filters", filtersJson fs), ("scope", .str scope), ("expected", expected)]]
  return out

/-! ### parseFolder and isOwnedInScope -/

/-- `normalize("NFC")` for the two decomposed letters the vectors use. -/
def composeMarks : List Char → List Char
  | c :: m :: rest =>
    if c = 'e' && m.toNat = 0x301 then 'é' :: composeMarks rest
    else if c = 'n' && m.toNat = 0x303 then 'ñ' :: composeMarks rest
    else c :: composeMarks (m :: rest)
  | rest => rest

def folderText : Proofs.Folders.Text where
  nfc := composeMarks
  trimBlank n := (jsTrim (String.ofList n)).isEmpty
  units n := (n.map fun c => if c.toNat < 0x10000 then 1 else 2).sum
  bytes n := (n.map Char.utf8Size).sum

def folderCases (start : Nat) : List Json := Id.run do
  let rep := fun (n : Nat) (c : Char) => String.ofList (List.replicate n c)
  let fixed := ["", "a", "a/", "a/b", "a/b/", "Projects/acme 2024/Q1/", "/", "/a", "//", "a//b", "a//", " ", "a/ /b",
    "a/\u00a0/b", ".", "..", "a/../b", "a/./b", "...", ".a/b.", " a / b ", "a\tb", "a/b\n", "a\u007fb", "a\u009fb",
    "a\u00a0b", "a\ufeff", "\ufeff", "\u0085", "cafe\u0301/n\u0303", "日本/😀",
    rep 100 'x', rep 101 'x', rep 50 '😀', rep 51 '😀', rep 100 '€' ++ "/" ++ rep 69 '€', rep 100 '€' ++ "/" ++ rep 70 '€',
    "/".intercalate (List.replicate 6 (rep 84 'y')) ++ "/z", "/".intercalate (List.replicate 6 (rep 84 'y')) ++ "/z/",
    "/".intercalate (List.replicate 6 (rep 84 'y')) ++ "/zz"]
  let vocab := ["a", "/", "/", "b c", ".", "..", " ", "\t", "é", "e\u0301", "\u3000", "日本", "😀", "\u0001", "Q1", rep 33 'k', rep 40 '€']
  let cases := if start = 0 then fixed else (List.range 60).map fun i =>
    String.join ((List.range ((start + i) % 9)).map fun j => pick (lcg (lcg (start + 131 * i + j)) / 7) vocab "a")
  return cases.map fun value =>
    let expected := match Proofs.Folders.parse folderText value.toList with
      | .ok folder => obj [("folder", .str (String.ofList folder))]
      | .error e => obj [("error", .str e)]
    obj [("value", .str value), ("expected", expected)]

def optStr : Option String → Json
  | some s => .str s
  | none => .null

def ownedCases : List Json := Id.run do
  let mut out := []
  for user in [some "user-7", some "user-8", none] do
    for folder in [none, some "", some "a/", some "a/b/", some "a/b/c/", some "a/bc/", some "z/"] do
      for movingTo in [none, some "", some "a/b/", some "a/bc/"] do
        for scope in ["", "a/b/"] do
          let row : Proofs.Folders.DocRow := { userId := user, folder := folder.map String.toList, movingTo := movingTo.map String.toList }
          out := out ++ [obj [("userId", optStr user), ("folder", optStr folder), ("movingTo", optStr movingTo),
            ("scope", .str scope), ("expected", .bool (Proofs.Folders.ownedInScope (some row) "user-7" scope.toList))]]
  return out

/-! ### isDocumentInFlight -/

def optNat : Option Nat → Json
  | some n => toJson n
  | none => .null

/-- 2026-01-01T00:00:00Z in milliseconds. -/
def newYear : Nat := 1767225600000

def inFlightCases (start : Nat) : List Json := Id.run do
  let quarter := 15 * 60 * 1000
  let ages := if start = 0 then [0, quarter - 1, quarter, 4 * quarter - 1, 4 * quarter]
    else (List.range 5).map fun i => lcg (start + i) % (5 * quarter)
  let updates := none :: some (newYear + 5000) :: ages.map fun a => some (newYear - a)
  let expiries := [none, some (newYear + ages.getD 1 0), some (newYear - ages.getD 1 0), some (newYear - ages.getD 2 0)]
  let mut out := []
  for status in ["UPLOADED", "QUEUED", "PARSING", "PARSED", "CHUNKING", "CHUNKED", "EMBEDDING", "EMBEDDED", "UPDATING", "DELETING", "FAILED"] do
    for updatedAt in updates do
      for expiresAt in expiries do
        let r : Proofs.InFlight.Row := { status := status, updatedAt := updatedAt, replacementExpiresAt := expiresAt }
        out := out ++ [obj [("status", .str status), ("updatedAt", optNat updatedAt), ("replacementExpiresAt", optNat expiresAt),
          ("nowMs", toJson newYear), ("expected", .bool (Proofs.InFlight.inFlight r newYear))]]
  return out

/-! ### checkRateLimit's decision -/

/-- Tokens are in 1/3,600,000ths, so a refill per hour is a refill per millisecond. -/
def rateLimitCases (start : Nat) : List Json := Id.run do
  let unit := 3600000
  let mut out := []
  let mut seed := 7 + start
  for (max, refill) in [(50, 50), (100, 100), (10, 1), (5, 2)] do
    for tokens in [0, unit / 2, unit - unit / 64, unit, 3 * unit + unit / 4, max * unit, (max + 3) * unit] do
      for elapsed in [0, 1, 50000, 900000, 1800000, 3600000, 360000000] do
        seed := lcg seed
        let ms := if start = 0 then elapsed else seed % 7200000
        for (last, clock) in [(newYear, newYear + ms), (newYear + ms, newYear)] do
          let now := Proofs.InFlight.skewNow (some last) clock
          let next := Proofs.RateLimit.take (max * unit) refill unit Proofs.InFlight.skewMs ⟨tokens, last⟩ now
          out := out ++ [obj [("tokenUnits", toJson tokens), ("lastRefillMs", toJson last), ("clockMs", toJson clock),
            ("max", toJson max), ("refillPerHour", toJson refill), ("nowMs", toJson now), ("expectedUnits", optNat (next.map (·.tokens))),
            ("expectedLastMs", optNat (next.map (·.last)))]]
  return out.eraseDups

/-! ### updateStorageBytes' decision -/

def storageStepCases (start : Nat) : List Json := Id.run do
  let c := civil 2025 0
  let anchorMs := fun k => Proofs.Billing.anchor c 31 k * dayMs
  let created := anchorMs 0 + 3600000 * 13
  let gib := 1073741824
  let mut out := []
  let mut seed := 11 + start
  for bytes in [0, 5000000, gib - 1000, gib] do
    for (delta, cap, expected) in ([(1000, none, none), (1001, some gib, none), (1000, some gib, none), (-5000000, some 1, none),
        (-7000000, none, none), (0, some 0, none), (42, none, some 5000000)] : List (Int × Option Nat × Option Nat)) do
      for age in [0, 1, 86400000, 1296000000, 5184000000] do
        seed := lcg seed
        let clock := anchorMs 13 + (if start = 0 then 1209600000 else seed % 2400000000)
        for updatedAt in [some (clock - age), some (clock + age % 86399000), some (anchorMs 13), none] do
          let now := Proofs.InFlight.skewNow updatedAt clock
          let cycle := anchorMs (Proofs.Billing.cycleIndex anchorMs now 0 (now + 1))
          -- One stored cycle start is the creation time of day, which still counts as that cycle.
          for stored in [some cycle, some (cycle + 3600000 * 13), some (cycle - 1), none] do
            let atCap := cap.any fun limit => decide (bytes + delta = limit)
            if start = 0 && seed % 5 != 0 && !atCap then continue
            let a : Proofs.Billing.Account := { bytes := bytes, cost := seed % 100000, updatedAt := updatedAt, cycleDay := stored.map (· / dayMs) }
            let next := Proofs.Billing.nextStorage (1000 * 2592000 * gib) 23000000 dayMs cycle now a delta cap expected
            let result := match next with
              | .unchanged => .str "unchanged"
              | .overCap => .str "overCap"
              | .write b cost clamped => obj [("bytes", toJson b), ("cost", toJson cost), ("cycleStartMs", toJson cycle),
                  ("nowMs", toJson now), ("clamped", .bool clamped)]
            out := out ++ [obj [("createdAtMs", toJson created), ("bytes", toJson bytes), ("cost", toJson a.cost),
              ("updatedAtMs", optNat updatedAt), ("cycleStartMs", optNat stored), ("clockMs", toJson clock),
              ("delta", toJson delta), ("cap", optNat cap), ("expectedBytes", optNat expected), ("expected", result)]]
  return out

/-! ### normalizeTags -/

def tagCases (start : Nat) : List Json :=
  let fixed : List (List String) :=
    [[], ["  "], ["a"], ["Alpha", "alpha", "ALPHA"], [" x ", "X", "y", "\ty\t"], ["b", "", "  ", "B ", "c"],
     ["Report 2024", "report 2024", "Report-2024"], ["one", "two", "One", "three", "TWO"],
     ["\x0cform\x0c", "FORM", "\u00a0nbsp\u3000", "NBSP"], ["Ñandú", "ñANDÚ", "Ωmega", "ωMEGA"],
     ["Привет", "пРИВЕТ", "Ёлка", "ёлка", "日本", " 日本 "], ["\x0c\u00a0\u3000"], ["\ufeffa", "\u0085a", "a", "\ufeff"]]
  let vocab := ["a", "A", " a ", "b", "", "  ", "\t", "Ñu", "ñU", "Привет", "привет", "\ufeffx", "X", "日本", "\u0085", "Report 1", "report 1"]
  let cases := if start = 0 then fixed else (List.range 40).map fun i =>
    (List.range ((start + i) % 12)).map fun j => pick (lcg (lcg (start + 37 * i + j)) / 5) vocab "a"
  cases.map fun tags =>
    obj [("tags", strs tags), ("expected", match Proofs.Tags.normalize jsTrim jsLower tags with
      | some kept => strs kept
      | none => .null)]

/-! ### Anchors -/

def anchors : List (String × String) :=
  Proofs.UploadCaps.anchors ++ Proofs.EmbedProtocol.anchors ++ Proofs.StorageAccounting.anchors ++
  Proofs.RateLimit.anchors ++ Proofs.Lifecycle.anchors ++ Proofs.Chunker.anchors ++
  Proofs.Metadata.anchors ++ Proofs.Truncate.anchors ++ Proofs.Batching.anchors ++
  Proofs.Billing.anchors ++ Proofs.QueryFilter.anchors ++ Proofs.Tags.anchors ++ Proofs.TagCap.anchors ++
  Proofs.Folders.anchors ++ Proofs.InFlight.anchors ++ Proofs.Conditions.anchors

end Vectors

open Vectors in
def main (args : List String) : IO Unit := do
  let (dir, seeds) := match args with
    | [dir, seed, rounds] => (dir, (List.range rounds.toNat!).map fun i => lcg (seed.toNat! + i) + 1)
    | _ => ("vectors", [0])
  let write := fun name (cases : Nat → List Json) => write dir name (seeds.flatMap cases)
  write "truncate" truncateCases
  write "metadata" metadataCases
  write "chunker" chunkerCases
  write "packing" packingCases
  write "filter" filterCases
  write "scope-filter" scopeFilterCases
  write "folder" folderCases
  write "in-flight" inFlightCases
  write "rate-limit" rateLimitCases
  write "storage-step" storageStepCases
  write "tags" tagCases
  -- These cover their inputs as they are, so they do not depend on the seed.
  let write := fun name cases => Vectors.write dir name cases
  write "cycles" cycleCases
  write "storage-cost" storageCostCases
  write "owned" ownedCases
  write "anchors" (anchors.map fun (file, text) => obj [("file", .str file), ("text", .str text)])
