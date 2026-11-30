"use client";

import { KeyRound, Menu, ShieldCheck, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { ThemeToggle } from "@/components/theme-toggle";

const NAV = [
  { href: "/dashboard", label: "대시보드" },
  { href: "/market", label: "API 마켓" },
  { href: "/architecture", label: "아키텍처" },
  { href: "/roadmap", label: "로드맵" },
];

export function SiteHeader() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  return (
    <header className="sticky top-0 z-40 border-b border-line bg-canvas/80 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-5">
        <Link className="group flex items-center gap-2.5" href="/">
          <span className="relative grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-600 text-white shadow-[0_10px_30px_-12px_rgba(5,150,105,0.8)]">
            <ShieldCheck className="h-5 w-5" />
          </span>
          <span className="flex flex-col leading-tight">
            <span className="text-sm font-semibold tracking-tight">BYOK Router</span>
            <span className="mono text-[10px] uppercase tracking-[0.18em] text-muted">
              key &amp; quota gateway
            </span>
          </span>
        </Link>

        <nav className="hidden items-center gap-1 md:flex">
          {NAV.map((item) => {
            const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                className={`rounded-xl px-3.5 py-2 text-sm transition ${
                  active
                    ? "bg-accent-soft text-accent font-semibold"
                    : "text-muted hover:text-ink hover:bg-panel"
                }`}
                href={item.href}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="flex items-center gap-2">
          <Link
            className="hidden items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 text-xs font-medium text-muted transition hover:text-ink hover:border-accent/40 sm:inline-flex"
            href="/architecture#api"
          >
            <KeyRound className="h-3.5 w-3.5" />
            API 레퍼런스
          </Link>
          <ThemeToggle />
          <button
            aria-label="메뉴"
            className="grid h-9 w-9 place-items-center rounded-xl border border-line bg-panel text-muted md:hidden"
            onClick={() => setOpen((value) => !value)}
            type="button"
          >
            {open ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {open ? (
        <nav className="border-t border-line bg-panel px-5 py-3 md:hidden">
          {NAV.map((item) => (
            <Link
              key={item.href}
              className="block rounded-lg px-3 py-2.5 text-sm text-muted hover:bg-panel-2 hover:text-ink"
              href={item.href}
              onClick={() => setOpen(false)}
            >
              {item.label}
            </Link>
          ))}
        </nav>
      ) : null}
    </header>
  );
}
