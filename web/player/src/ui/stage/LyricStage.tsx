import { Fragment, useRef, useState } from "react";
import type { Line } from "@contracts";
import { formatTime } from "../../lib/format";
import { computeLyricView, COUNTDOWN_DOTS, countdownDot, lyricTime, wordFill, type LyricPhase, type LyricView } from "../../lyrics/view";
import { useApp, useController } from "../context";
import { useFrame } from "../hooks";
import { TitleCard } from "./TitleCard";

/** The part of the view that decides which elements exist. Everything else is painted per frame. */
interface Shape {
  phase: LyricPhase;
  mainIndex: number;
  nextIndex: number;
}

const NO_LINES: readonly Line[] = [];
const DOTS = Array.from({ length: COUNTDOWN_DOTS }, (_, i) => COUNTDOWN_DOTS - 1 - i);

interface LyricStageProps {
  /** Lines to show instead of the ones of the track on stage (the lyric editor's working copy). */
  lines?: readonly Line[];
  /** Whole-song offset to use with `lines`. */
  offsetMs?: number;
  /** A smaller copy inside the lyric editor. */
  preview?: boolean;
}

/**
 * The lyrics. React renders which lines are on screen; a requestAnimationFrame loop reads
 * the audio clock and paints the word-by-word wipe, the countdown and the break meter
 * straight into the DOM (a CSS variable per word), so nothing re-renders 60 times a second.
 *
 * The lyric editor shows this very component over its working copy, so what is seen while
 * editing is what the stage will show.
 */
export function LyricStage({ lines: givenLines, offsetMs: givenOffsetMs, preview = false }: LyricStageProps = {}) {
  const controller = useController();
  const track = useApp((s) => s.playback.track);
  const stageOffsetMs = useApp((s) => s.playback.offsetMs);
  const status = useApp((s) => s.playback.status);
  const lines = givenLines ?? track?.lyrics.lines ?? NO_LINES;
  const offsetMs = givenLines ? (givenOffsetMs ?? 0) : stageOffsetMs;

  const [shape, setShape] = useState<Shape>({ phase: lines.length ? "intro" : "none", mainIndex: -1, nextIndex: -1 });
  const shapeRef = useRef(shape);
  const rootRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const dotsRef = useRef<HTMLDivElement>(null);
  const waitRef = useRef<HTMLDivElement>(null);

  const paint = (view: LyricView) => {
    const root = rootRef.current;
    if (root) {
      const count = view.phase === "countdown" ? String(Math.ceil(view.countdownSec)) : "";
      if (root.dataset.countdown !== count) root.dataset.countdown = count;
    }

    // The wipe. Only paint when the DOM already shows the line the view is talking about.
    const main = mainRef.current;
    if (main && Number(main.dataset.lineIndex) === view.mainIndex) {
      const words = main.children;
      for (let i = 0; i < words.length; i++) {
        const word = words[i] as HTMLElement;
        const fill = wordFill(view, i);
        const state = fill >= 1 ? "done" : i === view.wordIndex ? "active" : "todo";
        if (word.dataset.state !== state) word.dataset.state = state;
        const p = `${(fill * 100).toFixed(1)}%`;
        if (word.dataset.p !== p) {
          word.dataset.p = p;
          word.style.setProperty("--p", p);
        }
      }
    }

    const dots = dotsRef.current;
    if (dots && view.phase === "countdown") {
      for (let i = 0; i < dots.children.length; i++) {
        const dot = dots.children[i] as HTMLElement;
        dot.style.setProperty("--life", countdownDot(view.countdownSec, Number(dot.dataset.dot)).toFixed(3));
      }
    }

    const wait = waitRef.current;
    if (wait && (view.phase === "break" || view.phase === "intro")) {
      wait.style.setProperty("--progress", view.waitProgress.toFixed(4));
      const label = formatTime(Math.ceil(view.waitRemainingSec));
      const remaining = wait.querySelector<HTMLElement>("[data-remaining]");
      if (remaining && remaining.textContent !== label) remaining.textContent = label;
    }
  };

  useFrame(() => {
    const engine = controller.engine;
    const position = engine.isLoaded ? engine.position() : 0;
    const view = computeLyricView(lines, lyricTime(position, offsetMs));
    const previous = shapeRef.current;
    if (view.phase !== previous.phase || view.mainIndex !== previous.mainIndex || view.nextIndex !== previous.nextIndex) {
      const next = { phase: view.phase, mainIndex: view.mainIndex, nextIndex: view.nextIndex };
      shapeRef.current = next;
      setShape(next);
    }
    paint(view);
  });

  const mainLine = shape.mainIndex >= 0 ? lines[shape.mainIndex] : undefined;
  // During a break the coming line is previewed in the lower slot.
  const nextLine = shape.nextIndex >= 0 ? lines[shape.nextIndex] : undefined;
  const ended = status === "ended";

  return (
    <div className={`lyrics${preview ? " lyrics--preview" : ""}`} ref={rootRef} data-testid="lyrics" data-phase={shape.phase} aria-live="off">
      <div className="lyrics__main">
        {shape.phase === "none" ? (
          <TitleCard note={ended ? "That's the song. Take a bow." : "This song has no lyrics on screen. Sing it from the heart."} />
        ) : null}
        {shape.phase === "intro" ? <TitleCard /> : null}
        {shape.phase === "outro" ? (
          <div className="outro" data-testid="outro">
            {ended ? <TitleCard note="That's the song. Take a bow." /> : <span className="outro__note">♪</span>}
          </div>
        ) : null}
        {shape.phase === "break" ? (
          <div className="break" ref={waitRef} data-testid="break-indicator" role="status" aria-label="Instrumental break">
            <div className="break__bars" aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
            <div className="break__label">Instrumental</div>
            <div className="break__meter">
              <div className="break__fill" />
            </div>
            <div className="break__remaining tabular">
              Singing again in <span data-remaining>0:00</span>
            </div>
          </div>
        ) : null}

        {mainLine ? (
          <div className="lyrics__line" key={mainLine.id}>
            <div
              className={`countdown${shape.phase === "countdown" ? " countdown--on" : ""}`}
              ref={dotsRef}
              aria-hidden="true"
              data-testid="countdown"
            >
              {DOTS.map((dot) => (
                <span key={dot} data-dot={dot} />
              ))}
            </div>
            <div
              className="lyric-line lyric-line--main"
              ref={mainRef}
              data-testid="lyric-main"
              data-line-id={mainLine.id}
              data-line-index={shape.mainIndex}
            >
              {mainLine.words.length > 0
                ? mainLine.words.map((word, i) => (
                    // The painter owns each word's data-state and --p; React only provides the text.
                    <Fragment key={i}>
                      <span className="lw">{word.text}</span>{" "}
                    </Fragment>
                  ))
                : mainLine.text}
            </div>
          </div>
        ) : null}
      </div>

      <div className="lyrics__next">
        {nextLine ? (
          <div className="lyric-line lyric-line--next" key={nextLine.id} data-testid="lyric-next" data-line-id={nextLine.id}>
            {nextLine.text}
          </div>
        ) : null}
      </div>
    </div>
  );
}
