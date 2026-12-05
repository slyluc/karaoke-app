/** The joined app: top bar, banners, the three tabs, toasts. */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Tab } from "../app";
import { initials } from "../lib/format";
import { MAX_NAME_LENGTH, isValidName } from "../lib/join";
import { useStore } from "../lib/store";
import { effectiveMuted } from "../mic/machine";
import { micHeadline, micView } from "../mic/view";
import { accentStyle } from "./AppView";
import { useApp } from "./context";
import { CloseIcon, MicIcon, MicOffIcon, PencilIcon, RemoteIcon, ScreenIcon, SongsIcon, WifiOffIcon } from "./icons";
import { MicTab } from "./MicTab";
import { RemoteTab } from "./RemoteTab";
import { SongsTab } from "./SongsTab";

export function Shell() {
  const app = useApp();
  const me = useStore(app.session.me);
  const conn = useStore(app.session.conn);
  const room = useStore(app.session.room);
  const tab = useStore(app.tab);
  const machine = useStore(app.mic.state);
  const queueLength = useStore(app.session.queue, (items) => items.length);
  const [renaming, setRenaming] = useState(false);

  const view = micView(machine);
  const online = conn.phase === "open";
  const hostOpen = online && room?.hostConnected === true;
  const singers = room?.phones.length ?? 0;
  const showMiniMic = tab !== "mic" && machine.wanted;

  return (
    <div
      className="shell"
      data-testid="screen"
      data-screen="app"
      data-mic={view.kind}
      data-conn={conn.phase}
      data-minimic={showMiniMic || undefined}
      style={accentStyle(me?.color)}
    >
      <header className="topbar">
        <button type="button" className="me" onClick={() => setRenaming(true)} data-testid="me" aria-label={`You are ${me?.name ?? ""}. Change name`}>
          <span className="avatar" aria-hidden="true">
            {initials(me?.name ?? "")}
          </span>
          <span className="me__name" data-testid="me-name">
            {me?.name ?? "…"}
          </span>
          <PencilIcon size={14} className="me__edit" />
        </button>
        <div className="topbar__status" data-testid="conn-status" data-state={online ? (hostOpen ? "ready" : "no-host") : "offline"}>
          <span className="dot" aria-hidden="true" />
          {online ? (hostOpen ? `${singers} ${singers === 1 ? "singer" : "singers"}` : "No screen") : "Offline"}
        </div>
      </header>

      {!online && (
        <div className="banner banner--warn" role="status" data-testid="banner-reconnecting">
          <WifiOffIcon size={22} />
          <div>
            <strong>Connection lost — reconnecting…</strong>
            <span>
              {conn.struggling
                ? "Still trying. Check that this phone is on the same Wi-Fi as the karaoke computer."
                : "This usually takes a few seconds."}
            </span>
          </div>
        </div>
      )}
      {online && !hostOpen && (
        <div className="banner" role="status" data-testid="banner-no-host">
          <ScreenIcon size={22} />
          <div>
            <strong>The karaoke screen is not open yet</strong>
            <span>Open the karaoke page on the computer. This phone carries on by itself as soon as it is there.</span>
          </div>
        </div>
      )}

      <main className="panel" data-testid={`tab-${tab}`}>
        {tab === "mic" ? <MicTab /> : tab === "remote" ? <RemoteTab /> : <SongsTab />}
      </main>

      {showMiniMic && (
        <div className="minimic" data-mic={view.kind} data-testid="minimic">
          <button type="button" className="minimic__state" onClick={() => app.tab.set("mic")}>
            <span className="minimic__lamp" aria-hidden="true" />
            <span>
              Microphone <strong>{micHeadline(view.kind, machine.holdToTalk)}</strong>
            </span>
          </button>
          {!machine.holdToTalk && (
            <button
              type="button"
              className="minimic__mute"
              aria-pressed={effectiveMuted(machine)}
              onClick={() => app.mic.setMuted(!machine.userMuted)}
              data-testid="minimic-mute"
            >
              {effectiveMuted(machine) ? <MicOffIcon size={20} /> : <MicIcon size={20} />}
              {effectiveMuted(machine) ? "Unmute" : "Mute"}
            </button>
          )}
        </div>
      )}

      <nav className="tabbar" aria-label="Sections">
        <TabButton tab="mic" current={tab} label="Mic" icon={<MicIcon size={24} />} />
        <TabButton tab="remote" current={tab} label="Remote" icon={<RemoteIcon size={24} />} />
        <TabButton tab="songs" current={tab} label="Songs" icon={<SongsIcon size={24} />} badge={queueLength > 0 ? queueLength : null} />
      </nav>

      <Toasts />
      {renaming && <RenameSheet onClose={() => setRenaming(false)} />}
    </div>
  );
}

function TabButton(props: { tab: Tab; current: Tab; label: string; icon: ReactNode; badge?: number | null }) {
  const app = useApp();
  const active = props.tab === props.current;
  return (
    <button
      type="button"
      className="tabbar__item"
      aria-current={active ? "page" : undefined}
      data-testid={`nav-${props.tab}`}
      onClick={() => app.tab.set(props.tab)}
    >
      <span className="tabbar__icon">
        {props.icon}
        {props.badge ? <span className="tabbar__badge">{props.badge}</span> : null}
      </span>
      <span className="tabbar__label">{props.label}</span>
    </button>
  );
}

function Toasts() {
  const app = useApp();
  const toasts = useStore(app.session.toasts);
  useEffect(() => {
    if (toasts.length === 0) return;
    const oldest = toasts[0];
    const timer = setTimeout(() => app.session.dismissToast(oldest.id), 3500);
    return () => clearTimeout(timer);
  }, [app, toasts]);
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast--${toast.tone}`} data-testid="toast">
          {toast.text}
        </div>
      ))}
    </div>
  );
}

function RenameSheet({ onClose }: { onClose(): void }) {
  const app = useApp();
  const current = app.session.me.get()?.name ?? "";
  const [name, setName] = useState(current);
  const input = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isValidName(name)) return;
    app.rename(name);
    onClose();
  };

  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label="Change your name" data-testid="rename-sheet">
      <button type="button" className="sheet__scrim" aria-label="Close" onClick={onClose} />
      <form className="sheet__body" onSubmit={submit}>
        <div className="sheet__head">
          <h2>Change your name</h2>
          <button type="button" className="iconbtn" aria-label="Close" onClick={onClose}>
            <CloseIcon size={20} />
          </button>
        </div>
        <input
          ref={input}
          className="field"
          data-testid="rename-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={MAX_NAME_LENGTH * 2}
          autoComplete="given-name"
          autoCapitalize="words"
          enterKeyHint="done"
          aria-label="Your name"
        />
        <button type="submit" className="btn btn--primary" disabled={!isValidName(name)} data-testid="rename-save">
          Save
        </button>
      </form>
    </div>
  );
}
