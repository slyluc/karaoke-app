import { useEffect } from "react";
import { micStatusLabel } from "../../lib/messages";
import { qrDataUrl } from "../../lib/qr";
import { Dialog } from "../Dialog";
import { Icon } from "../Icon";
import { useApp, useController } from "../context";

/** How phones get in: the two QR codes from the server, the links in plain text, and who is here already. */
export function JoinOverlay({ open, onClose }: { open: boolean; onClose: () => void }) {
  const controller = useController();
  const session = useApp((s) => s.session);
  const sessionError = useApp((s) => s.sessionError);
  const room = useApp((s) => s.room);
  const micStrips = useApp((s) => s.mixer.mics);

  // The join link carries a token that changes when the server restarts: fetch it fresh each time.
  useEffect(() => {
    if (open) void controller.loadSession();
  }, [open, controller]);

  const joinQr = qrDataUrl(session?.joinQrSvg);
  const setupQr = qrDataUrl(session?.setupQrSvg);
  const phones = room?.phones ?? [];

  return (
    <Dialog open={open} onClose={onClose} title="Sing with your phone" size="wide" testId="join-overlay">
      {sessionError ? (
        <div className="form-error" role="alert" data-testid="join-error">
          <Icon name="alert" />
          <div>
            <strong>The join codes couldn't be loaded.</strong>
            <div>{sessionError}</div>
          </div>
        </div>
      ) : null}

      <div className="join">
        <section className="join__step" aria-labelledby="join-step-2">
          <div className="join__qr" data-testid="join-qr">
            {joinQr ? <img src={joinQr} alt="QR code to join the karaoke" /> : <span className="join__qr-wait" />}
          </div>
          <div className="join__text">
            <h3 id="join-step-2">Join</h3>
            <p>Point the phone's camera at this code. The phone has to be on the same Wi-Fi as this computer.</p>
            {session ? (
              <p className="join__link" data-testid="join-url">
                {session.joinUrl}
              </p>
            ) : null}
          </div>
        </section>

        <section className="join__step join__step--minor" aria-labelledby="join-step-1">
          <div className="join__qr join__qr--small" data-testid="setup-qr">
            {setupQr ? <img src={setupQr} alt="QR code for the one-time phone setup" /> : <span className="join__qr-wait" />}
          </div>
          <div className="join__text">
            <h3 id="join-step-1">First time with this phone?</h3>
            <p>Scan this one first. It walks through a one-time setup so the phone is allowed to use its microphone here.</p>
            {session ? (
              <p className="join__link" data-testid="setup-url">
                {session.setupUrl}
              </p>
            ) : null}
          </div>
        </section>
      </div>

      <section className="join__phones" aria-labelledby="join-phones">
        <h3 id="join-phones">
          In the room <span className="tabular">({phones.length})</span>
        </h3>
        {phones.length === 0 ? (
          <p className="panel__empty" data-testid="join-nobody">
            Nobody yet. The first phone to scan the code shows up here.
          </p>
        ) : (
          <ul className="phone-list" data-testid="phone-list">
            {phones.map((phone) => (
              <li key={phone.clientId} className="phone" data-testid="phone-row" data-client-id={phone.clientId} data-mic={phone.mic}>
                <span className="mic__dot" style={{ background: phone.color }} aria-hidden="true" />
                <span className="phone__name">{phone.name}</span>
                <span className="phone__status">
                  {micStrips[phone.clientId]?.muted && phone.mic === "live" ? "Muted here" : micStatusLabel(phone.mic, phone.muted)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {room ? (
          <p className="field__hint">
            Up to {room.maxMics} phones can be microphones at once. Any number can join as remote controls.
          </p>
        ) : null}
      </section>
    </Dialog>
  );
}
