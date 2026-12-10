"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/** Re-renders the server page every `seconds` while the tab is visible. */
export function AutoRefresh({ seconds, updatedAt }: { seconds: number; updatedAt: string }) {
  const router = useRouter();
  const [time, setTime] = useState("");
  useEffect(() => {
    setTime(new Date(updatedAt).toLocaleTimeString("ro-RO", { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  }, [updatedAt]);
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, seconds * 1000);
    const onShow = () => document.visibilityState === "visible" && router.refresh();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [router, seconds]);
  return (
    <span className="muted small">
      Actualizat {time} · se reîmprospătează la {seconds} s
    </span>
  );
}
