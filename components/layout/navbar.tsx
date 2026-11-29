"use client";

import { useState } from "react";
import { usePathname as useNextPathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { Github, Menu, X, Twitter } from "lucide-react";
import { useTranslations } from "next-intl";
import { ThemeSwitch } from "fumadocs-ui/layouts/shared/slots/theme-switch";
import { Link } from "@/lib/i18n/navigation";
import { LocaleSwitcher } from "@/components/locale-switcher";
import { routing } from "@/lib/i18n/routing";
import { btnPrimary } from "@/components/landing/styles";

export function Navbar({ showLocaleSwitcher = true }: { showLocaleSwitcher?: boolean } = {}) {
    const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
    const pathname = useNextPathname();
    const t = useTranslations("Nav");

    const navLinks = [
        { name: t("docs"), href: "/docs" },
        { name: t("research"), href: "/research" },
        { name: t("channels"), href: "/docs/channels" },
    ] as const;

    // Strip the locale prefix before comparing with nav links.
    const localePattern = new RegExp(`^/(${routing.locales.join("|")})(/|$)`);
    const cleanPath = pathname.replace(localePattern, "/") || "/";
    const isActive = (href: string) => {
        if (href === "/docs") return cleanPath.startsWith("/docs") && !cleanPath.startsWith("/docs/channels");
        return cleanPath === href || cleanPath.startsWith(`${href}/`);
    };

    const close = () => setMobileMenuOpen(false);

    return (
        <header className="fixed top-0 left-0 right-0 z-50 border-b border-border bg-background/80 backdrop-blur-md">
            <div className="mx-auto flex h-16 max-w-[1120px] items-center gap-7 px-6">
                <Link href="/" className="flex items-center gap-2.5 font-semibold tracking-tight" onClick={close}>
                    <img src="/zylos-logo.png" alt="" className="h-7 w-7 object-contain" />
                    <span className="text-[17px]">Zylos</span>
                </Link>

                <nav className="hidden md:flex items-center gap-6 text-sm">
                    {navLinks.map((link) => (
                        <Link
                            key={link.href}
                            href={link.href}
                            aria-current={isActive(link.href) ? "page" : undefined}
                            className={cn(
                                "transition-colors hover:text-foreground",
                                isActive(link.href) ? "text-foreground font-medium" : "text-muted-foreground"
                            )}
                        >
                            {link.name}
                        </Link>
                    ))}
                </nav>

                <div className="ml-auto hidden md:flex items-center gap-3">
                    {showLocaleSwitcher && <LocaleSwitcher />}
                    <ThemeSwitch className="border-border" />
                    <a
                        href="https://github.com/zylos-ai"
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label="GitHub"
                        className="grid h-9 w-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:text-foreground"
                    >
                        <Github className="h-[18px] w-[18px]" />
                    </a>
                    <Link href="/docs/getting-started/installation" className={cn(btnPrimary, "h-9 text-sm")}>
                        {t("getStarted")}
                    </Link>
                </div>

                <div className="ml-auto flex items-center gap-2 md:hidden">
                    <ThemeSwitch className="border-border" />
                    <button
                        className="p-2 text-muted-foreground hover:text-foreground"
                        aria-label={t("menu")}
                        aria-expanded={mobileMenuOpen}
                        onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
                    >
                        {mobileMenuOpen ? <X /> : <Menu />}
                    </button>
                </div>
            </div>

            {mobileMenuOpen && (
                <div className="md:hidden border-t border-border bg-background">
                    <div className="flex flex-col gap-1 p-4">
                        {navLinks.map((link) => (
                            <Link
                                key={link.href}
                                href={link.href}
                                className="rounded-lg px-4 py-3 text-sm font-medium hover:bg-accent"
                                onClick={close}
                            >
                                {link.name}
                            </Link>
                        ))}
                        <Link
                            href="/docs/getting-started/installation"
                            className={cn(btnPrimary, "mt-2 justify-center")}
                            onClick={close}
                        >
                            {t("getStarted")}
                        </Link>
                        <div className="mt-3 flex flex-wrap items-center gap-4 border-t border-border px-4 pt-4 text-sm">
                            {showLocaleSwitcher && <LocaleSwitcher />}
                            <a href="https://github.com/zylos-ai" target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 text-muted-foreground hover:text-foreground">
                                <Github className="h-4 w-4" />
                                GitHub
                            </a>
                            <a href="https://x.com/ZylosAI" target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 text-muted-foreground hover:text-foreground">
                                <Twitter className="h-4 w-4" />
                                X
                            </a>
                            <a href="https://discord.gg/GS2J39EGff" target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-foreground">
                                Discord
                            </a>
                        </div>
                    </div>
                </div>
            )}
        </header>
    );
}
