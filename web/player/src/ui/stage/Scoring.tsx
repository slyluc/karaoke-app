import type { PhoneInfo } from "@contracts";
import { LATENCY_RANGE } from "../../scoring/clock";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";

const formatPoints = (points: number) => points.toLocaleString("en-US");

/** The running score next to a singer's chip. Re-renders once per line, never per frame. */
export function ScoreBadge({ clientId }: { clientId: string }) {
  const live = useApp((s) => s.scoring.live[clientId]);
  if (!live) return null;
  return (
    <span
      className={`chip__score tabular${live.linePct >= 0.6 ? " chip__score--good" : ""}`}
      title={`Last line ${Math.round(live.linePct * 100)} %${live.streak > 1 ? `, ${live.streak} good lines in a row` : ""}`}
      data-testid="score-badge"
      data-total={live.total}
    >
      {formatPoints(live.total)}
    </span>
  );
}

/**
 * Chips for phones that are scored but have no microphone in the mixer (score-only phones:
 * their audio connection failed, or they only send pitch).
 */
export function ScoreOnlyChips({ phones, micIds }: { phones: PhoneInfo[] | undefined; micIds: string[] }) {
  const live = useApp((s) => s.scoring.live);
  const ids = Object.keys(live).filter((id) => !micIds.includes(id));
  if (ids.length === 0) return null;
  return (
    <>
      {ids.map((id) => {
        const phone = phones?.find((p) => p.clientId === id);
        return (
          <span key={id} className="chip" data-testid="mic-chip" data-client-id={id} data-score-only="true">
            <span className="mic__dot" style={{ background: phone?.color ?? "var(--marigold)" }} aria-hidden="true" />
            <span className="chip__name">{phone?.name ?? "Singer"}</span>
            <ScoreBadge clientId={id} />
          </span>
        );
      })}
    </>
  );
}

/** Said plainly when the song on stage cannot be scored. */
export function NoScoringNote() {
  const reference = useApp((s) => s.scoring.reference);
  const phones = useApp((s) => s.room?.phones.length ?? 0);
  if (phones === 0 || (reference !== "no_pitch" && reference !== "failed")) return null;
  return (
    <span
      className="badge"
      data-testid="no-scoring"
      title={reference === "no_pitch" ? "This song was added without its melody, so singing can't be scored." : "The melody of this song couldn't be loaded."}
    >
      No scores for this song
    </span>
  );
}

/** When a song ends with at least one singer scored: who sang how well. Shown before "up next". */
export function ResultsCard() {
  const controller = useController();
  const results = useApp((s) => s.scoring.results);
  const upNext = useApp((s) => s.upNext !== null);
  const phones = useApp((s) => s.room?.phones);
  const status = useApp((s) => s.playback.status);
  if (!results || upNext || status !== "ended") return null;
  return (
    <div className="results" role="status" data-testid="results-card">
      <div className="upnext__label">Scores</div>
      <div className="results__title">{results.title}</div>
      <ol className="results__list">
        {results.results.map((r) => {
          const phone = phones?.find((p) => p.clientId === r.clientId);
          return (
            <li key={r.clientId} className={`results__row${r.rank === 1 ? " results__row--top" : ""}`} data-testid="results-row" data-client-id={r.clientId} data-rank={r.rank}>
              <span className="results__rank tabular">{r.rank}</span>
              <span className="mic__dot" style={{ background: phone?.color ?? "var(--marigold)" }} aria-hidden="true" />
              <span className="results__name">{r.name}</span>
              <span className="results__acc tabular">{Math.round(r.accuracyPct * 100)} % in tune</span>
              <span className="results__total tabular" data-testid="results-total">
                {formatPoints(r.total)}
              </span>
            </li>
          );
        })}
      </ol>
      <button type="button" className="btn btn--quiet btn--small" onClick={() => controller.scoring.dismissResults()} data-testid="results-close">
        <Icon name="close" /> Close
      </button>
    </div>
  );
}

const TOLERANCES: Array<{ value: number; label: string }> = [
  { value: 0.5, label: "Strict (half a semitone)" },
  { value: 1, label: "Normal (one semitone)" },
  { value: 1.5, label: "Relaxed (one and a half)" },
  { value: 2, label: "Easy (two semitones)" },
];

/** Scoring settings in the mixer sheet. */
export function ScoringSection() {
  const controller = useController();
  const settings = useApp((s) => s.scoring.settings);
  const tolerances = TOLERANCES.some((t) => t.value === settings.toleranceSemitones)
    ? TOLERANCES
    : [...TOLERANCES, { value: settings.toleranceSemitones, label: `${settings.toleranceSemitones} semitones` }];
  return (
    <section className="sheet__section" aria-labelledby="mixer-scoring" data-testid="scoring-section">
      <h3 id="mixer-scoring">Scores</h3>
      <label className="switch">
        <input
          type="checkbox"
          checked={settings.enabled}
          onChange={(event) => controller.scoring.setSettings({ enabled: event.currentTarget.checked })}
          data-testid="scoring-enabled"
        />
        <span className="switch__track" aria-hidden="true" />
        <span className="switch__text">
          <span className="switch__title">Score the singers</span>
          <span className="field__hint">
            {settings.enabled ? "Phones send how each singer is doing; scores show next to their names." : "Off: nothing is scored or shown."}
          </span>
        </span>
      </label>
      {settings.enabled ? (
        <>
          <label className="field">
            <span className="field__label">How close counts as right</span>
            <select
              className="select"
              value={settings.toleranceSemitones}
              onChange={(event) => controller.scoring.setSettings({ toleranceSemitones: Number(event.currentTarget.value) })}
              data-testid="scoring-tolerance"
            >
              {tolerances.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          <div className="fader">
            <div className="fader__head">
              <label htmlFor="scoring-latency" className="fader__label">
                Voice delay
              </label>
              <span className="fader__value tabular">{settings.latencyMs} ms</span>
            </div>
            <input
              id="scoring-latency"
              className="slider"
              type="range"
              min={LATENCY_RANGE.min}
              max={LATENCY_RANGE.max}
              step={10}
              value={settings.latencyMs}
              onChange={(event) => controller.scoring.setSettings({ latencyMs: Number(event.currentTarget.value) })}
              style={{ "--value": `${((settings.latencyMs - LATENCY_RANGE.min) / (LATENCY_RANGE.max - LATENCY_RANGE.min)) * 100}%` } as React.CSSProperties}
              data-testid="scoring-latency"
            />
            <div className="fader__hint">Raise it if good singers score low because their voices arrive late.</div>
          </div>
        </>
      ) : null}
    </section>
  );
}
