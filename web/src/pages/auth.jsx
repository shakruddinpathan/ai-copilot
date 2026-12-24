// Signed-out pages: log in, sign up, forgot password, and choosing a new password from the emailed link.
import { useRef, useState } from "react";
import { Logo } from "@/components/logo";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";

const isEmail = (v) => /^\S+@\S+\.\S+$/.test(v);
const SHORT_PASSWORD = "Password must be at least 8 characters.";
const GOOGLE_ERRORS = {
  cancelled: "Google sign-in was cancelled. You can try again or use your email and password.",
  state: "Your Google sign-in session expired. Please try again.",
  not_configured: "Google sign-in is not available right now. Please use your email and password.",
  account_mismatch: "This email is linked to a different Google account. Please sign in with your password.",
  google_failed: "We couldn't sign you in with Google. Please try again.",
};
export const googleErrorText = (code) => (code ? (Object.hasOwn(GOOGLE_ERRORS, code) ? GOOGLE_ERRORS[code] : GOOGLE_ERRORS.google_failed) : "");

const Field = ({ id, label, error, ...props }) => (
  <div className="grid gap-2">
    <Label htmlFor={id}>{label}</Label>
    <Input id={id} name={id} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-err` : undefined} {...props} />
    {error && <p id={`${id}-err`} className="text-[13px] text-danger">{error}</p>}
  </div>
);
const Heading = ({ title, sub }) => <div className="grid gap-1.5"><h1 className="text-xl font-semibold">{title}</h1><p className="text-muted-foreground">{sub}</p></div>;
const TextButton = (props) => <Button variant="link" size="inline" {...props} />;
const GoogleMark = () => <svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" /><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" /><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" /><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" /></svg>;

// Runs a form: checks the values, shows field errors (focus on the first), calls run(), shows its error
function useForm(check, run) {
  const [state, set] = useState({ errors: {}, error: "", ok: "", busy: false });
  const form = useRef(null);
  const onSubmit = async (e) => {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(form.current));
    const errors = Object.fromEntries(Object.entries(check(values)).filter(([, m]) => m));
    set({ errors, error: "", ok: "", busy: !Object.keys(errors).length });
    if (Object.keys(errors).length) return form.current.elements[Object.keys(errors)[0]].focus();
    try { const ok = await run(values); set({ errors: {}, error: "", ok: ok || "", busy: false }); }
    catch (err) { set({ errors: {}, error: err.message, ok: "", busy: false }); }
  };
  return { ...state, props: { ref: form, onSubmit, noValidate: true, className: "grid gap-5 px-7" } };
}

function SignIn({ mode, setMode, email, setEmail, notice, googleError, onSignedIn, onForgot }) {
  const signup = mode === "signup";
  const f = useForm(
    (v) => ({ email: !isEmail(v.email) && "Enter a valid email address.", password: v.password.length < 8 && SHORT_PASSWORD }),
    async (v) => onSignedIn(await api("POST", signup ? "/signup" : "/login", signup ? v : { email: v.email, password: v.password })),
  );
  const error = f.error || (!f.busy && googleError);
  return (
    <form {...f.props}>
      <Heading title={signup ? "Create your account" : "Log in"} sub={signup ? "Set up an AI copilot for your company." : "Sign in to your company's copilot admin."} />
      <Button asChild variant="outline"><a href="/auth/google"><GoogleMark />Continue with Google</a></Button>
      <div className="flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">or</div>
      {signup && <><Field id="company" label="Company name" autoComplete="organization" placeholder="Acme Inc." /><Field id="name" label="Your name" autoComplete="name" placeholder="Jane Doe" /></>}
      <Field id="email" label="Work email" type="email" autoComplete="email" placeholder="you@company.com" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} error={f.errors.email} />
      <div className="grid gap-2">
        <Field id="password" label="Password" type="password" autoComplete={signup ? "new-password" : "current-password"} placeholder="At least 8 characters" error={f.errors.password} />
        {!signup && <TextButton className="justify-self-end text-[13px]" onClick={onForgot}>Forgot password?</TextButton>}
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {notice && !error && <Alert tone="success">{notice}</Alert>}
      <Button type="submit" disabled={f.busy}>{f.busy ? (signup ? "Creating account…" : "Signing in…") : signup ? "Create account" : "Log in"}</Button>
      <p className="text-center text-[13px] text-muted-foreground">{signup ? "Already have an account?" : "New here?"} <TextButton className="text-[13px]" onClick={() => setMode(signup ? "login" : "signup")}>{signup ? "Log in" : "Create an account"}</TextButton></p>
    </form>
  );
}

function Forgot({ email, invalidLink, onBack }) {
  const f = useForm((v) => ({ email: !isEmail(v.email.trim()) && "Enter a valid email address." }), async (v) => (await api("POST", "/password/forgot", { email: v.email.trim() })).message);
  const error = f.error || (invalidLink && !f.ok && !f.busy && "This reset link is invalid or has expired. Please request a new one.");
  return (
    <form {...f.props}>
      <Heading title="Reset your password" sub="Enter your account email and we'll send you a link to choose a new password." />
      <Field id="email" label="Work email" type="email" autoComplete="email" maxLength={254} placeholder="you@company.com" autoFocus defaultValue={email} error={f.errors.email} />
      {error && <Alert tone="danger">{error}</Alert>}
      {f.ok && <Alert tone="success">{f.ok}</Alert>}
      <Button type="submit" disabled={f.busy}>Send reset link</Button>
      <TextButton className="text-[13px]" onClick={onBack}>Back to log in</TextButton>
    </form>
  );
}

function Reset({ token, onDone, onBack }) {
  const f = useForm(
    (v) => ({ password: v.password.length < 8 && SHORT_PASSWORD, password2: v.password !== v.password2 && "The passwords don't match." }),
    async (v) => { await api("POST", "/password/reset", { token, password: v.password }); onDone(); },
  );
  return (
    <form {...f.props}>
      <Heading title="Choose a new password" sub="This signs you out on all other devices." />
      <Field id="password" label="New password" type="password" autoComplete="new-password" maxLength={200} placeholder="At least 8 characters" autoFocus error={f.errors.password} />
      <Field id="password2" label="Confirm new password" type="password" autoComplete="new-password" maxLength={200} error={f.errors.password2} />
      {f.error && <Alert tone="danger">{f.error}</Alert>}
      <Button type="submit" disabled={f.busy}>Set new password</Button>
      <TextButton className="text-[13px]" onClick={onBack}>Back to log in</TextButton>
    </form>
  );
}

// start: { view: login | signup | forgot | reset, googleError, resetToken, invalidLink } (read from the URL in app.jsx)
export function AuthPage({ start = {}, onSignedIn }) {
  const [view, setView] = useState(start.view || "login");
  const [email, setEmail] = useState("");
  const [notice, setNotice] = useState("");
  const [googleError, setGoogleError] = useState(googleErrorText(start.googleError));
  const go = (v, text = "") => { setNotice(text); setGoogleError(""); setView(v); };
  return (
    <div className="grid min-h-svh place-items-center bg-sidebar bg-[radial-gradient(circle_at_1px_1px,color-mix(in_srgb,var(--ring)_32%,transparent)_1px,transparent_0)] bg-size-[22px_22px] px-4 py-8">
      <div className="w-full max-w-[24.5rem]">
        <div className="mb-8 grid justify-items-center gap-3 text-center"><Logo className="size-11 rounded-xl" /><p className="max-w-72 text-muted-foreground">The AI copilot that answers questions and takes real actions in your product.</p></div>
        <Card className="py-7 shadow-lg shadow-black/5">
          {view === "forgot" ? <Forgot email={email} invalidLink={start.invalidLink} onBack={() => go("login")} />
            : view === "reset" ? <Reset token={start.resetToken} onBack={() => go("login")} onDone={() => go("login", "Your password was changed. Log in with your new password.")} />
              : <SignIn key={view} mode={view} setMode={go} email={email} setEmail={setEmail} notice={notice} googleError={googleError} onSignedIn={onSignedIn} onForgot={() => go("forgot")} />}
        </Card>
        <p className="mt-6 text-center text-[13px]"><a className="text-muted-foreground underline decoration-border underline-offset-4 hover:decoration-current" href="/">Back to home</a></p>
      </div>
    </div>
  );
}
