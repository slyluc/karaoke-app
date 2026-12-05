import { qrDataUrl } from "../../lib/qr";
import { useApp } from "../context";

/** The join code, always in view next to the song list, so guests can get in without asking. */
export function JoinCard({ onOpen }: { onOpen: () => void }) {
  const session = useApp((s) => s.session);
  const phones = useApp((s) => s.room?.phones.length ?? 0);
  const qr = qrDataUrl(session?.joinQrSvg);
  return (
    <button type="button" className="joincard" onClick={onOpen} data-testid="join-card">
      <span className="joincard__qr">{qr ? <img src={qr} alt="" /> : null}</span>
      <span className="joincard__text">
        <span className="joincard__title">Sing with your phone</span>
        <span className="joincard__hint">
          Scan to join. {phones === 0 ? "Nobody is in yet." : phones === 1 ? "One phone is in." : `${phones} phones are in.`}
        </span>
      </span>
    </button>
  );
}
