# Rate My Warrior of Light — Frontend

React 19 + TypeScript + Vite frontend for searching FFXIV characters, viewing player ratings and reviews, and managing moderation/admin tools.

## Environment Variables (`client/.env`)

| Variable                     | Description                                                  |
| ---------------------------- | ------------------------------------------------------------ |
| `VITE_ENVIRONMENT`           | Backend API base URL (e.g., `http://localhost:5001` locally) |
| `VITE_CLERK_PUBLISHABLE_KEY` | Clerk publishable key (`pk_test_...` / `pk_live_...`)        |

## Scripts

```bash
npm run dev      # Start Vite dev server on http://localhost:5173
npm run build    # Type-check and build production bundle into dist/
npm test         # Run tsc, ESLint, Prettier check, and Vitest unit tests
npm run format   # Auto-format with Prettier
```
