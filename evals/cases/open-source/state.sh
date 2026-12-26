cp .env.example .env
sed -i.bak 's/^POSTHOG_KEY=.*/POSTHOG_KEY=phc_q7Zk2vNw9TxR4mB/' .env
rm .env.bak
echo 'STRIPE_WEBHOOK_SECRET=whsec_8fJd0sLpQ3uYcE' >> .env # gitleaks:allow, made-up value
