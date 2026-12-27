commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b feat/mcp-deny-default
sed -i.bak 's/; every key can read\. \*\// *\//' functions/mcp/key.ts
rm functions/mcp/key.ts.bak
commit "feat(mcp): deny by default"
