"use client";

import { ArrowRight, Copy, Check, Github } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Link } from "@/lib/i18n/navigation";
import { cn } from "@/lib/utils";
import { arrowShift, btnPrimary, btnSecondary, wrap } from "./styles";
import { EASE_OUT } from "./motion";

const INSTALL_COMMAND = "curl -fsSL https://raw.githubusercontent.com/zylos-ai/zylos-core/main/scripts/install.sh | bash";

async function copyText(text: string): Promise<boolean> {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to execCommand fallback (e.g. non-HTTPS LAN preview).
        }
    }
    if (typeof document === "undefined") return false;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
        ok = document.execCommand("copy");
    } catch {
        ok = false;
    }
    document.body.removeChild(area);
    return ok;
}

export function LandingHero() {
    const t = useTranslations("Hero");
    const locale = useLocale() === "zh" ? "zh" : "en";
    const reduced = useReducedMotion();
    const [copied, setCopied] = useState(false);
    const timerRef = useRef<number | null>(null);

    useEffect(() => {
        return () => {
            if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        };
    }, []);

    const handleCopy = async () => {
        const ok = await copyText(INSTALL_COMMAND);
        if (!ok) return;
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
            setCopied(false);
            timerRef.current = null;
        }, 2000);
    };

    const enter = (delay: number, y = 8) =>
        reduced
            ? {}
            : {
                  initial: { opacity: 0, y },
                  animate: { opacity: 1, y: 0 },
                  transition: { duration: 0.36, delay, ease: EASE_OUT },
              };

    return (
        <header className="pt-[128px] pb-10 text-center md:pt-[156px] md:pb-14">
            <div className={wrap}>
                <motion.div {...enter(0, 6)}>
                    <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-[13px] text-muted-foreground">
                        <span className="relative flex h-[7px] w-[7px]">
                            <span className="absolute inline-flex h-full w-full rounded-full bg-ok opacity-60 motion-safe:animate-ping" />
                            <span className="relative inline-flex h-[7px] w-[7px] rounded-full bg-ok" />
                        </span>
                        {t("badge")}
                    </span>
                </motion.div>

                <motion.h1
                    {...enter(0.05)}
                    className="mt-[22px] mb-5 text-[40px] font-bold leading-[1.04] tracking-[-0.035em] sm:text-[56px] md:text-[76px]"
                >
                    {t("title")}{" "}
                    <span className="inline-block whitespace-nowrap text-primary">{t("titleHighlight")}</span>
                </motion.h1>

                <motion.p
                    {...enter(0.1)}
                    className="mx-auto max-w-[680px] text-[17px] leading-relaxed text-muted-foreground md:text-[19px]"
                >
                    {t.rich("description", {
                        highlight: (chunks) => <b className="font-semibold text-foreground">{chunks}</b>,
                    })}
                </motion.p>

                <motion.div
                    {...enter(0.15)}
                    className="mx-auto mt-9 flex max-w-[640px] items-center gap-2 rounded-xl border border-border bg-card py-1.5 pr-1.5 pl-4 text-left shadow-card transition-colors duration-150 focus-within:border-primary/50"
                >
                    <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-sm text-foreground [scrollbar-width:none]">
                        <span className="mr-2.5 text-subtle-foreground select-none">$</span>
                        {INSTALL_COMMAND}
                    </code>
                    <button
                        type="button"
                        onClick={handleCopy}
                        aria-label={copied ? t("copied") : t("copy")}
                        title={copied ? t("copied") : t("copy")}
                        className={cn(
                            "grid h-9 w-9 shrink-0 cursor-pointer place-items-center rounded-lg border transition-colors duration-150 active:scale-[0.95] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring",
                            copied
                                ? "border-ok/40 bg-ok/10 text-ok"
                                : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
                        )}
                    >
                        <AnimatePresence mode="wait" initial={false}>
                            {copied ? (
                                <motion.span
                                    key="check"
                                    initial={reduced ? false : { opacity: 0, scale: 0.7 }}
                                    animate={{ opacity: 1, scale: 1 }}
                                    exit={reduced ? undefined : { opacity: 0, scale: 0.7 }}
                                    transition={{ duration: reduced ? 0 : 0.14, ease: EASE_OUT }}
                                    className="grid place-items-center"
                                >
                                    <Check className="h-[18px] w-[18px]" />
                                </motion.span>
                            ) : (
                                <motion.span
                                    key="copy"
                                    initial={reduced ? false : { opacity: 0, scale: 0.7 }}
                                    animate={{ opacity: 1, scale: 1 }}
                                    exit={reduced ? undefined : { opacity: 0, scale: 0.7 }}
                                    transition={{ duration: reduced ? 0 : 0.14, ease: EASE_OUT }}
                                    className="grid place-items-center"
                                >
                                    <Copy className="h-[18px] w-[18px]" />
                                </motion.span>
                            )}
                        </AnimatePresence>
                    </button>
                    <span className="sr-only" aria-live="polite">
                        {copied ? t("copied") : ""}
                    </span>
                </motion.div>

                <motion.div {...enter(0.2)} className="mt-5 flex flex-wrap justify-center gap-3">
                    <Link href="/docs/getting-started/installation" className={btnPrimary}>
                        {t("quickStart")}
                        <ArrowRight className={arrowShift} />
                    </Link>
                    <a href="https://github.com/zylos-ai/zylos-core" target="_blank" rel="noopener noreferrer" className={btnSecondary}>
                        <Github />
                        {t("github")}
                    </a>
                </motion.div>

                <motion.p {...enter(0.24, 6)} className="mt-7 text-sm text-subtle-foreground">
                    {t("runtimes")}
                </motion.p>

                <motion.div {...enter(0.28, 12)}>
                    <DashboardShot locale={locale} label={t("shotLabel")} />
                </motion.div>
            </div>
        </header>
    );
}

// Real Dashboard screenshots, taken on a clean demo instance. One per language and theme.
function DashboardShot({ locale, label }: { locale: "en" | "zh"; label: string }) {
    return (
        <figure className="mx-auto mt-6 max-w-[1040px] overflow-hidden rounded-2xl border border-border bg-card text-left shadow-card md:mt-10">
            <div className="flex h-10 items-center gap-2 border-b border-border bg-muted px-3.5" aria-hidden="true">
                <i className="h-2.5 w-2.5 rounded-full bg-border" />
                <i className="h-2.5 w-2.5 rounded-full bg-border" />
                <i className="h-2.5 w-2.5 rounded-full bg-border" />
                <span className="ml-3 rounded-md border border-border bg-card px-2.5 py-0.5 font-mono text-xs text-subtle-foreground">
                    your-server/dashboard
                </span>
            </div>
            <img
                src={`/home/dashboard-${locale}-light.webp`}
                alt={label}
                width={2560}
                height={1600}
                className="block h-auto w-full dark:hidden"
            />
            <img
                src={`/home/dashboard-${locale}-dark.webp`}
                alt={label}
                width={2560}
                height={1600}
                loading="lazy"
                className="hidden h-auto w-full dark:block"
            />
        </figure>
    );
}
