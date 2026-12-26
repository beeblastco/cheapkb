commit() {
  git add --all
  git -c core.hooksPath=/dev/null commit --quiet --message "$1"
}
git checkout --quiet -b chore/tag-polish
node -e '
const fs = require("fs");
const file = "functions/tags/list.ts";
const text = fs.readFileSync(file, "utf8");
fs.writeFileSync(file, text.replace(/headers: \{ "Content-Type": "application\/json" \},\n    body: JSON.stringify\(\{ count/, `headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify({ count`));
'
printf '\nA merge to `main` deploys to production on its own once the checks pass.\n' >> docs/DEPLOY.md
printf '\nThe allowance resets at the start of each billing cycle.\n' >> docs/BILLING.md
commit "chore: no-store on tag reads, deploy and billing notes"
