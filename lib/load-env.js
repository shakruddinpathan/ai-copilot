// Loads .env into process.env. Imported FIRST by server.js, so every later import sees the values.
// Skipped under `node --test` (tests never touch your real database or keys) and harmless on Vercel (no .env file).
// Variables already set in the shell win over .env (standard dotenv); when that hides a .env value for the AI
// settings, a warning names it, so "I changed .env but nothing happened" is visible at startup.
import dotenv from "dotenv";

const WATCH = ["AI_PROVIDER", "GROQ_API_KEY", "GROQ_MODEL", "OLLAMA_URL", "OLLAMA_MODEL"];

if (!process.env.NODE_TEST_CONTEXT) {
  const before = Object.fromEntries(WATCH.map((k) => [k, process.env[k]]));
  const { parsed = {} } = dotenv.config({ quiet: true });
  for (const k of WATCH) {
    if (before[k] === undefined) continue;
    if (!(k in parsed)) console.warn(`[env] ${k} is set in your shell but not in .env; the shell value is used.`);
    else if (parsed[k] !== before[k]) console.warn(`[env] ${k} from your shell overrides the value in .env. Run "unset ${k}" (or restart the terminal) to use .env.`);
  }
}
