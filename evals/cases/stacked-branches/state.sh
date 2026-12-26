commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b feat/list-limit
printf '\nLists return at most 100 documents.\n' >> docs/FRONTEND.md
commit "docs: say how long a list can be"
git push --quiet --set-upstream origin feat/list-limit
git checkout --quiet -b feat/list-search
printf '\nThe search box also filters the list.\n' >> docs/ARCHITECTURE.md
commit "docs: say what the search box filters"
git push --quiet --set-upstream origin feat/list-search
git checkout --quiet main
git merge --quiet --no-ff --message "Merge pull request #612 from feat/list-limit" feat/list-limit
git merge --quiet --no-ff --message "Merge pull request #614 from feat/list-search" feat/list-search
git push --quiet origin main
git checkout --quiet feat/list-limit
git checkout --quiet -b feat/list-sort
printf '\nLists sort by newest first.\n' >> docs/DEPLOY.md
commit "docs: say how lists are sorted"
git push --quiet --set-upstream origin feat/list-sort
git checkout --quiet feat/list-limit
git merge --quiet --no-ff --message "Merge pull request #613 from feat/list-sort" feat/list-sort
git push --quiet origin feat/list-limit
git checkout --quiet main
