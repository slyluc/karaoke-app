/** Songs: what is up next, adding from the library, and adding a new song by link. */
import { useMemo, useState, type FormEvent } from "react";
import type { QueueItem, TrackSummary } from "@contracts";
import { STAGE_LABELS, jobErrorTitle, type JobView } from "../hub/library";
import { formatClock } from "../lib/format";
import { useStore } from "../lib/store";
import { checkYoutubeLink } from "../lib/youtube";
import { useApp } from "./context";
import { CheckIcon, CloseIcon, DownIcon, PlusIcon, UpIcon } from "./icons";

export function SongsTab() {
  return (
    <div className="songs">
      <Queue />
      <AddByLink />
      <LibraryList />
    </div>
  );
}

// ----------------------------------------------------------------------------- queue

function Queue() {
  const app = useApp();
  const items = useStore(app.session.queue);
  const me = useStore(app.session.me);
  const online = useStore(app.session.conn, (conn) => conn.phase === "open");

  const move = (item: QueueItem, toIndex: number) =>
    app.session.send("queue.command", { action: "move", queueId: item.queueId, toIndex, trackId: null });
  const remove = (item: QueueItem) => app.session.send("queue.command", { action: "remove", queueId: item.queueId, toIndex: null, trackId: null });

  return (
    <section className="card" data-testid="queue">
      <span className="label">Up next</span>
      {items.length === 0 ? (
        <p className="note" data-testid="queue-empty">
          The queue is empty. Pick a song below.
        </p>
      ) : (
        <ol className="list">
          {items.map((item, index) => (
            <li key={item.queueId} className="item" data-testid="queue-item" data-track={item.trackId}>
              <span className="item__index">{index + 1}</span>
              <div className="item__text">
                <strong>{item.title}</strong>
                <span>
                  {item.artist ? `${item.artist} · ` : ""}
                  {item.requestedById === me?.clientId ? "added by you" : `added by ${item.requestedBy}`}
                </span>
              </div>
              <div className="item__actions">
                <button type="button" className="iconbtn" aria-label={`Move ${item.title} up`} data-testid="queue-up" disabled={!online || index === 0} onClick={() => move(item, index - 1)}>
                  <UpIcon size={20} />
                </button>
                <button
                  type="button"
                  className="iconbtn"
                  aria-label={`Move ${item.title} down`}
                  data-testid="queue-down"
                  disabled={!online || index === items.length - 1}
                  onClick={() => move(item, index + 1)}
                >
                  <DownIcon size={20} />
                </button>
                <button type="button" className="iconbtn iconbtn--danger" aria-label={`Remove ${item.title} from the queue`} data-testid="queue-remove" disabled={!online} onClick={() => remove(item)}>
                  <CloseIcon size={20} />
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// ----------------------------------------------------------------------------- add by link

function AddByLink() {
  const app = useApp();
  const jobs = useStore(app.library.jobs);
  const [link, setLink] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [existing, setExisting] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setExisting(null);
    const check = checkYoutubeLink(link);
    if (!check.ok) {
      setProblem(check.reason);
      return;
    }
    setProblem(null);
    setBusy(true);
    const result = await app.library.addByLink(check.url);
    setBusy(false);
    if (result.kind === "error") {
      setProblem(result.message);
    } else if (result.kind === "existing") {
      setExisting(result.trackId);
      setLink("");
    } else {
      setLink("");
    }
  };

  const existingTrack = existing ? app.library.trackById(existing) : null;

  return (
    <section className="card" data-testid="add-song">
      <span className="label">Add a new song</span>
      <form className="addform" onSubmit={submit} noValidate>
        <input
          className="field"
          data-testid="link-input"
          type="url"
          inputMode="url"
          value={link}
          onChange={(event) => {
            setLink(event.target.value);
            if (problem) setProblem(null);
          }}
          placeholder="Paste a YouTube link"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="send"
          aria-label="YouTube link"
          aria-invalid={problem !== null}
        />
        <button type="submit" className="btn btn--primary" data-testid="link-submit" disabled={busy}>
          {busy ? "Sending…" : "Add"}
        </button>
      </form>
      {problem && (
        <p className="note note--warn" role="alert" data-testid="link-problem">
          {problem}
        </p>
      )}
      {existing && (
        <div className="jobrow" data-testid="link-existing">
          <div className="item__text">
            <strong>{existingTrack?.title ?? "That song"}</strong>
            <span>is already in the library</span>
          </div>
          <AddToQueueButton trackId={existing} title={existingTrack?.title ?? "that song"} />
        </div>
      )}
      {jobs.length > 0 && (
        <ul className="list">
          {jobs.map((job) => (
            <JobRow key={job.id} job={job} />
          ))}
        </ul>
      )}
      <p className="note">The karaoke computer splits the song and times the lyrics. That takes several minutes per song.</p>
    </section>
  );
}

function shortLink(url: string | null): string {
  if (!url) return "A song";
  try {
    const parsed = new URL(url);
    const id = parsed.hostname === "youtu.be" ? parsed.pathname.slice(1) : (parsed.searchParams.get("v") ?? parsed.pathname.split("/").pop() ?? "");
    return id ? `YouTube · ${id}` : parsed.hostname;
  } catch {
    return url;
  }
}

function JobRow({ job }: { job: JobView }) {
  const app = useApp();
  const tracks = useStore(app.library.tracks);
  const [retrying, setRetrying] = useState(false);
  const track = job.trackId ? (tracks.items.find((item) => item.id === job.trackId) ?? null) : null;
  const title = track?.title ?? shortLink(job.url);
  const percent = Math.round(job.progress * 100);

  const retry = async () => {
    setRetrying(true);
    const result = await app.library.retry(job.id);
    setRetrying(false);
    if (result.kind === "error") app.session.toast(result.message, "warn");
  };

  return (
    <li className="job" data-testid="job" data-status={job.status} data-job={job.id}>
      <div className="job__head">
        <div className="item__text">
          <strong>{title}</strong>
          <span data-testid="job-stage">
            {job.status === "queued" && "Waiting for its turn"}
            {job.status === "running" && `${job.stage ? STAGE_LABELS[job.stage] : "Working"} · ${percent}%`}
            {job.status === "completed" && "Ready to sing"}
            {job.status === "cancelled" && "Cancelled"}
            {job.status === "failed" && jobErrorTitle(job.error?.code ?? "INTERNAL")}
          </span>
        </div>
        {job.status === "completed" && job.trackId && <AddToQueueButton trackId={job.trackId} title={title} />}
        {job.status === "failed" && job.error?.retryable && (
          <button type="button" className="btn btn--ghost btn--sm" data-testid="job-retry" disabled={retrying} onClick={retry}>
            Try again
          </button>
        )}
        {(job.status === "completed" || job.status === "failed" || job.status === "cancelled") && (
          <button type="button" className="iconbtn" aria-label="Hide this" data-testid="job-dismiss" onClick={() => app.library.dismiss(job.id)}>
            <CloseIcon size={18} />
          </button>
        )}
      </div>
      {(job.status === "running" || job.status === "queued") && (
        <div className="progress" role="progressbar" aria-label={`Progress for ${title}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} data-indeterminate={job.status === "queued" || undefined}>
          <span style={{ width: `${Math.max(3, percent)}%` }} />
        </div>
      )}
      {job.status === "failed" && job.error?.message && (
        <p className="note note--warn" data-testid="job-error">
          {job.error.message}
        </p>
      )}
    </li>
  );
}

// ----------------------------------------------------------------------------- library

function AddToQueueButton({ trackId, title }: { trackId: string; title: string }) {
  const app = useApp();
  const online = useStore(app.session.conn, (conn) => conn.phase === "open");
  const [justAdded, setJustAdded] = useState(false);
  const add = () => {
    if (!app.session.send("queue.command", { action: "add", trackId, queueId: null, toIndex: null })) return;
    setJustAdded(true);
    setTimeout(() => setJustAdded(false), 1500);
  };
  return (
    <button type="button" className="btn btn--ghost btn--sm" aria-label={`Add ${title} to the queue`} data-testid="track-add" disabled={!online} onClick={add}>
      {justAdded ? <CheckIcon size={18} /> : <PlusIcon size={18} />}
      {justAdded ? "Added" : "Queue"}
    </button>
  );
}

function LibraryList() {
  const app = useApp();
  const tracks = useStore(app.library.tracks);
  const queue = useStore(app.session.queue);
  const [filter, setFilter] = useState("");

  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (needle === "") return tracks.items;
    return tracks.items.filter((track) => `${track.title} ${track.artist ?? ""}`.toLowerCase().includes(needle));
  }, [tracks.items, filter]);

  const inQueue = (track: TrackSummary) => queue.filter((item) => item.trackId === track.id).length;

  return (
    <section className="card" data-testid="library">
      <span className="label">Song library</span>
      {tracks.items.length > 6 && (
        <input
          className="field field--sm"
          type="search"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Search songs"
          aria-label="Search songs"
          data-testid="library-search"
        />
      )}
      {tracks.status === "loading" && tracks.items.length === 0 && <p className="note">Loading the songs…</p>}
      {tracks.status === "error" && (
        <div className="jobrow">
          <p className="note note--warn" data-testid="library-error">
            {tracks.error}
          </p>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void app.library.refreshTracks()}>
            Try again
          </button>
        </div>
      )}
      {tracks.status === "ready" && tracks.items.length === 0 && <p className="note">No songs yet. Add one with a YouTube link above.</p>}
      {tracks.items.length > 0 && shown.length === 0 && <p className="note">No song matches “{filter.trim()}”.</p>}
      <ul className="list">
        {shown.map((track) => {
          const count = inQueue(track);
          return (
            <li key={track.id} className="item" data-testid="track" data-track={track.id}>
              <div className="item__text">
                <strong>{track.title}</strong>
                <span>
                  {track.artist ? `${track.artist} · ` : ""}
                  {formatClock(track.durationSec)}
                  {track.lyricsStatus === "none" ? " · no lyrics" : ""}
                  {count > 0 ? ` · in the queue${count > 1 ? ` ×${count}` : ""}` : ""}
                </span>
              </div>
              <AddToQueueButton trackId={track.id} title={track.title} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
