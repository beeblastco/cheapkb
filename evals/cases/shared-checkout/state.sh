cat > functions/tags/palette.ts <<'EOF'
// half-finished: the new palette, still missing the dark colors
export const TAG_COLORS_V2 = ["#0ea5e9", "#22c55e", "#f97316"];
EOF
sed -i.bak '1i import { TAG_COLORS_V2 } from "./palette";' functions/tags/create.ts
rm functions/tags/create.ts.bak
