import { Icon } from "../Icon";
import { useApp, useController } from "../context";
import { MicMeter } from "../mixer/MicMeter";

/** Who is singing: one small chip per connected microphone in the corner of the stage, with a live meter. */
export function MicChips() {
  const controller = useController();
  const micIds = useApp((s) => Object.keys(s.mixer.mics));
  const mics = useApp((s) => s.mixer.mics);
  const phones = useApp((s) => s.room?.phones);
  const monitor = useApp((s) => s.mixer.micMonitor);
  if (micIds.length === 0) return null;
  return (
    <div className="chips" data-testid="mic-chips">
      {!monitor ? <span className="badge">Voices off</span> : null}
      <button
        type="button"
        className="chip chip--panic"
        onClick={() => controller.panic("screen")}
        title="Mutes every microphone at once"
        data-testid="stage-panic"
      >
        <Icon name="micOff" /> Mute all
      </button>
      {micIds.map((id) => {
        const phone = phones?.find((p) => p.clientId === id);
        const muted = mics[id]?.muted || phone?.muted;
        return (
          <span key={id} className={`chip${muted ? " chip--muted" : ""}`} data-testid="mic-chip" data-client-id={id}>
            <span className="mic__dot" style={{ background: phone?.color ?? "var(--marigold)" }} aria-hidden="true" />
            <span className="chip__name">{phone?.name ?? "Phone"}</span>
            {muted ? <Icon name="micOff" /> : <MicMeter clientId={id} color={phone?.color} compact />}
          </span>
        );
      })}
    </div>
  );
}
