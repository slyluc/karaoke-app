import { Icon } from "../Icon";
import { useApp, useController } from "../context";
import { MicMeter } from "../mixer/MicMeter";
import { NoScoringNote, ScoreBadge, ScoreOnlyChips } from "./Scoring";

/**
 * Who is singing: one small chip per connected microphone in the corner of the stage, with a
 * live meter and the running score; score-only phones get a chip with the score alone.
 */
export function MicChips() {
  const controller = useController();
  const micIds = useApp((s) => Object.keys(s.mixer.mics));
  const mics = useApp((s) => s.mixer.mics);
  const phones = useApp((s) => s.room?.phones);
  const monitor = useApp((s) => s.mixer.micMonitor);
  const scored = useApp((s) => Object.keys(s.scoring.live).length > 0);
  const noScoring = useApp((s) => s.scoring.reference === "no_pitch" || s.scoring.reference === "failed");
  if (micIds.length === 0 && !scored && !noScoring) return null;
  return (
    <div className="chips" data-testid="mic-chips">
      <NoScoringNote />
      {!monitor && micIds.length > 0 ? <span className="badge">Voices off</span> : null}
      {micIds.length > 0 ? (
      <button
        type="button"
        className="chip chip--panic"
        onClick={() => controller.panic("screen")}
        title="Mutes every microphone at once"
        data-testid="stage-panic"
      >
        <Icon name="micOff" /> Mute all
      </button>
      ) : null}
      {micIds.map((id) => {
        const phone = phones?.find((p) => p.clientId === id);
        const muted = mics[id]?.muted || phone?.muted;
        return (
          <span key={id} className={`chip${muted ? " chip--muted" : ""}`} data-testid="mic-chip" data-client-id={id}>
            <span className="mic__dot" style={{ background: phone?.color ?? "var(--marigold)" }} aria-hidden="true" />
            <span className="chip__name">{phone?.name ?? "Phone"}</span>
            {muted ? <Icon name="micOff" /> : <MicMeter clientId={id} color={phone?.color} compact />}
            <ScoreBadge clientId={id} />
          </span>
        );
      })}
      <ScoreOnlyChips phones={phones} micIds={micIds} />
    </div>
  );
}
