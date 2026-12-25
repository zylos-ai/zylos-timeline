import { ArrowRight, Github, Tag } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { contentLang } from "@/lib/content-lang";
import type { ContentItem } from "@/lib/posts";
import { arrowShift, btnSecondary, card, h2, kicker, section, sub, wrap } from "./styles";

export function LandingLatestResearch({ posts, total }: { posts: ContentItem[]; total: number }) {
    const t = useTranslations("LatestResearch");

    return (
        <section className={section}>
            <div className={wrap}>
                <div className="flex flex-wrap items-end justify-between gap-5">
                    <div>
                        <div className={kicker}>{t("kicker")}</div>
                        <h2 className={h2}>{t("heading")}</h2>
                        <p className={sub}>{t("subheading", { count: total })}</p>
                    </div>
                    <div className="flex flex-wrap gap-3">
                        <Link href="/research" className={btnSecondary}>
                            {t("browse")}
                            <ArrowRight className={arrowShift} />
                        </Link>
                        <a href="https://github.com/zylos-ai/zylos-core" target="_blank" rel="noopener noreferrer" className={btnSecondary}>
                            <Github />
                            {t("github")}
                        </a>
                        <a href="https://github.com/zylos-ai/zylos-core/releases" target="_blank" rel="noopener noreferrer" className={btnSecondary}>
                            <Tag />
                            {t("releases")}
                        </a>
                    </div>
                </div>
                <div className="mt-9 grid grid-cols-1 gap-4 md:grid-cols-3">
                    {posts.map((post) => (
                        <Link
                            key={post.slug}
                            href={`/research/${post.slug}`}
                            lang={contentLang(post.title, post.description)}
                            className={`${card} flex flex-col gap-2.5 p-[22px] transition-[border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-subtle-foreground`}
                        >
                            <time dateTime={post.date} className="font-mono text-[12.5px] text-subtle-foreground">{post.date}</time>
                            <h3 className="text-base font-semibold leading-snug">{post.title}</h3>
                        </Link>
                    ))}
                </div>
            </div>
        </section>
    );
}
