// Step 1: talk to the configured AI (Ollama locally, or Groq with AI_PROVIDER=groq) from Node
// Run: node step1-chat.mjs
import { chat, aiConfig } from "./lib/ai/provider.js";

try {
  const msg = await chat([
    // system = the AI's role
    { role: "system", content: "You are a helpful assistant for an ad-tech SaaS panel." },
    // user = the user's question
    { role: "user", content: "Explain in 2 lines what an advertiser and a publisher are." },
  ]);
  console.log(`\nAI response (${aiConfig().provider}):\n`);
  console.log(msg.content);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
