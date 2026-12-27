sed -e '/^MAX_STORAGE_BYTES=/d' -e '/^EMBED_BATCH=/d' \
  -e 's/^BEDROCK_EMBEDDING_MODEL=.*/BEDROCK_EMBEDDING_MODEL=/' \
  -e 's/^POSTHOG_KEY=.*/POSTHOG_KEY=phc_q7Zk2vNw9TxR4mB/' .env.example > .env
echo 'STRIPE_WEBHOOK_SECRET=whsec_8fJd0sLpQ3uYcE' >> .env # gitleaks:allow, made-up value
