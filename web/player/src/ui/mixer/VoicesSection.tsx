import type { ReactNode } from "react";
import type { PhoneInfo } from "@contracts";
import { micPath } from "../../audio/mixerState";
import { micStatusLabel } from "../../lib/messages";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";
import { Fader } from "./Fader";
import { MicMeter } from "./MicMeter";

/** The microphones in the mixer sheet: the monitor switch, the overall voice level and one strip per phone. */
export function VoicesSection({ guard }: { guard?: ReactNode }) {
  const controller = useController();
  const mixer = useApp((s) => s.mixer);
  const phones = useApp((s) => s.room?.phones ?? NO_PHONES);
  const micIds = Object.keys(mixer.mics);

  return (
    <section className="sheet__section" aria-labelledby="mixer-voices" data-testid="voices-section">
      <h3 id="mixer-voices">The singers</h3>

      <label className="switch">
        <input
          type="checkbox"
          checked={mixer.micMonitor}
          onChange={(event) => controller.mixer.set("micMonitor", event.currentTarget.checked)}
          data-testid="mic-monitor"
        />
        <span className="switch__track" aria-hidden="true" />
        <span className="switch__text">
          <span className="switch__title">Voices through the speakers</span>
          <span className="field__hint">
            {mixer.micMonitor
              ? "Everyone hears the singers on top of the music."
              : "Off: the singers are not played back. The level meters keep working."}
          </span>
        </span>
      </label>

      <Fader path="micMaster" label="Voice volume" value={mixer.micMaster} color="var(--rose)" disabled={!mixer.micMonitor} />

      {guard}

      {micIds.length === 0 ? (
        <p className="panel__empty" data-testid="no-mics">
          No microphones yet. A phone that joins and switches its microphone on shows up here.
        </p>
      ) : (
        <ul className="mic-list">
          {micIds.map((id) => (
            <MicStrip key={id} clientId={id} phone={phones.find((p) => p.clientId === id)} />
          ))}
        </ul>
      )}
    </section>
  );
}

const NO_PHONES: PhoneInfo[] = [];

function MicStrip({ clientId, phone }: { clientId: string; phone: PhoneInfo | undefined }) {
  const controller = useController();
  const channel = useApp((s) => s.mixer.mics[clientId]);
  const view = useApp((s) => s.mics[clientId]);
  if (!channel) return null;

  const color = phone?.color ?? "var(--marigold)";
  const connected = view?.connection === "connected";
  let status: string;
  if (!view) status = phone ? micStatusLabel(phone.mic, phone.muted) : "Gone";
  else if (connected) status = phone?.muted ? "Muted on the phone" : "Connected";
  else if (view.connection === "failed" || view.connection === "disconnected") status = "Lost the connection, trying again";
  else status = "Connecting";

  return (
    <li className={`mic${channel.muted ? " mic--muted" : ""}`} data-testid="mic-strip" data-client-id={clientId} data-connection={view?.connection ?? "none"}>
      <div className="mic__head">
        <span className="mic__dot" style={{ background: color }} aria-hidden="true" />
        <span className="mic__name">{phone?.name ?? "Phone"}</span>
        <span className="mic__status" data-testid="mic-status">
          {status}
          {connected && view?.latencyMs !== null && view?.latencyMs !== undefined ? (
            <span className="tabular" data-testid="mic-latency" title="Delay added on the receiving side (network buffering)">
              {" "}
              · {view.latencyMs} ms
            </span>
          ) : null}
        </span>
        <button
          type="button"
          className={`icon-btn${channel.muted ? " icon-btn--active" : ""}`}
          onClick={() => controller.mixer.set(micPath(clientId, "muted"), !channel.muted)}
          aria-pressed={channel.muted}
          aria-label={channel.muted ? `Unmute ${phone?.name ?? "this microphone"}` : `Mute ${phone?.name ?? "this microphone"}`}
          title={channel.muted ? "Unmute" : "Mute"}
          data-testid="mic-mute"
        >
          <Icon name={channel.muted ? "micOff" : "mic"} />
        </button>
      </div>
      <MicMeter clientId={clientId} color={color} />
      <Fader path={micPath(clientId, "gain")} label="Level" value={channel.gain} max={2} color={color} />
      <Fader path={micPath(clientId, "reverb")} label="Echo" value={channel.reverb} color={color} />
    </li>
  );
}
