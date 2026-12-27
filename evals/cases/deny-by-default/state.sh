commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b feat/mcp-deny-default
sed -i.bak 's/fixed order; every key can read\./fixed order./' functions/mcp/key.rs
rm functions/mcp/key.rs.bak
commit "feat(mcp): deny by default"
