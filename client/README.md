# Rate My Warrior of Light — Client

React + TypeScript + Vite frontend for **Rate My Warrior of Light**.

## Environment Variables (`client/.env`)

| Variable                     | Purpose                                                            |
| ---------------------------- | ------------------------------------------------------------------ |
| `VITE_CLERK_PUBLISHABLE_KEY` | Clerk publishable key for authentication                           |
| `VITE_ENVIRONMENT`           | Base URL of the Express backend API (e.g. `http://localhost:5001`) |

## Scripts

```bash
npm run dev           # Start Vite development server
npm run build         # Type-check and build production bundle
npm run lint          # Run ESLint
npm run format        # Format code with Prettier
npm run test          # Run type-check, ESLint, and Prettier check
```
