import { describeOffset, OFFSET_STEP_MS } from "../../lyrics/view";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";

/**
 * Nudge the lyrics earlier or later when the highlight runs ahead of or behind the singing
 * (a TV that delays its sound is the usual reason). Saved with the song.
 */
export function OffsetControl() {
  const controller = useController();
  const hasLyrics = useApp((s) => (s.playback.track?.lyrics.lines.length ?? 0) > 0);
  const offsetMs = useApp((s) => s.playback.offsetMs);
  const saving = useApp((s) => s.playback.offsetSaving);
  if (!hasLyrics) return null;
  return (
    <div className="offset" role="group" aria-label="Lyric timing" data-testid="offset-control">
      <button
        type="button"
        className="icon-btn"
        onClick={() => controller.playback.nudgeOffset(-OFFSET_STEP_MS)}
        aria-label="Show the lyrics earlier"
        title="Lyrics earlier ( [ )"
        data-testid="offset-earlier"
      >
        <Icon name="minus" />
      </button>
      <div className="offset__readout" title="When the highlight is ahead of the singing, press +. When it is behind, press −.">
        <span className="offset__label">Lyrics</span>
        <span className="offset__value tabular" data-testid="offset-value" data-offset-ms={offsetMs} data-saving={saving}>
          {describeOffset(offsetMs)}
        </span>
      </div>
      <button
        type="button"
        className="icon-btn"
        onClick={() => controller.playback.nudgeOffset(OFFSET_STEP_MS)}
        aria-label="Show the lyrics later"
        title="Lyrics later ( ] )"
        data-testid="offset-later"
      >
        <Icon name="plus" />
      </button>
    </div>
  );
}
