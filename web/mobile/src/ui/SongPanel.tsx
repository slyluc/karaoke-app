/**
 * The song on the microphone tab: the line to sing with its words lighting up, the line
 * after it, this singer's score, and the results when the song is over. A singer looking at
 * the phone instead of the TV can sing from this.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { livePosition, type Line, type PlaybackState, type ScoreFinal } from "@contracts";
import { formatPoints, lineWord, ordinal, type MyScore } from "../hub/scores";
import { lyricKey, lyricView, type LyricView } from "../lib/lyricView";
import { useStore } from "../lib/store";
import { useApp } from "./context";
import { CloseIcon } from "./icons";

const STATUS_LABEL: Record<PlaybackState["status"], string> = {
  idle: "",
  loading: "Loading",
  playing: "Now singing",
  paused: "Paused",
  ended: "Finished",
};

/** Is there a song to show on the microphone tab (which then makes room for it)? */
export function useHasSong(): boolean {
  const app = useApp();
  const loaded = useStore(app.nowPlaying.state, (state) => state.trackId !== null);
  const results = useStore(app.scores.state, (state) => state.final !== null);
  return loaded || results;
}

export function SongPanel() {
  const app = useApp();
  const now = useStore(app.nowPlaying.state);
  const playback = useStore(app.session.playback);
  const scores = useStore(app.scores.state);
  const me = useStore(app.session.me);

  const track = now.track;
  // No reference melody for this song: nothing about scores, whatever arrives.
  const scorable = track === null || track.pitch !== null;
  const final = scores.final !== null && !(track !== null && track.id === scores.final.trackId && !scorable) ? scores.final : null;
  const mine = scores.mine !== null && scores.trackId === now.trackId && track !== null && scorable && scores.final === null ? scores.mine : null;
  // Once the song is over and its results are in, the results card replaces the lyrics.
  const showSong = now.trackId !== null && playback !== null && playback.status !== "idle" && !(final && playback.status === "ended");

  if (!showSong && !final) return null;
  return (
    <>
      {final && <Results final={final} myId={me?.clientId ?? null} onClose={() => app.scores.dismissFinal()} />}
      {showSong && playback && (
        <section className="card song" data-testid="song" data-status={playback.status} data-lyrics={now.status === "ready" ? (track && track.lyrics.lines.length > 0 ? "yes" : "none") : now.status}>
          <div className="song__head">
            <span className="label" data-testid="song-status">
              {STATUS_LABEL[playback.status]}
            </span>
            <span className="song__title" data-testid="song-title">
              {track?.title ?? ""}
            </span>
          </div>
          {track === null ? (
            <p className="song__note" data-testid="song-note">
              {now.status === "error" ? "The lyrics could not be loaded. They are on the karaoke screen." : "Loading the lyrics…"}
            </p>
          ) : track.lyrics.lines.length === 0 ? (
            <p className="song__note" data-testid="song-note">
              This song has no lyrics to show. Sing it the way you know it!
            </p>
          ) : (
            <Lyrics lines={track.lyrics.lines} offsetSec={track.lyrics.offsetMs / 1000} playback={playback} />
          )}
          {mine && <ScoreStrip score={mine} />}
        </section>
      )}
    </>
  );
}

// ----------------------------------------------------------------------------- lyrics

