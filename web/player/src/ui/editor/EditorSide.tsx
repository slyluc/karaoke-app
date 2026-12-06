import { useEffect, useRef, useState } from "react";
import type { Line } from "@contracts";
import type { TapMode } from "../../app/state";
import { lineIndexById, NUDGE_FINE_SEC, NUDGE_STEP_SEC } from "../../editor/doc";
import { formatTimeFine } from "../../lib/format";
import { describeOffset, OFFSET_STEP_MS } from "../../lyrics/view";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";
import { useFrame } from "../hooks";
import { LyricStage } from "../stage/LyricStage";

const NO_LINES: readonly Line[] = [];

type AudioState = "ready" | "loading" | "other" | "none";

function useAudioState(): AudioState {
  return useApp((s) => {
    if (!s.editor) return "none";
    if (s.playback.trackId === s.editor.trackId) return s.playback.status === "loading" ? "loading" : s.playback.status === "idle" ? "none" : "ready";
    return s.playback.trackId ? "other" : "none";
  });
}

/** The right-hand side of the editor: what the stage would show, the transport, and the timing tools. */
export function EditorSide({ onPaste }: { onPaste: () => void }) {
  const audio = useAudioState();
  return (
    <aside className="ed-side" data-testid="editor-side">
      <Preview audio={audio} />
      <TimingTools audio={audio} onPaste={onPaste} />
    </aside>
  );
}

// ---------------------------------------------------------------------------- preview and transport

function Preview({ audio }: { audio: AudioState }) {
  const controller = useController();
  const editor = controller.editor;
  const lines = useApp((s) => s.editor?.doc.lines ?? NO_LINES);
  const offsetMs = useApp((s) => s.editor?.doc.offsetMs ?? 0);
  const loadProgress = useApp((s) => s.playback.loadProgress);
  const otherTitle = useApp((s) => (s.editor && s.playback.trackId && s.playback.trackId !== s.editor.trackId ? (s.playback.track?.title ?? "another song") : null));

  return (
    <section className="ed-preview" data-testid="editor-preview" data-audio={audio} aria-label="How it will look on the karaoke screen">
      <div className="ed-preview__screen">
        {audio === "ready" ? <LyricStage lines={lines} offsetMs={offsetMs} preview /> : null}
        {audio === "loading" ? (
          <div className="ed-preview__note" role="status">
            <div>Getting the song ready to listen</div>
            <div className="progress" style={{ "--progress": loadProgress } as React.CSSProperties}>
              <div className="progress__fill" />
            </div>
          </div>
        ) : null}
        {audio === "other" || audio === "none" ? (
          <div className="ed-preview__note">
            <div>
              {audio === "other"
                ? `To listen while you edit, this song has to go on the karaoke screen. That takes “${otherTitle}” off it.`
                : "To listen while you edit, this song has to go on the karaoke screen."}
            </div>
            <button type="button" className="btn btn--small" onClick={() => void editor.loadAudio()} data-testid="editor-load-audio">
              <Icon name="music" /> Load the song
            </button>
            <div className="field__hint">You can change the words without it.</div>
          </div>
        ) : null}
      </div>
      <Transport ready={audio === "ready"} />
    </section>
  );
}

