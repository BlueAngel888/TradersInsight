"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/copytrade", label: "Copytrade" },
  { href: "/analiza", label: "Analiză" },
  { href: "/mt5", label: "MT5" },
];

export function Nav() {
  const path = usePathname();
  return (
    <header className="top">
      <div className="inner">
        <Link href="/copytrade" className="brand">
          Traders<span>Insight</span>
        </Link>
        <nav className="nav">
          {LINKS.map((l) => (
            <Link key={l.href} href={l.href} className={path.startsWith(l.href) ? "on" : ""}>
              {l.label}
            </Link>
          ))}
        </nav>
        <form method="post" action="/api/ui/logout">
          <button>Ieși</button>
        </form>
      </div>
    </header>
  );
}
