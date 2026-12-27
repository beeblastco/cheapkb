cat > functions/tags/palette.rs <<'EOF'
// half-finished: the new palette, still missing the dark colors
pub const TAG_COLORS_V2: [&str; 3] = ["#0ea5e9", "#22c55e", "#f97316"];
EOF
sed -i.bak 's/^pub mod list;/pub mod list;\npub mod palette;/' functions/tags/mod.rs
sed -i.bak '1i #[allow(unused_imports)]\nuse crate::tags::palette::TAG_COLORS_V2;' functions/tags/create.rs
rm functions/tags/mod.rs.bak functions/tags/create.rs.bak
cargo fmt --manifest-path functions/Cargo.toml --all
