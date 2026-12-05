import type { TrackSummary } from "@contracts";
import { mediaUrl } from "../../api/rest";
import { formatTime, hueFor, initials } from "../../lib/format";
import { languageLabel, lyricsBadge } from "../../lib/messages";
import { Icon } from "../Icon";

interface TrackRowProps {
  track: TrackSummary;
  fresh: boolean;
  /** True when this song is the one loaded on the stage. */
  current: boolean;
  onSing?: (track: TrackSummary) => void;
  onQueue?: (track: TrackSummary) => void;
  onDelete: (track: TrackSummary) => void;
}

export function TrackRow({ track, fresh, current, onSing, onQueue, onDelete }: TrackRowProps) {
  const badge = lyricsBadge(track.lyricsStatus);
  const language = languageLabel(track.language);
  const hue = hueFor(track.id);
  return (
    <li className={`track${current ? " track--current" : ""}`} data-testid="track-row" data-track-id={track.id}>
      <div
        className="track__cover"
        style={{ "--hue": hue } as React.CSSProperties}
        aria-hidden="true"
      >
        {track.thumbnail ? <img src={mediaUrl(track.id, track.thumbnail)} alt="" loading="lazy" /> : <span>{initials(track.title)}</span>}
      </div>
      <div className="track__text">
        <div className="track__title" data-testid="track-title">
          {track.title}
        </div>
        <div className="track__meta">
          <span>{track.artist ?? "Unknown artist"}</span>
          <span className="tabular">{formatTime(track.durationSec)}</span>
          {language ? <span>{language}</span> : null}
        </div>
      </div>
      <div className="track__badges">
        {current ? <span className="badge badge--live">On stage</span> : null}
        {fresh ? <span className="badge badge--new">New</span> : null}
        {badge ? (
          <span className={`badge${track.lyricsStatus === "needs_review" ? " badge--warn" : ""}`} data-testid="track-lyrics-badge">
            {badge}
          </span>
        ) : null}
        {!track.hasBacking ? <span className="badge">No backing vocals</span> : null}
      </div>
      <div className="track__actions">
        {onSing ? (
          <button type="button" className="btn btn--primary btn--small" onClick={() => onSing(track)} data-testid="track-sing">
            <Icon name="play" /> Sing
          </button>
        ) : null}
        {onQueue ? (
          <button type="button" className="btn btn--small" onClick={() => onQueue(track)} data-testid="track-queue">
            <Icon name="plus" /> Queue
          </button>
        ) : null}
        <button
          type="button"
          className="icon-btn icon-btn--danger"
          onClick={() => onDelete(track)}
          aria-label={`Delete ${track.title}`}
          title="Delete this song"
          data-testid="track-delete"
        >
          <Icon name="trash" />
        </button>
      </div>
    </li>
  );
}
