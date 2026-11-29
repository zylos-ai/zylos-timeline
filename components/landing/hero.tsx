"use client";

import { ArrowRight, Copy, Check, Github } from "lucide-react";
import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { btnPrimary, btnSecondary, wrap } from "./styles";

const INSTALL_COMMAND = "curl -fsSL https://raw.githubusercontent.com/zylos-ai/zylos-core/main/scripts/install.sh | bash";

export function LandingHero() {
    const t = useTranslations("Hero");
    const locale = useLocale() === "zh" ? "zh" : "en";
    const [copied, setCopied] = useState(false);

    const handleCopy = () => {
        navigator.clipboard.writeText(INSTALL_COMMAND);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    return (
        <header className="pt-[128px] pb-10 text-center md:pt-[156px] md:pb-14">
            <div className={wrap}>
                <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-[13px] text-muted-foreground">
                    <span className="h-[7px] w-[7px] rounded-full bg-ok" />
                    {t("badge")}
                </span>

                <h1 className="mt-[22px] mb-5 text-[40px] font-bold leading-[1.04] tracking-[-0.035em] sm:text-[56px] md:text-[76px]">
                    {t("title")}{" "}
                    <span className="inline-block whitespace-nowrap text-primary">{t("titleHighlight")}</span>
                </h1>

                <p className="mx-auto max-w-[680px] text-[17px] leading-relaxed text-muted-foreground md:text-[19px]">
                    {t.rich("description", {
                        highlight: (chunks) => <b className="font-semibold text-foreground">{chunks}</b>,
                    })}
                </p>

                <div className="mx-auto mt-9 flex max-w-[640px] items-center gap-2 rounded-xl border border-border bg-card py-1.5 pr-1.5 pl-4 text-left shadow-card">
                    <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-sm text-foreground [scrollbar-width:none]">
                        <span className="mr-2.5 text-subtle-foreground select-none">$</span>
                        {INSTALL_COMMAND}
                    </code>
                    <button
                        type="button"
                        onClick={handleCopy}
                        aria-label={copied ? t("copied") : t("copy")}
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-transparent text-muted-foreground transition-colors hover:border-border hover:text-foreground"
                    >
                        {copied ? <Check className="h-[18px] w-[18px] text-ok" /> : <Copy className="h-[18px] w-[18px]" />}
                    </button>
                </div>

                <div className="mt-5 flex flex-wrap justify-center gap-3">
                    <Link href="/docs/getting-started/installation" className={btnPrimary}>
                        {t("quickStart")}
                        <ArrowRight />
                    </Link>
                    <a href="https://github.com/zylos-ai/zylos-core" target="_blank" rel="noopener noreferrer" className={btnSecondary}>
                        <Github />
                        {t("github")}
                    </a>
                </div>

                <p className="mt-7 text-sm text-subtle-foreground">{t("runtimes")}</p>

                <DashboardShot locale={locale} label={t("shotLabel")} />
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