function Lyrics({ lines, offsetSec, playback }: { lines: Line[]; offsetSec: number; playback: PlaybackState }) {
  const app = useApp();
  const read = (): LyricView => lyricView(lines, livePosition(playback, app.session.serverNow()) - offsetSec);
  const [view, setView] = useState<LyricView>(read);
  const key = useRef("");
  const nowWord = useRef<HTMLSpanElement | null>(null);

  // While the song plays, look at the clock once per painted frame. React re-renders only
  // when a word or a line changes; the fill inside the current word is one style property.
  useEffect(() => {
    let frame = 0;
    let stopped = false;
    const step = () => {
      if (stopped) return;
      const next = read();
      const nextKey = lyricKey(next);
      if (nextKey !== key.current) {
        key.current = nextKey;
        setView(next);
      } else if (nowWord.current) {
        nowWord.current.style.setProperty("--p", next.wordProgress.toFixed(3));
      }
      if (playback.status === "playing") frame = requestAnimationFrame(step);
    };
    step();
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
    };
    // `read` closes over exactly these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app, lines, offsetSec, playback]);

  const line = view.lineIndex >= 0 ? lines[view.lineIndex] : null;
  const next = view.nextIndex >= 0 ? lines[view.nextIndex] : null;
  const singing = view.phase === "singing";

  return (
    <div className="lyrics" data-testid="lyrics" data-phase={view.phase}>
      {view.phase === "break" && (
        <p className="lyrics__wait" data-testid="lyric-countdown">
          <span aria-hidden="true">♪</span> Music — your next line in {view.countdown} s
        </p>
      )}
      {line ? (
        <p className="lyrics__line" data-testid="lyric-line" data-line={line.id} data-upcoming={!singing || undefined} aria-live="off">
          {line.words.length === 0
            ? line.text
            : line.words.map((word, index) => {
                const state = !singing ? "todo" : index < view.wordsDone ? "done" : index === view.wordIndex ? "now" : "todo";
                return (
                  <span key={index}>
                    {index > 0 ? " " : ""}
                    <span
                      className="lw"
                      data-s={state}
                      data-testid={state === "now" ? "lyric-word-now" : undefined}
                      ref={state === "now" ? nowWord : undefined}
                      style={state === "now" ? ({ "--p": view.wordProgress.toFixed(3) } as CSSProperties) : undefined}
                    >
                      {word.text}
                    </span>
                  </span>
                );
              })}
        </p>
      ) : (
        <p className="lyrics__line lyrics__line--end" data-testid="lyric-line" data-line="">
          <span aria-hidden="true">♪</span>
        </p>
      )}
      {view.phase !== "done" && (
        <p className="lyrics__next" data-testid="lyric-next" data-line={next?.id ?? ""}>
          {next ? next.text : " "}
        </p>
      )}
    </div>
  );
}

// ----------------------------------------------------------------------------- scores

function ScoreStrip({ score }: { score: MyScore }) {
  return (
    <div className="scorestrip" data-testid="score-strip">
      <div className="scorestrip__total">
        <span className="label">Your score</span>
        <strong data-testid="score-total">{formatPoints(score.total)}</strong>
      </div>
      {/* keyed by the line count, so each new line result fades in afresh */}
      <div className="scorestrip__line" key={score.lines} data-testid="score-line">
        <strong>{lineWord(score.linePct)}</strong>
        <span>
          +{formatPoints(score.points)} · {Math.round(score.linePct * 100)}% on pitch
        </span>
      </div>
      {score.streak >= 2 && (
        <div className="scorestrip__streak" data-testid="score-streak">
          {score.streak} in a row
        </div>
      )}
    </div>
  );
}

function Results({ final, myId, onClose }: { final: ScoreFinal; myId: string | null; onClose(): void }) {
  const app = useApp();
  const title = useStore(app.library.tracks, (tracks) => tracks.items.find((item) => item.id === final.trackId)?.title ?? null);
  const rows = [...final.results].sort((a, b) => a.rank - b.rank);
  const mine = rows.find((row) => row.clientId === myId) ?? null;
  return (
    <section className="card results" data-testid="results" aria-label="Results">
      <div className="results__head">
        <div>
          <span className="label">Results{title ? ` · ${title}` : ""}</span>
          <h2 data-testid="results-mine">
            {mine ? (rows.length === 1 ? `${formatPoints(mine.total)} points — well sung!` : `You came ${ordinal(mine.rank)} with ${formatPoints(mine.total)} points`) : "How it went"}
          </h2>
        </div>
        <button type="button" className="iconbtn" aria-label="Close the results" data-testid="results-close" onClick={onClose}>
          <CloseIcon size={20} />
        </button>
      </div>
      <ol className="results__rows">
        {rows.map((row) => (
          <li key={row.clientId} className="results__row" data-testid="result-row" data-me={row.clientId === myId || undefined}>
            <span className="results__rank">{row.rank}</span>
            <span className="results__name">
              {row.name}
              {row.clientId === myId && <em> (you)</em>}
            </span>
            <span className="results__acc">{Math.round(row.accuracyPct * 100)}%</span>
            <strong className="results__total">{formatPoints(row.total)}</strong>
          </li>
        ))}
      </ol>
    </section>
  );
}
