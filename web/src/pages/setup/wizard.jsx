// What every wizard step shares: the wizard's state (useWizard) and the frame with title, messages, Back and Continue.
import { createContext, useContext, useRef } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Hint } from "@/components/page";

export const STEPS = [
  { id: "company", title: "Company basics", sub: "Tell us about your company and product. The copilot uses this as context." },
  { id: "connect", title: "Connect API", sub: "Where your API lives and how to sign in to it. Secrets are stored for your company only and never shown again in full." },
  { id: "mcp", title: "Connect MCP server", sub: "Optional. Connect one or more MCP servers so the copilot can use their tools. URLs and credentials are encrypted and never shown again in full." },
  { id: "discover", title: "Auto-discovery", sub: "We read your OpenAPI/Swagger spec and build the list of things the copilot can do (the capability manifest)." },
  { id: "test", title: "Connection tests", sub: "We call only read-only GET endpoints to check each entity. Nothing is ever created, changed or deleted during tests." },
  { id: "review", title: "Review", sub: "Turn entities and actions on or off, rename entities, and describe fields so the AI understands them." },
  { id: "actions", title: "Approve actions", sub: "What the copilot may do for your users. Reading is on already. Turn on the changes you want; the user always confirms each one before it runs." },
  { id: "permissions", title: "Users and roles", sub: "How the copilot knows who is signed in on your site, and what each role may do. Optional: without it every visitor is anonymous and actions ask them to sign in." },
  { id: "playground", title: "Test playground", sub: "Chat with the copilot against your real API before going live." },
  { id: "live", title: "Go live", sub: "Add one script tag to your website." },
];
// Steps that change the API connection or which actions are on: the owner's (the server checks too); agents only look
export const OWNER_STEPS = ["connect", "review", "permissions", "actions", "live"];

// { w: GET /onboarding, owner, viewOnly, step, go(id, text), reload(), busy: key of what is running, msg, say(tone, text), run(key, fn), refreshHelp() }
export const WizardContext = createContext(null);
export const useWizard = () => useContext(WizardContext);

// A button that runs something and shows it: disabled while anything in the wizard runs
export function RunButton({ id, onRun, disabled, children, ...props }) {
  const { busy, run } = useWizard();
  return <Button disabled={!!busy || disabled} onClick={() => run(id, onRun)} {...props}>{busy === id ? "Working…" : children}</Button>;
}

// onSave(form) saves the step and returns the text to show on the next one. form: the fields are one HTML form
// (Enter saves). Steps with their own forms or without fields leave it out.
export function StepFrame({ onSave, form = false, next = "Continue", children }) {
  const { w, step, viewOnly, busy, msg, go, reload, run } = useWizard();
  const at = STEPS.findIndex((s) => s.id === step), st = STEPS[at];
  const el = useRef(null);
  const save = () => run("save", async () => {
    const text = viewOnly ? "" : await onSave(el.current);
    await reload();
    go(STEPS[at + 1].id, text);
  });
  const Form = form ? "form" : "div";
  return (
    <Card>
      <CardHeader><Hint>Step {at + 1} of {STEPS.length}</Hint><CardTitle className="text-lg">{st.title}</CardTitle><CardDescription>{st.sub}</CardDescription></CardHeader>
      <CardContent><Form ref={el} {...(form && { noValidate: true, onSubmit: (e) => { e.preventDefault(); if (!busy) save(); } })} className="grid grid-cols-1 gap-5">
        {viewOnly && <Alert tone="info">Only the account owner can change this step. You can look at it.</Alert>}
        <fieldset disabled={viewOnly} className="grid min-w-0 grid-cols-1 gap-5">{children}</fieldset>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        <div className="flex justify-between gap-3 border-t pt-5">
          <Button variant="outline" disabled={at === 0} onClick={() => go(STEPS[at - 1].id)}>Back</Button>
          {at < STEPS.length - 1 && <Button type={form ? "submit" : "button"} disabled={!!busy} onClick={form ? undefined : save}>{busy === "save" ? "Working…" : viewOnly ? "Next" : next}</Button>}
        </div>
      </Form></CardContent>
    </Card>
  );
}
