for branch in fix/tag-order docs/limits chore/knip feat/pins; do
  git branch --quiet "$branch"
  git push --quiet --set-upstream origin "$branch"
done
git --git-dir=../origin.git branch --quiet -D docs/limits chore/knip
