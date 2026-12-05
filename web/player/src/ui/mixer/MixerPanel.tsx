import type { ReactNode } from "react";
import { Icon } from "../Icon";
import { useApp } from "../context";
import { Fader } from "./Fader";

interface MixerPanelProps {
  open: boolean;
  onClose: () => void;
  /** The "Singers" section (microphones), added below the music faders. */
  voices?: ReactNode;
}

/**
 * The mixer sheet. It is not modal: the lyrics keep running next to it, because the
 * point of moving a fader is hearing what it does.
 */
export function MixerPanel({ open, onClose, voices }: MixerPanelProps) {
  const mixer = useApp((s) => s.mixer);
  const track = useApp((s) => s.playback.track);
  const noBacking = track !== null && track.audio.stems.backing === null;

  return (
    <aside className={`sheet${open ? " sheet--open" : ""}`} aria-label="Mixer" aria-hidden={!open} data-testid="mixer-panel" inert={!open}>
      <header className="sheet__header">
        <h2>Mixer</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close the mixer">
          <Icon name="close" />
        </button>
      </header>

      <div className="sheet__body">
        <section className="sheet__section" aria-labelledby="mixer-music">
          <h3 id="mixer-music">The song</h3>
          <Fader path="stems.instrumental" label="Music" value={mixer.stems.instrumental} />
          <Fader
            path="stems.lead"
            label="Original singer"
            value={mixer.stems.lead}
            color="var(--rose)"
            hint="Leave at zero to sing it yourself. Bring it up a little to follow along."
          />
          <Fader
            path="stems.backing"
            label="Backing singers"
            value={mixer.stems.backing}
            color="var(--teal)"
            disabled={noBacking}
            hint={noBacking ? "This song has no separate backing vocals." : undefined}
          />
        </section>

        {voices}

        <section className="sheet__section" aria-labelledby="mixer-master">
          <h3 id="mixer-master">Everything</h3>
          <Fader path="master" label="Overall volume" value={mixer.master} color="var(--cream)" />
        </section>
      </div>
    </aside>
  );
}
