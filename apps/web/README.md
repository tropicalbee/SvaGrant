# Web page

The SvaGrant landing page, app, wallet, hospital desk and developer screens, built with React and Vite. It has its own `package.json` and lockfile.

`npm.cmd ci --ignore-scripts`, then `npm.cmd run dev`. The app and desk screens show only their loading state for now.

Colours and font sizes are the tokens in `src/index.css`, following `docs/DESIGN.md`. `node apps/web/scripts/check-design.mjs`, run from the repo root, fails on any other.
