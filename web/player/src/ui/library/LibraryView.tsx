import { useMemo, useState, type ReactNode } from "react";
import type { TrackSummary } from "@contracts";
import { ConfirmDialog } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";
import { AddSongDialog } from "./AddSongDialog";
import { JobCard } from "./JobCard";
import { TrackRow } from "./TrackRow";

interface LibraryViewProps {
  /** Id of the song loaded on the stage, if any. */
  currentTrackId?: string | null;
  onSing?: (track: TrackSummary) => void;
  onQueue?: (track: TrackSummary) => void;
  /** Open the lyric editor on a song. */
  onEdit?: (track: TrackSummary) => void;
  /** Extra panels for the side column (the queue), above the jobs. */
  side?: ReactNode;
}

export function LibraryView({ currentTrackId = null, onSing, onQueue, onEdit, side }: LibraryViewProps) {
  const controller = useController();
  const tracks = useApp((s) => s.tracks);
  const tracksError = useApp((s) => s.tracksError);
  const jobs = useApp((s) => s.jobs);
  const fresh = useApp((s) => s.freshTrackIds);

  const [adding, setAdding] = useState(false);
  const [doomed, setDoomed] = useState<TrackSummary | null>(null);
  const [query, setQuery] = useState("");

  const shown = useMemo(() => {
    if (!tracks) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return tracks;
    return tracks.filter((t) => t.title.toLowerCase().includes(needle) || (t.artist ?? "").toLowerCase().includes(needle));
  }, [tracks, query]);

  return (
    <div className="library" data-testid="library">
      <section className="library__songs" aria-labelledby="songs-heading">
        <header className="library__header">
          <div className="library__heading">
            <h1 id="songs-heading">Songs</h1>
            {tracks ? (
              <span className="library__count tabular" data-testid="track-count">
                {tracks.length}
              </span>
            ) : null}
          </div>
          <div className="library__tools">
            {tracks && tracks.length > 6 ? (
              <label className="search">
                <Icon name="search" />
                <span className="visually-hidden">Find a song</span>
                <input
                  className="input"
                  type="search"
                  placeholder="Find a song"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  data-testid="track-search"
                />
              </label>
            ) : null}
            <button type="button" className="btn btn--primary" onClick={() => setAdding(true)} data-testid="add-song">
              <Icon name="plus" /> Add a song
            </button>
          </div>
        </header>

        {tracksError ? (
          <div className="banner banner--error" role="alert" data-testid="library-error">
            <Icon name="alert" />
            <span>{tracksError}</span>
            <button type="button" className="btn btn--small" onClick={() => void controller.library.refreshTracks()}>
              Try again
            </button>
          </div>
        ) : null}

        {tracks === null && !tracksError ? (
          <ul className="track-list" aria-busy="true" aria-label="Loading songs">
            {[0, 1, 2].map((i) => (
              <li key={i} className="track track--skeleton" />
            ))}
          </ul>
        ) : null}

        {tracks && tracks.length === 0 ? (
          <div className="empty" data-testid="library-empty">
            <div className="empty__art" aria-hidden="true">
              <Icon name="music" />
            </div>
            <h2>No songs yet</h2>
            <p>Paste a YouTube link or pick an audio file. The app splits off the vocals and times the lyrics for you.</p>
            <button type="button" className="btn btn--primary" onClick={() => setAdding(true)}>
              <Icon name="plus" /> Add your first song
            </button>
          </div>
        ) : null}

        {tracks && tracks.length > 0 ? (
          <ul className="track-list" data-testid="track-list">
            {shown.map((track) => (
              <TrackRow
                key={track.id}
                track={track}
                fresh={fresh.includes(track.id)}
                current={track.id === currentTrackId}
                onSing={onSing}
                onQueue={onQueue}
                onEdit={onEdit}
                onDelete={setDoomed}
              />
            ))}
            {shown.length === 0 ? <li className="track-list__none">No song matches “{query.trim()}”.</li> : null}
          </ul>
        ) : null}
      </section>

      <aside className="library__side">
        {side}
        <section className="panel" aria-labelledby="jobs-heading" data-testid="jobs-panel">
          <header className="panel__header">
            <h2 id="jobs-heading">Getting ready</h2>
            {jobs.length > 0 ? <span className="panel__count tabular">{jobs.length}</span> : null}
          </header>
          {jobs.length === 0 ? (
            <p className="panel__empty">Songs you add show up here while the app prepares them. One song takes a few minutes.</p>
          ) : (
            <ul className="job-list">
              {jobs.map((view) => (
                <JobCard key={view.job.id} view={view} />
              ))}
            </ul>
          )}
        </section>
      </aside>

      <AddSongDialog open={adding} onClose={() => setAdding(false)} />

      <ConfirmDialog
        open={doomed !== null}
        title="Delete this song?"
        confirmLabel="Delete song"
        testId="delete-dialog"
        onClose={() => setDoomed(null)}
        onConfirm={async () => {
          if (doomed) await controller.library.deleteTrack(doomed.id);
        }}
      >
        <p>
          <strong>{doomed?.title}</strong> and its separated audio will be removed from this computer. To sing it again you would have to add it
          again.
        </p>
      </ConfirmDialog>
    </div>
  );
}
