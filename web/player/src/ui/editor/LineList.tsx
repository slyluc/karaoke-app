import { memo, useEffect, useRef, useState } from "react";
import { locateLyric, type Line } from "@contracts";
import { isPlaceholder, lineConfidence, lineSureness, sureness, summarizeSureness, tokenize, type Sureness } from "../../editor/doc";
import { formatTimeFine } from "../../lib/format";
import { lyricTime } from "../../lyrics/view";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";
import { useFrame } from "../hooks";

const NO_LINES: readonly Line[] = [];

const SURENESS_WORDS: Record<Sureness, string> = {
  sure: "The automatic timing was sure of this",
  unsure: "The automatic timing was unsure of this",
  doubtful: "The automatic timing was very unsure of this",
  unknown: "Timed by hand",
};

function percent(confidence: number | null): string {
  return confidence === null ? "" : ` (${Math.round(confidence * 100)}%)`;
}

/** Where the draft "new line" row sits: after this line id, or first when null. `undefined` means no draft. */
type DraftPlace = string | null | undefined;

/**
 * The lines of the song, one row each: when it starts, its text in a field, and how sure
 * the automatic timing was of it. The selected row opens up to show its words (each can be
 * selected and nudged on its own) and the things that can be done to the line.
 */
export function LineList() {
  const controller = useController();
  const editor = controller.editor;
  const lines = useApp((s) => s.editor?.doc.lines ?? NO_LINES);
  const offsetMs = useApp((s) => s.editor?.doc.offsetMs ?? 0);
  const selectedLineId = useApp((s) => s.editor?.selectedLineId ?? null);
  const selectedWord = useApp((s) => s.editor?.selectedWord ?? null);
  const loopLineId = useApp((s) => s.editor?.loopLineId ?? null);
  const tap = useApp((s) => s.editor?.tap ?? null);
  const focus = useApp((s) => s.editor?.focus ?? null);
  const locked = useApp((s) => !s.editor || s.editor.saving || s.editor.realign !== null);
  const audioReady = useApp(
    (s) => !!s.editor && s.playback.trackId === s.editor.trackId && (s.playback.status === "playing" || s.playback.status === "paused" || s.playback.status === "ended"),
  );

  const listRef = useRef<HTMLOListElement>(null);
  const [draft, setDraft] = useState<DraftPlace>(undefined);

  const rowOf = (lineId: string) => listRef.current?.querySelector<HTMLElement>(`[data-line-id="${CSS.escape(lineId)}"]`) ?? null;

  // The line being sung right now gets a marker, straight in the DOM (no re-render per frame).
  useFrame(() => {
    const list = listRef.current;
    if (!list) return;
    let nowId = "";
    if (audioReady && controller.engine.isLoaded) {
      const located = locateLyric(lines, lyricTime(controller.engine.position(), offsetMs));
      if (located.lineIndex >= 0) nowId = lines[located.lineIndex].id;
    }
    const marked = list.querySelector<HTMLElement>('[data-now="true"]');
    if ((marked?.dataset.lineId ?? "") === nowId) return;
    marked?.removeAttribute("data-now");
    if (nowId) rowOf(nowId)?.setAttribute("data-now", "true");
  });

  // Keep the selected line in view, and during tap-along the line that is next to be tapped.
  const tapNextId = tap ? (lines[tap.lineIndex]?.id ?? null) : null;
  useEffect(() => {
    const id = tapNextId ?? selectedLineId;
    if (id) rowOf(id)?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedLineId, tapNextId]);

  // "Put the keyboard into this line's field" (after a split or a join, or from the E key).
  useEffect(() => {
    if (!focus) return;
    const field = rowOf(focus.lineId)?.querySelector<HTMLInputElement>("input.ed-line__text");
    if (!field) return;
    field.focus();
    const caret = focus.caret === null ? field.value.length : Math.min(focus.caret, field.value.length);
    field.setSelectionRange(caret, caret);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce]);

  const summary = summarizeSureness(lines);
  const toCheck = summary.doubtful + summary.unsure;

  return (
    <section className="ed-lines" aria-label="Lines" data-testid="editor-lines">
      <header className="ed-lines__head">
        <span className="ed-lines__count" data-testid="editor-line-count">
          {lines.length} {lines.length === 1 ? "line" : "lines"}
        </span>
        {toCheck > 0 ? (
          <>
            <span className="ed-lines__summary" data-testid="editor-sureness" data-doubtful={summary.doubtful} data-unsure={summary.unsure}>
              The automatic timing was
              {summary.doubtful > 0 ? (
                <>
                  {" "}
                  <span className="ed-key ed-key--doubtful">very unsure</span> of {summary.doubtful}
                </>
              ) : null}
              {summary.doubtful > 0 && summary.unsure > 0 ? " and" : ""}
              {summary.unsure > 0 ? (
                <>
                  {" "}
                  <span className="ed-key ed-key--unsure">unsure</span> of {summary.unsure}
                </>
              ) : null}
            </span>
            <button type="button" className="btn btn--small" onClick={() => editor.selectNextToReview(1)} title="Jump to the next line to check (U)" data-testid="editor-next-unsure">
              Next to check
            </button>
          </>
        ) : (
          <span className="ed-lines__summary">Click a line to change its words. The keys on the right move it in time.</span>
        )}
        <button type="button" className="btn btn--small btn--quiet" onClick={() => setDraft(null)} disabled={locked} data-testid="editor-add-first">
          <Icon name="plus" /> Line at the top
        </button>
      </header>

      <ol className="ed-list" ref={listRef} data-testid="editor-list">
        {draft === null ? <DraftRow onDone={() => setDraft(undefined)} afterLineId={null} /> : null}
        {lines.map((line, index) => (
          <LineRows
            key={line.id}
            line={line}
            index={index}
            last={index === lines.length - 1}
            selected={line.id === selectedLineId}
            selectedWord={line.id === selectedLineId ? selectedWord : null}
            looping={line.id === loopLineId}
            tapNext={line.id === tapNextId}
            tapWord={line.id === tapNextId && tap?.mode === "word" ? tap.wordIndex : null}
            locked={locked}
            audioReady={audioReady}
            draftBelow={draft === line.id}
            onDraft={setDraft}
          />
        ))}
      </ol>
    </section>
  );
}

