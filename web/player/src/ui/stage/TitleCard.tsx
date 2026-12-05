import { useApp } from "../context";

/** The song's name, large, in the middle of the stage: during the intro, at the end, and for songs without lyrics. */
export function TitleCard({ note }: { note?: string }) {
  const track = useApp((s) => s.playback.track);
  if (!track) return null;
  return (
    <div className="titlecard" data-testid="titlecard">
      <div className="titlecard__title">{track.title}</div>
      {track.artist ? <div className="titlecard__artist">{track.artist}</div> : null}
      {note ? (
        <div className="titlecard__note" data-testid="titlecard-note">
          {note}
        </div>
      ) : null}
    </div>
  );
}
