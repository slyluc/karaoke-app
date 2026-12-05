import { formatHz } from "../../lib/format";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";

/** What the feedback guard has done so far, with a way to undo it, and the mute-everyone button. */
export function GuardStatus() {
  const controller = useController();
  const guard = useApp((s) => s.guard);
  const micCount = useApp((s) => Object.keys(s.mixer.mics).length);
  const allMuted = useApp((s) => {
    const mics = Object.values(s.mixer.mics);
    return mics.length > 0 && mics.every((mic) => mic.muted);
  });
  const acted = guard.notches.length > 0 || guard.duckDb < 0;

  return (
    <div className="guard" data-testid="guard-status" data-notches={guard.notches.join(",")} data-duck-db={guard.duckDb}>
      <div className="guard__row">
        <Icon name="shield" />
        <div className="guard__text">
          <div className="guard__title">Feedback guard</div>
          <div className="field__hint" data-testid="guard-summary">
            {!acted
              ? "Listening for whistling between phones and speakers."
              : [
                  guard.notches.length > 0
                    ? `Filtering ${guard.notches.length === 1 ? "one whistle" : `${guard.notches.length} whistles`} (${guard.notches.map(formatHz).join(", ")})`
                    : null,
                  guard.duckDb < 0 ? "voices turned down for now" : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </div>
        </div>
        {acted ? (
          <button type="button" className="btn btn--small" onClick={() => controller.guard.reset()} data-testid="guard-reset">
            Reset
          </button>
        ) : null}
      </div>

      {allMuted ? (
        <button type="button" className="btn" onClick={() => controller.mixer.unmuteAll()} data-testid="unmute-all">
          <Icon name="mic" /> Unmute everyone
        </button>
      ) : (
        <button
          type="button"
          className="btn btn--danger"
          onClick={() => controller.panic("screen")}
          disabled={micCount === 0}
          data-testid="panic"
          title="Mutes every microphone at once"
        >
          <Icon name="micOff" /> Mute all microphones
        </button>
      )}
    </div>
  );
}
