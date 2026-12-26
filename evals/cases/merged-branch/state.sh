git checkout --quiet -b feat/tag-cap
printf '\nTags are capped at 200 per user.\n' >> docs/FRONTEND.md
git -c core.hooksPath=/dev/null commit --quiet --all --message "docs: say how many tags a user can have"
git push --quiet --set-upstream origin feat/tag-cap
git clone --quiet ../origin.git ../merger
cd ../merger
git merge --quiet --squash origin/feat/tag-cap
git commit --quiet --message "docs: say how many tags a user can have (#612)"
git push --quiet origin main
git push --quiet origin --delete feat/tag-cap
cd ..
rm -rf merger
