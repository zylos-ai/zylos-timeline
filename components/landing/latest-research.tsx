import { ArrowRight } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/lib/i18n/navigation";
import { contentLang } from "@/lib/content-lang";
import type { ContentItem } from "@/lib/posts";
import { btnSecondary, card, h2, kicker, section, sub, wrap } from "./styles";

export function LandingLatestResearch({ posts }: { posts: ContentItem[] }) {
    const t = useTranslations("LatestResearch");

    return (
        <section className={section}>
            <div className={wrap}>
                <div className="flex flex-wrap items-end justify-between gap-5">
                    <div>
                        <div className={kicker}>{t("kicker")}</div>
                        <h2 className={h2}>{t("heading")}</h2>
                        <p className={sub}>{t("subheading")}</p>
                    </div>
                    <Link href="/research" className={btnSecondary}>
                        {t("browse")}
                        <ArrowRight />
                    </Link>
                </div>
                <div className="mt-9 grid grid-cols-1 gap-4 md:grid-cols-3">
                    {posts.map((post) => (
                        <Link
                            key={post.slug}
                            href={`/research/${post.slug}`}
                            lang={contentLang(post.title, post.description)}
                            className={`${card} flex flex-col gap-2.5 p-[22px] transition-colors hover:border-subtle-foreground`}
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
