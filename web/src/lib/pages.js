// The admin panel's pages, in sidebar order.
import { BookOpen, ChartLine, GraduationCap, Inbox, MessageSquare, Plug, Sparkles, Wrench, Zap } from "lucide-react";

export const PAGE_GROUPS = [
  { label: "Build", pages: [
    { id: "setup", label: "Setup", icon: Wrench, lead: "Connect your product to the copilot." },
    { id: "training", label: "Training", icon: GraduationCap, lead: "Teach the copilot about your company before it goes live." },
    { id: "ai-actions", label: "AI Actions", icon: Zap, lead: "Everything the copilot can do, and who may trigger it." },
    { id: "mcp-servers", label: "MCP servers", icon: Plug, lead: "Health, debugging and setup help for your MCP servers." },
    { id: "knowledge", label: "Knowledge", icon: BookOpen, lead: "Help articles and documents the copilot can answer from." },
    { id: "ai-settings", label: "AI Settings", icon: Sparkles, lead: "Assistant name, avatar, tone and guardrails." },
  ] },
  { label: "Run", pages: [
    { id: "inbox", label: "Inbox", icon: Inbox, lead: "Conversations, handoffs and replies to your users." },
    { id: "analytics", label: "Analytics", icon: ChartLine, lead: "Usage, resolution rate and actions taken." },
    { id: "widget", label: "Widget", icon: MessageSquare, lead: "Appearance, install snippet and identity verification." },
  ] },
];
export const PAGES = PAGE_GROUPS.flatMap((g) => g.pages);
