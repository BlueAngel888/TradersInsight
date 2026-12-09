"use client";

import { useEffect, useState } from "react";

/** Shows an ISO time in the phone's own time zone (server renders UTC). */
export function LocalTime({ iso }: { iso?: string }) {
  const [text, setText] = useState(iso ? iso.slice(5, 16).replace("T", " ") + " UTC" : "–");
  useEffect(() => {
    if (iso) setText(new Date(iso).toLocaleString("ro-RO", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }));
  }, [iso]);
  return <>{text}</>;
}