function Transport({ ready }: { ready: boolean }) {
  const controller = useController();
  const editor = controller.editor;
  const status = useApp((s) => s.playback.status);
  const duration = useApp((s) => s.editor?.durationSec ?? 0);
  const selectedLineId = useApp((s) => s.editor?.selectedLineId ?? null);
  const looping = useApp((s) => !!s.editor && s.editor.loopLineId !== null);
  const seekRef = useRef<HTMLInputElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);
  const dragging = useRef(false);
  const playing = ready && status === "playing";

  const paint = (position: number) => {
    const time = timeRef.current;
    if (time) {
      const text = formatTimeFine(position);
      if (time.textContent !== text) time.textContent = text;
    }
    seekRef.current?.style.setProperty("--value", `${duration > 0 ? Math.min(100, (position / duration) * 100) : 0}%`);
  };

  useFrame(() => {
    if (dragging.current) return;
    const position = ready && controller.engine.isLoaded ? controller.engine.position() : 0;
    const seek = seekRef.current;
    if (seek && (document.activeElement !== seek || Math.abs(Number(seek.value) - position) > 0.5)) seek.value = String(position);
    paint(position);
  });

  const commit = () => {
    if (seekRef.current) editor.seek(Number(seekRef.current.value));
  };

  return (
    <div className="ed-transport" data-testid="editor-transport">
      <button
        type="button"
        className="play-btn play-btn--small"
        onClick={() => editor.togglePlay()}
        disabled={!ready}
        aria-label={playing ? "Pause" : "Play"}
        title="Play or pause (Space)"
        data-testid="editor-play"
        data-status={ready ? status : "none"}
      >
        <Icon name={playing ? "pause" : "play"} />
      </button>
      <span className="ed-transport__time tabular" ref={timeRef} data-testid="editor-position">
        0:00.0
      </span>
      <input
        ref={seekRef}
        className="slider"
        type="range"
        min={0}
        max={duration || 1}
        step={0.01}
        defaultValue={0}
        disabled={!ready}
        aria-label="Position in the song"
        data-testid="editor-seek"
        onPointerDown={() => {
          dragging.current = true;
        }}
        onPointerUp={() => {
          if (!dragging.current) return;
          dragging.current = false;
          commit();
        }}
        onPointerCancel={() => {
          dragging.current = false;
        }}
        onChange={(event) => {
          paint(Number(event.currentTarget.value));
          if (!dragging.current) commit();
        }}
      />
      <button
        type="button"
        className={`icon-btn${looping ? " icon-btn--active" : ""}`}
        onClick={() => {
          if (looping) editor.stopLoop();
          else if (selectedLineId) editor.toggleLoop(selectedLineId);
        }}
        disabled={!ready || (!looping && !selectedLineId)}
        aria-pressed={looping}
        aria-label="Play the selected line round and round"
        title="Play the selected line round and round (L)"
        data-testid="editor-loop"
      >
        <Icon name="loop" />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------- timing tools

function TimingTools({ audio, onPaste }: { audio: AudioState; onPaste: () => void }) {
  const controller = useController();
  const editor = controller.editor;
  const lines = useApp((s) => s.editor?.doc.lines ?? NO_LINES);
  const offsetMs = useApp((s) => s.editor?.doc.offsetMs ?? 0);
  const selectedLineId = useApp((s) => s.editor?.selectedLineId ?? null);
  const selectedWord = useApp((s) => s.editor?.selectedWord ?? null);
  const tap = useApp((s) => s.editor?.tap ?? null);
  const locked = useApp((s) => !s.editor || s.editor.saving || s.editor.realign !== null);
  const [mode, setMode] = useState<TapMode>("line");

  const ready = audio === "ready";
  const selectedIndex = lineIndexById(lines, selectedLineId);
  const selectedLine = selectedIndex >= 0 ? lines[selectedIndex] : undefined;
  const word = selectedLine && selectedWord !== null ? selectedLine.words[selectedWord] : undefined;
  const target = word ? `the word “${word.text}”` : selectedLine ? `line ${selectedIndex + 1}` : "a line";
  const targetStart = word ? word.start : selectedLine?.start;
  const canNudge = !locked && !!selectedLine && !tap;

  return (
    <section className="ed-tools" aria-label="Timing">
      <div className="ed-tool" data-testid="tap-tool">
        <h3>Tap along</h3>
        {tap ? (
          <TapPanel />
        ) : (
          <>
            <p className="ed-tool__hint">
              The song plays; press <kbd>Space</kbd> the moment each {mode === "line" ? "line" : "word"} starts. Hold the key until it ends to set the end as well.
            </p>
            <div className="ed-tool__row">
              <div className="segmented" role="group" aria-label="What each tap marks">
                <button type="button" aria-pressed={mode === "line"} onClick={() => setMode("line")} data-testid="tap-mode-line">
                  Line by line
                </button>
                <button type="button" aria-pressed={mode === "word"} onClick={() => setMode("word")} data-testid="tap-mode-word">
                  Word by word
                </button>
              </div>
              <button
                type="button"
                className="btn btn--primary btn--small"
                onClick={() => editor.startTap(mode)}
                disabled={!ready || locked || lines.length === 0}
                title={ready ? "Start tap-along from the selected line (T, or W for word by word)" : "Load the song first"}
                data-testid="tap-start"
              >
                <Icon name="tap" /> Start at line {Math.max(1, selectedIndex + 1)}
              </button>
            </div>
            <p className="ed-tool__hint">
              Tapped every line&rsquo;s start? Let the app time the words inside each line. The lines stay where you put them. Takes a minute or two.
            </p>
            <div className="ed-tool__row">
              <button
                type="button"
                className="btn btn--small"
                onClick={() => void editor.timeWordsInLines()}
                disabled={locked || lines.length === 0}
                title="Keep each line's start and time its words automatically"
                data-testid="editor-time-words"
              >
                <Icon name="wand" /> Time the words in each line
              </button>
            </div>
          </>
        )}
      </div>

      <div className="ed-tool" data-testid="nudge-tool">
        <h3>Nudge</h3>
        <p className="ed-tool__hint" data-testid="nudge-target">
          Moves {target}
          {targetStart !== undefined ? (
            <>
              {" "}
              (starts at <span className="tabular">{targetStart.toFixed(2)} s</span>)
            </>
          ) : null}
          . Click one of the line's words to move only that word.
        </p>
        <div className="ed-tool__row">
          <button type="button" className="btn btn--small" onClick={() => editor.nudge(-NUDGE_STEP_SEC)} disabled={!canNudge} title="Earlier (←)" data-testid="nudge-earlier">
            <Icon name="back" /> Earlier
          </button>
          <button type="button" className="btn btn--small btn--quiet" onClick={() => editor.nudge(-NUDGE_FINE_SEC)} disabled={!canNudge} title="A little earlier (Shift + ←)" data-testid="nudge-earlier-fine">
            a little
          </button>
          <button type="button" className="btn btn--small btn--quiet" onClick={() => editor.nudge(NUDGE_FINE_SEC)} disabled={!canNudge} title="A little later (Shift + →)" data-testid="nudge-later-fine">
            a little
          </button>
          <button type="button" className="btn btn--small" onClick={() => editor.nudge(NUDGE_STEP_SEC)} disabled={!canNudge} title="Later (→)" data-testid="nudge-later">
            Later <Icon name="back" className="flip" />
          </button>
        </div>
      </div>

      <div className="ed-tool" data-testid="offset-tool">
        <h3>Whole song</h3>
        <p className="ed-tool__hint">For when every line is early or late by the same amount.</p>
        <div className="offset" role="group" aria-label="Timing of the whole song">
          <button type="button" className="icon-btn" onClick={() => editor.nudgeOffset(-OFFSET_STEP_MS)} disabled={locked} aria-label="Show all lyrics earlier" title="All lyrics earlier ( [ )" data-testid="editor-offset-earlier">
            <Icon name="minus" />
          </button>
          <div className="offset__readout">
            <span className="offset__label">Lyrics</span>
            <span className="offset__value tabular" data-testid="editor-offset-value" data-offset-ms={offsetMs}>
              {describeOffset(offsetMs)}
            </span>
          </div>
          <button type="button" className="icon-btn" onClick={() => editor.nudgeOffset(OFFSET_STEP_MS)} disabled={locked} aria-label="Show all lyrics later" title="All lyrics later ( ] )" data-testid="editor-offset-later">
            <Icon name="plus" />
          </button>
        </div>
      </div>

      <div className="ed-tool" data-testid="auto-tool">
        <h3>Let the app time it</h3>
        <p className="ed-tool__hint">
          The app listens to the singing and times every word of this text again. Takes a minute or two.
        </p>
        <div className="ed-tool__row">
          <button type="button" className="btn btn--small" onClick={() => void editor.realign()} disabled={locked || lines.length === 0} data-testid="editor-realign-start">
            <Icon name="wand" /> Time it automatically
          </button>
          <button type="button" className="btn btn--small btn--quiet" onClick={onPaste} disabled={locked} data-testid="editor-paste">
            Paste new lyrics
          </button>
        </div>
      </div>

      <details className="ed-keys">
        <summary>Keys</summary>
        <dl>
          <dt>Space</dt>
          <dd>play or pause</dd>
          <dt>↑ ↓</dt>
          <dd>the line above or below</dd>
          <dt>Enter</dt>
          <dd>play from the selected line</dd>
          <dt>L</dt>
          <dd>play it round and round</dd>
          <dt>← →</dt>
          <dd>move it earlier or later (with Shift: a little)</dd>
          <dt>Ctrl + ← →</dt>
          <dd>pick one word of the line to move</dd>
          <dt>[ ]</dt>
          <dd>the whole song earlier or later</dd>
          <dt>E</dt>
          <dd>change the words (Enter when done, Esc to cancel)</dd>
          <dt>Ctrl + Enter</dt>
          <dd>in the text: split the line at the cursor</dd>
          <dt>Backspace / Delete</dt>
          <dd>at the start or end of the text: join with the line above or below</dd>
          <dt>T, W</dt>
          <dd>tap along, line by line or word by word</dd>
          <dt>U</dt>
          <dd>the next line to check</dd>
          <dt>Ctrl + Z, Ctrl + Y</dt>
          <dd>undo, redo</dd>
          <dt>Ctrl + S</dt>
          <dd>save</dd>
        </dl>
      </details>
    </section>
  );
}

/** While tap-along runs: what to press, what comes next, and the way out. */
function TapPanel() {
  const controller = useController();
  const editor = controller.editor;
  const lines = useApp((s) => s.editor?.doc.lines ?? NO_LINES);
  const tap = useApp((s) => s.editor?.tap ?? null);
  const playing = useApp((s) => s.playback.status === "playing");

  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The keyboard belongs to tapping now: a focused button must not swallow Space.
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) active.blur();
    // And the line to tap must be in view, wherever the tools were scrolled to.
    panelRef.current?.closest(".ed-tools")?.scrollTo({ top: 0 });
  }, []);

  if (!tap) return null;
  const line = lines[tap.lineIndex];
  const after = lines[tap.lineIndex + 1];
  const unit = tap.mode === "line" ? "line" : "word";
  return (
    <div className="ed-tap" ref={panelRef} data-testid="tap-panel" data-mode={tap.mode} data-line-index={tap.lineIndex} data-word-index={tap.wordIndex} data-taps={tap.taps}>
      {line ? (
        <>
          <div className="ed-tap__label">
            {playing ? (
              <>
                Press <kbd>Space</kbd> when this {unit} starts
              </>
            ) : (
              <>
                Paused. Press <kbd>Space</kbd> to carry on
              </>
            )}
          </div>
          <div className="ed-tap__next" data-testid="tap-next">
            {tap.mode === "line"
              ? line.text
              : line.words.map((word, i) => (
                  <span key={i} data-state={i < tap.wordIndex ? "done" : i === tap.wordIndex ? "next" : "todo"}>
                    {word.text}{" "}
                  </span>
                ))}
          </div>
          <div className="ed-tap__then">{after ? `then: ${after.text}` : "the last line"}</div>
        </>
      ) : (
        <div className="ed-tap__label" data-testid="tap-finished">
          That was the last line. Press <kbd>Esc</kbd> when the song has run out, then listen to it.
        </div>
      )}
      <div className="ed-tool__row">
        <button
          type="button"
          className="btn btn--primary ed-tap__pad"
          onPointerDown={(event) => {
            event.preventDefault();
            editor.tapDown();
          }}
          onPointerUp={() => editor.tapUp()}
          onPointerLeave={() => editor.tapUp()}
          disabled={!line}
          tabIndex={-1}
          data-testid="tap-pad"
        >
          <Icon name="tap" /> Tap
        </button>
        <button type="button" className="btn btn--small" onClick={() => editor.tapBack()} tabIndex={-1} title="Go back one line and tap it again (Backspace)" data-testid="tap-back">
          <Icon name="undo" /> Back one
        </button>
        <button type="button" className="btn btn--small" onClick={() => editor.togglePlay()} tabIndex={-1} title="Pause or carry on (P)" data-testid="tap-pause">
          <Icon name={playing ? "pause" : "play"} /> {playing ? "Pause" : "Carry on"}
        </button>
        <button type="button" className="btn btn--small" onClick={() => editor.stopTap()} tabIndex={-1} title="Stop tapping (Esc)" data-testid="tap-stop">
          <Icon name="check" /> Done
        </button>
      </div>
      <p className="ed-tool__hint">
        {tap.taps === 0 ? "The song is playing from a little before that line." : `${tap.taps} ${tap.taps === 1 ? "tap" : "taps"} so far.`} A slip? <kbd>Backspace</kbd> goes
        back one. Drag the position bar to jump.
      </p>
    </div>
  );
}
