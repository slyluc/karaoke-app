/**
 * Why a `getUserMedia` call failed, reduced to the few cases a singer can act on.
 */

export type CaptureErrorKind =
  /** The person (or the browser's saved setting) refused the microphone. */
  | "denied"
  /** The phone reports no microphone at all. */
  | "missing"
  /** The microphone exists but could not be opened: usually a call or another app has it. */
  | "busy"
  /** This browser has no way to capture audio. */
  | "unsupported"
  /** The page is not a secure context, so the browser hides the microphone. */
  | "insecure"
  /** Anything else. */
  | "failed";

export function classifyCaptureError(error: unknown, context: { secure: boolean }): CaptureErrorKind {
  const name = typeof error === "object" && error !== null && "name" in error ? String((error as { name: unknown }).name) : "";
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return context.secure ? "denied" : "insecure";
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
    case "ConstraintNotSatisfiedError":
      return "missing";
    case "NotReadableError":
    case "TrackStartError":
      return "busy";
    case "TypeError":
    case "NotSupportedError":
      return context.secure ? "unsupported" : "insecure";
    default:
      return "failed";
  }
}
