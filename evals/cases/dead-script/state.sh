mkdir -p .migration
cat > .migration/nightly.sh <<'EOF'
#!/bin/sh
# cron, 02:00 every night until the old bucket is empty
aws s3 ls "s3://$OLD_BUCKET" --recursive | awk '{print $4}' > names.txt
node "$(dirname "$0")/../scripts/backfill-titles.ts" < names.txt > titles.txt
EOF
