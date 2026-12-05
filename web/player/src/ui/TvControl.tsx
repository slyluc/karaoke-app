import { useEffect, useState } from "react";
import { Dialog } from "./Dialog";
import { useController } from "./context";

type TvAccess = { code: string | null; enabled: boolean; url: string | null; secureUrl: string | null };

/** Only the server computer can issue or revoke a TV link. */
export function TvControl() {
  const controller = useController();
  const [access, setAccess] = useState<TvAccess | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    void fetch("/api/tv").then(async (response) => {
      if (response.ok && live) setAccess(await response.json() as TvAccess);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [open]);

  async function toggle() {
    if (!access) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/tv", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !access.enabled }),
      });
      if (!response.ok) throw new Error("Could not change TV access. Check that the server is running.");
      const next = await response.json() as TvAccess;
      setAccess(next);
      if (!next.enabled && controller.store.get().hubFatal) {
        controller.reconnect();
        setOpen(false);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not change TV access.");
    } finally { setBusy(false); }
  }

  if (!access) return null;
  return <>
    <button type="button" className="btn btn--small" onClick={() => setOpen(true)}>TV screen</button>
    <Dialog open={open} onClose={() => setOpen(false)} title="Play on your TV">
      <p>Keep this PC running. Connect the TV to the same home network.</p>
      <label style={{ display: "flex", gap: "0.75rem", margin: "1rem 0" }}>
        <input type="checkbox" role="switch" checked={access.enabled} disabled={busy} onChange={() => void toggle()} />
        Allow TV to play music and show lyrics
      </label>
      {access.enabled && <>
        <p>Open this address in the TV browser and enter the six-digit code below. You can bookmark the address for next time.</p>
        <p style={{ overflowWrap: "anywhere", userSelect: "all" }}>{access.url}</p>
        <p>Pairing code</p>
        <p aria-label="TV pairing code" style={{ fontSize: "2.5rem", letterSpacing: "0.2em", fontVariantNumeric: "tabular-nums" }}>{access.code}</p>
        <p>Then press Start and Play on the TV. The PC becomes silent when the TV takes over. The current song resumes paused.</p>
        <p>Turning this switch off disconnects the TV and lets you use the PC again. Access also turns off when the server restarts.</p>
        <details><summary>Phone microphones and HTTPS</summary>
          <p>Phones still use their secure join link. Receiving their sound depends on the TV browser supporting WebRTC. If the browser requires HTTPS, use this address after trusting the karaoke certificate through the setup page:</p>
          <p style={{ overflowWrap: "anywhere", userSelect: "all" }}>{access.secureUrl}</p>
          <p>Some TV browsers cannot install certificates or support phone microphones. Music and lyrics can use the regular TV link without installing a certificate.</p>
        </details>
      </>}
      {error && <p role="alert">{error}</p>}
    </Dialog>
  </>;
}
