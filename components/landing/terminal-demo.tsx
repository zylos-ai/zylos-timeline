"use client";

import { useEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { useInView, useReducedMotion } from "framer-motion";
import { cn } from "@/lib/utils";
import { useHydrated } from "./motion";

export type TerminalLine = {
    key: string;
    kind: "cmd" | "info" | "ok" | "done";
    text: string;
};

const lineClass = {
    cmd: "text-white",
    info: "text-[#7fa8ff]",
    ok: "text-[#5fd08f]",
    done: "text-white font-medium",
} as const;

const marker = { cmd: "", info: "ℹ ", ok: "✔ ", done: "" } as const;

const STEP_MS = 135;

export function TerminalDemo({
    lines,
    windowLabel,
    replayLabel,
}: {
    lines: TerminalLine[];
    windowLabel: string;
    replayLabel: string;
}) {
    const containerRef = useRef<HTMLDivElement>(null);
    const hydrated = useHydrated();
    const inView = useInView(containerRef, { once: true, amount: 0.35 });
    const reduced = useReducedMotion();
    const [runId, setRunId] = useState(0);
    // null = static/initial state (all lines readable in SSR/no-JS HTML).
    const [step, setStep] = useState<number | null>(null);

    const animateEnabled = hydrated && !reduced;
    const active = animateEnabled && (inView || runId > 0);

    useEffect(() => {
        if (!active) return;

        let current = 0;
        const timer = window.setInterval(() => {
            current += 1;
            setStep(current);
            if (current >= lines.length) {
                window.clearInterval(timer);
            }
        }, STEP_MS);

        return () => window.clearInterval(timer);
    }, [active, runId, lines.length]);

    const visibleCount = !animateEnabled ? lines.length : (step ?? 0);
    const finished = !animateEnabled || visibleCount >= lines.length;
    const hideReplay = hydrated && Boolean(reduced);
    const replayDisabled = hideReplay || !finished;

    const handleReplay = () => {
        if (replayDisabled) return;
        setStep(0);
        setRunId((n) => n + 1);
    };

    return (
        <div
            ref={containerRef}
            className="min-w-0 overflow-hidden rounded-xl border border-border bg-term shadow-card"
        >
            <div className="flex h-[38px] items-center gap-[7px] border-b border-white/5 px-3.5">
                <i className="h-2.5 w-2.5 rounded-full bg-white/15" aria-hidden="true" />
                <i className="h-2.5 w-2.5 rounded-full bg-white/15" aria-hidden="true" />
                <i className="h-2.5 w-2.5 rounded-full bg-white/15" aria-hidden="true" />
                <em className="ml-auto font-mono text-xs not-italic text-[#7d879a]">{windowLabel}</em>
                <button
                    type="button"
                    onClick={handleReplay}
                    disabled={replayDisabled}
                    aria-label={replayLabel}
                    title={replayLabel}
                    className={cn(
                        "ml-2 grid h-6 w-6 cursor-pointer place-items-center rounded text-[#7d879a] transition-all duration-150 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:cursor-default",
                        hideReplay ? "hidden" : finished ? "opacity-100" : "opacity-0",
                    )}
                >
                    <RotateCcw className="h-3.5 w-3.5" />
                </button>
            </div>
            <pre className="overflow-x-auto px-[22px] py-5 font-mono text-[13.5px] leading-[1.9] text-term-foreground">
                {lines.map(({ key, kind, text }, idx) => {
                    const shown = !animateEnabled || idx < visibleCount;
                    const isCursorLine = animateEnabled && active && !finished && idx === Math.max(0, visibleCount - 1);
                    return (
                        <div
                            key={`${runId}-${key}`}
                            className={cn(
                                "transition-opacity duration-150",
                                kind === "cmd" || kind === "done" ? lineClass[kind] : undefined,
                                shown ? "opacity-100" : "opacity-0 select-none",
                            )}
                        >
                            {kind === "cmd" ? "> " : null}
                            {marker[kind] && <span className={lineClass[kind]}>{marker[kind]}</span>}
                            {text}
                            {isCursorLine && (
                                <span
                                    aria-hidden="true"
                                    className="ml-1 inline-block h-[13px] w-[7px] translate-y-[2px] bg-[#7fa8ff]/80 motion-safe:animate-pulse"
                                />
                            )}
                        </div>
                    );
                })}
            </pre>
        </div>
    );
}
