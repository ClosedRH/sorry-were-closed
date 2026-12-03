Login bundle for the site (Privy: email or external wallet; embedded wallets for users without one).
Build: `npm install && npx vite build`, then copy `dist/privy-bridge.js` next to `site/index.html`.
The Privy App ID is public by design; no secret is used.
