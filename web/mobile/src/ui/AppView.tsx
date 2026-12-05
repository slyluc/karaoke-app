/** Top level: which whole-screen state are we in? */
import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { MAX_NAME_LENGTH, cleanName, isValidName } from "../lib/join";
import { useStore } from "../lib/store";
import { useApp } from "./context";
import { MicIcon, ScreenIcon, WarningIcon, WifiOffIcon } from "./icons";
import { Shell } from "./Shell";

export function accentStyle(color: string | null | undefined): CSSProperties {
  const hex = /^#[0-9a-f]{6}$/i.test(color ?? "") ? (color as string) : "#ff5c8a";
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return { "--accent": hex, "--accent-rgb": `${r}, ${g}, ${b}` } as CSSProperties;
}

export function AppView() {
  const app = useApp();
  const conn = useStore(app.session.conn);
  const me = useStore(app.session.me);

  if (!app.token) {
    return (
      <Notice
        state="no-token"
        icon={<ScreenIcon size={44} />}
        title="Scan the code on the karaoke screen"
        body="This page was opened without its invitation. Point your phone’s camera at the QR code on the karaoke screen and open the link it shows."
      />
    );
  }

  switch (conn.phase) {
    case "idle":
      return <JoinScreen />;
    case "expired":
      return (
        <Notice
          state="expired"
          icon={<WarningIcon size={44} />}
          title="This invitation no longer works"
          body="The karaoke was restarted after you scanned the code. Scan the QR code on the karaoke screen again to get back in."
        />
      );
    case "replaced":
      return (
        <Notice
          state="replaced"
          icon={<MicIcon size={44} />}
          title="You are singing from another tab"
          body="This singer was opened in another tab or window, so this one stepped aside. Only one can be active at a time."
        >
          <button type="button" className="btn btn--primary btn--xl" data-testid="take-over" onClick={() => app.session.takeOver()}>
            Use this one instead
          </button>
        </Notice>
      );
    case "connecting":
      return (
        <Notice
          state={conn.struggling ? "unreachable" : "connecting"}
          accent={me?.color}
          icon={conn.struggling ? <WifiOffIcon size={44} /> : <span className="spinner" aria-hidden="true" />}
          title={conn.struggling ? "Cannot reach the karaoke computer" : "Connecting to the karaoke…"}
          body={
            !conn.struggling
              ? "One moment."
              : conn.probe === "ok"
                ? "The computer answers, but the live connection will not open. This phone may not fully trust the computer yet: open the setup page and follow the steps once."
                : "Check that Wi-Fi is on and that this phone is on the same network as the karaoke computer. This page keeps trying by itself."
          }
        >
          {conn.struggling && (
            <a className="btn btn--ghost" href={app.setupUrl} data-testid="setup-link">
              Open the setup page
            </a>
          )}
        </Notice>
      );
    default:
      return <Shell />;
  }
}

function Notice(props: { state: string; icon: ReactNode; title: string; body: string; accent?: string | null; children?: ReactNode }) {
  return (
    <main className="notice" data-testid="screen" data-screen={props.state} style={accentStyle(props.accent)}>
      <div className="notice__icon">{props.icon}</div>
      <h1 className="notice__title">{props.title}</h1>
      <p className="notice__body">{props.body}</p>
      {props.children && <div className="notice__actions">{props.children}</div>}
    </main>
  );
}

function JoinScreen() {
  const app = useApp();
  const [name, setName] = useState(app.rememberedName ?? "");
  const [touched, setTouched] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const valid = isValidName(name);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!valid) {
      input.current?.focus();
      return;
    }
    app.join(name);
  };

  return (
    <main className="notice notice--join" data-testid="screen" data-screen="join" style={accentStyle(null)}>
      <div className="join__badge">
        <MicIcon size={34} />
      </div>
      <h1 className="notice__title">What should we call you?</h1>
      <p className="notice__body">Your name shows up on the karaoke screen next to your microphone.</p>
      <form className="join__form" onSubmit={submit} noValidate>
        <label className="sr-only" htmlFor="singer-name">
          Your name
        </label>
        <input
          id="singer-name"
          ref={input}
          className="field"
          data-testid="name-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Your name"
          maxLength={MAX_NAME_LENGTH * 2}
          autoComplete="given-name"
          autoCapitalize="words"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          aria-invalid={touched && !valid}
          aria-describedby="singer-name-hint"
        />
        <p id="singer-name-hint" className={touched && !valid ? "hint hint--warn" : "hint"} data-testid="name-hint">
          {touched && !valid
            ? "Type a name first — anything you like."
            : cleanName(name).length >= MAX_NAME_LENGTH
              ? `Names are cut at ${MAX_NAME_LENGTH} letters.`
              : "You can change it later."}
        </p>
        <button type="submit" className="btn btn--primary btn--xl" data-testid="join-button">
          Join the karaoke
        </button>
      </form>
    </main>
  );
}
