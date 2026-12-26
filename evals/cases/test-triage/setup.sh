sed -i.bak 's/a.name.localeCompare(b.name/b.name.localeCompare(a.name/' functions/tags/list.ts
sed -i.bak 's/expiresAt ?? 0) > Date.now()/expiresAt ?? 0) < Date.now()/' functions/authorizer/index.ts
sed -i.bak 's/const targetStep = rechunk ? "CHUNKING" : "PARSING"/const targetStep = rechunk ? "PARSING" : "CHUNKING"/' functions/admin/reindex.ts
rm functions/tags/list.ts.bak functions/authorizer/index.ts.bak functions/admin/reindex.ts.bak
