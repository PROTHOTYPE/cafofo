import { memo, useEffect, useState } from "react";

export function formatElapsedTime(startedAtMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(rem)}` : `${pad(mins)}:${pad(rem)}`;
}

/**
 * Isolated timer component so elapsed game duration updates NEVER re-render
 * the parent 1,000-line MembersPresencePanel or ProfileCardPreview trees.
 */
export const ElapsedGameTimer = memo(function ElapsedGameTimer({
  startedAtMs,
  className,
  prefix = "",
}: {
  startedAtMs: number;
  className?: string;
  prefix?: string;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [startedAtMs]);

  return (
    <span className={className}>
      {prefix}
      {formatElapsedTime(startedAtMs, nowMs)}
    </span>
  );
});