interface LineRowProps {
  line: Line;
  index: number;
  last: boolean;
  selected: boolean;
  selectedWord: number | null;
  looping: boolean;
  /** Tap-along is waiting for this line. */
  tapNext: boolean;
  /** Tap-along by word is waiting for this word of the line. */
  tapWord: number | null;
  locked: boolean;
  audioReady: boolean;
  draftBelow: boolean;
  onDraft: (place: DraftPlace) => void;
}

/** A line's row, plus the draft row under it while a new line is being typed there. */
const LineRows = memo(function LineRows(props: LineRowProps) {
  return (
    <>
      <LineRow {...props} />
      {props.draftBelow ? <DraftRow onDone={() => props.onDraft(undefined)} afterLineId={props.line.id} /> : null}
    </>
  );
});

function LineRow({ line, index, last, selected, selectedWord, looping, tapNext, tapWord, locked, audioReady, onDraft }: LineRowProps) {
  const controller = useController();
  const editor = controller.editor;
  const [value, setValue] = useState(line.text);
  const [shownText, setShownText] = useState(line.text);
  /** Where the caret last was in the field, for "split here" (a click on that button takes the focus away first). */
  const [caret, setCaret] = useState<number | null>(null);
  const reverting = useRef(false);

  // Undo, a split, a join: when the line's text changes underneath, the field follows. This is
  // done while rendering (not in an effect) so the field never holds the old text for a moment:
  // a split moves the keyboard to the new line straight away, and the field that loses it
  // must not "confirm" words it no longer has.
  if (shownText !== line.text) {
    setShownText(line.text);
    setValue(line.text);
  }

  const commit = (text: string) => {
    const typed = tokenize(text).join(" ");
    if (typed === "" || typed === line.text) setValue(line.text);
    else editor.setLineText(line.id, typed);
  };

  const level = lineSureness(line);
  const confidence = lineConfidence(line);
  const placeholder = isPlaceholder(line);
  const canSplit = caret !== null && caret > 0 && caret < value.length;

  return (
    <li
      className="ed-line"
      data-testid="editor-line"
      data-line-id={line.id}
      data-index={index}
      data-selected={selected}
      data-sureness={placeholder ? "placeholder" : level}
      data-tap-next={tapNext}
      data-looping={looping}
      data-start={line.start}
      data-end={line.end}
      onClick={() => {
        if (!selected) editor.select(line.id);
      }}
    >
      <span className="ed-line__no tabular">{index + 1}</span>
      <button
        type="button"
        className="ed-line__time tabular"
        onClick={() => editor.playFromLine(line.id)}
        disabled={!audioReady}
        title="Play from this line"
        data-testid="line-time"
      >
        {formatTimeFine(line.start)}
      </button>

      <div className="ed-line__main">
        <input
          className="ed-line__text"
          type="text"
          value={value}
          disabled={locked}
          spellCheck={false}
          autoComplete="off"
          aria-label={`Line ${index + 1}`}
          data-testid="line-text"
          data-line-text={line.text}
          onChange={(event) => setValue(event.currentTarget.value)}
          onFocus={() => editor.select(line.id)}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onBlur={(event) => {
            setCaret(event.currentTarget.selectionStart);
            if (reverting.current) {
              reverting.current = false;
              setValue(line.text);
            } else {
              commit(event.currentTarget.value);
            }
          }}
          onKeyDown={(event) => {
            const field = event.currentTarget;
            const at = field.selectionStart ?? 0;
            const collapsed = field.selectionStart === field.selectionEnd;
            if (event.key === "Enter") {
              event.preventDefault();
              if (event.ctrlKey || event.metaKey) {
                editor.splitLine(line.id, field.value, at);
              } else {
                field.blur(); // commits
              }
            } else if (event.key === "Escape") {
              event.preventDefault();
              reverting.current = true;
              field.blur();
            } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault();
              commit(field.value);
              editor.focusRelative(line.id, event.key === "ArrowUp" ? -1 : 1, at);
            } else if (event.key === "Backspace" && collapsed && at === 0 && !event.repeat && index > 0) {
              event.preventDefault();
              editor.joinWithPrevious(line.id, field.value);
            } else if (event.key === "Delete" && collapsed && at === field.value.length && !event.repeat && !last) {
              event.preventDefault();
              editor.joinWithNext(line.id, field.value);
            }
          }}
        />

        {selected ? (
          <div className="ed-words" data-testid="line-words">
            {line.words.map((word, i) => (
              <button
                key={i}
                type="button"
                className="ed-word"
                data-level={sureness(word.confidence)}
                data-tap-next={tapWord === i}
                aria-pressed={selectedWord === i}
                title={`${SURENESS_WORDS[sureness(word.confidence)]}${percent(word.confidence)}. Click to move just this word.`}
                onClick={(event) => {
                  event.stopPropagation();
                  editor.select(line.id, selectedWord === i ? null : i);
                }}
                data-testid="line-word"
                data-start={word.start}
                data-end={word.end}
              >
                <span>{word.text}</span>
                <small className="tabular">{formatTimeFine(word.start)}</small>
              </button>
            ))}
          </div>
        ) : (
          <div className="ed-strip" aria-hidden="true">
            {line.words.map((word, i) => (
              <span key={i} data-level={sureness(word.confidence)} style={{ flexGrow: Math.max(0.05, word.end - word.start) }} />
            ))}
          </div>
        )}
      </div>

      <span className="ed-line__sure" title={placeholder ? "Not timed yet" : `${SURENESS_WORDS[level]}${percent(confidence)}`} data-testid="line-sureness">
        {placeholder ? (
          <span className="ed-pill">not timed</span>
        ) : confidence !== null ? (
          <span className="ed-meter" data-level={level}>
            <span style={{ width: `${Math.round(confidence * 100)}%` }} />
          </span>
        ) : null}
      </span>

      {selected ? (
        <div className="ed-line__actions">
          <button type="button" className="icon-btn" onClick={() => editor.playFromLine(line.id)} disabled={!audioReady} aria-label="Play from this line" title="Play from this line (Enter)" data-testid="line-play">
            <Icon name="play" />
          </button>
          <button
            type="button"
            className={`icon-btn${looping ? " icon-btn--active" : ""}`}
            onClick={() => editor.toggleLoop(line.id)}
            disabled={!audioReady}
            aria-pressed={looping}
            aria-label="Play this line round and round"
            title="Play this line round and round (L)"
            data-testid="line-loop"
          >
            <Icon name="loop" />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => editor.splitLine(line.id, value, caret ?? 0)}
            disabled={locked || !canSplit}
            aria-label="Split the line where the cursor is"
            title={canSplit ? "Split the line where the cursor is (Ctrl+Enter)" : "Click in the text where the line should be split, then press this (or Ctrl+Enter)"}
            data-testid="line-split"
          >
            <Icon name="split" />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => editor.joinWithNext(line.id, value)}
            disabled={locked || last}
            aria-label="Join with the line below"
            title="Join with the line below (Delete at the end of the text)"
            data-testid="line-join"
          >
            <Icon name="join" />
          </button>
          <button type="button" className="icon-btn" onClick={() => onDraft(line.id)} disabled={locked} aria-label="Add a line below" title="Add a line below" data-testid="line-add">
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--danger"
            onClick={() => editor.deleteLine(line.id)}
            disabled={locked}
            aria-label="Delete this line"
            title="Delete this line (Delete). Undo brings it back."
            data-testid="line-delete"
          >
            <Icon name="trash" />
          </button>
        </div>
      ) : null}
    </li>
  );
}

/** A row that is not a line yet: the field for typing a new one. Enter adds it, Escape or leaving it empty does not. */
function DraftRow({ afterLineId, onDone }: { afterLineId: string | null; onDone: () => void }) {
  const controller = useController();
  const [value, setValue] = useState("");
  const finished = useRef(false);
  const finish = (text: string | null) => {
    if (finished.current) return;
    finished.current = true;
    if (text !== null && text.trim() !== "") controller.editor.insertLineAfter(afterLineId, text);
    onDone();
  };
  return (
    <li className="ed-line ed-line--draft" data-testid="editor-draft-line">
      <span className="ed-line__no">+</span>
      <span className="ed-line__time" />
      <div className="ed-line__main">
        <input
          className="ed-line__text"
          type="text"
          value={value}
          autoFocus
          spellCheck={false}
          autoComplete="off"
          placeholder="Type the new line, then press Enter"
          aria-label="New line"
          data-testid="draft-text"
          onChange={(event) => setValue(event.currentTarget.value)}
          onBlur={(event) => finish(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              finish(event.currentTarget.value);
            } else if (event.key === "Escape") {
              event.preventDefault();
              finish(null);
            }
          }}
        />
      </div>
    </li>
  );
}
