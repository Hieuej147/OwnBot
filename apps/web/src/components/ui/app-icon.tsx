import { useState, type ReactElement } from "react";

export function AppIcon({ logo, className, fallback }: { logo: string | null; className: string; fallback: ReactElement }) {
  const [failed, setFailed] = useState<string>();
  if (!logo || failed === logo) return fallback;
  return <img src={logo} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
    className={className} onError={() => setFailed(logo)} />;
}
