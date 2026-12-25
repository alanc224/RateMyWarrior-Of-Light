// Dev-only console logging so production builds don't leak internals to the console
export const logger = {
  error(...args: unknown[]): void {
    if (import.meta.env.DEV) console.error(...args);
  },
  warn(...args: unknown[]): void {
    if (import.meta.env.DEV) console.warn(...args);
  },
};
