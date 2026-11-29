# Sonar compatibility notes

This bundle keeps the original MC Addon Bot application and adds a small static
Sonar diagnostics page at `public/sonar-status.html`. The existing Express static
file serving exposes it at `/sonar-status.html` without changing the dashboard.

The separate Sonar ZIP contains protocol-level verification-bypass clients.
Those executable bypass components have intentionally not been copied or wired
into this application. This package therefore does **not** claim to bypass or
complete Sonar verification. It supports normal Mineflayer connection handling,
logging, and troubleshooting on servers you administer.

## Deploy

- Build command: `npm install`
- Start command: `npm start`
- Node: 20 or newer
- Add secrets as Render Environment Variables; never commit a real `.env`.
- After deploy, visit `/sonar-status.html` for the diagnostics page.
