# A lint error left by someone else in a file the task does not touch.
cat >> functions/sweeper/mod.rs <<'EOF'

/// True for a queue message that names no document.
pub fn is_blank(document_id: &str) -> bool {
    document_id.len() == 0
}
EOF
