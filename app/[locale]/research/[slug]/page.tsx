import { getPostBySlug, getContent } from "@/lib/posts";
import { notFound } from "next/navigation";
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/i18n/navigation";
import { ArrowLeft, CalendarIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { Metadata } from "next";
import { contentLang } from "@/lib/content-lang";

import { getTranslations, setRequestLocale } from "next-intl/server";
import { hasLocale } from "next-intl";
import { routing } from "@/lib/i18n/routing";

interface PageProps {
    params: Promise<{
        locale: string;
        slug: string;
    }>;
}

const BASE_URL = "https://zylos.ai";

// Generate metadata for Twitter Cards and Open Graph
export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
    const { slug } = await params;
    const post = getPostBySlug('research', slug);

    if (!post) {
        return {
            title: "Not Found | Zylos",
        };
    }

    const title = `${post.title} | Zylos Research`;
    const description = post.description || `Research article: ${post.title}`;
    const url = `${BASE_URL}/research/${slug}`;
    const imageUrl = `${BASE_URL}/icon-512.png`; // Default OG image

    return {
        title,
        description,
        openGraph: {
            title,
            description,
            url,
            siteName: "Zylos",
            type: "article",
            publishedTime: post.date,
            images: [
                {
                    url: imageUrl,
                    width: 512,
                    height: 512,
                    alt: post.title,
                },
            ],
        },
        twitter: {
            card: "summary",
            title,
            description,
            images: [imageUrl],
        },
    };
}

// Generate static params for all research articles at build time
export async function generateStaticParams() {
    const posts = getContent('research', true);
    return posts.map((post) => ({
        slug: post.slug,
    }));
}

export default async function ResearchDetailPage({ params }: PageProps) {
    const { locale, slug } = await params;
    if (hasLocale(routing.locales, locale)) setRequestLocale(locale);

    // Pass 'research' as the subdir to exclude timeline logs
    const report = getPostBySlug('research', slug);

    if (!report) {
        notFound();
    }
    const t = await getTranslations("Research");

    return (
        <main className="min-h-screen bg-background text-foreground overflow-x-hidden selection:bg-primary/20 p-8 pt-20">
            <div className="max-w-4xl mx-auto">
                <Link href="/research">
                    <Button variant="ghost" className="pl-0 gap-2 hover:bg-transparent hover:text-primary transition-colors text-muted-foreground mb-8">
                        <ArrowLeft className="w-4 h-4" />
                        {t("back")}
                    </Button>
                </Link>

                <article lang={contentLang(report.title, report.description)}>
                    <header className="mb-10 pb-10 border-b border-border">
                        <div className="flex items-center gap-2 text-primary font-mono text-sm mb-4">
                            <CalendarIcon className="w-4 h-4" />
                            {report.date}
                        </div>

                        <h1 className="text-4xl md:text-5xl font-bold [overflow-wrap:anywhere] text-foreground dark:bg-clip-text dark:text-transparent dark:bg-gradient-to-r dark:from-white dark:to-white/60 mb-6 leading-tight">
                            {report.title}
                        </h1>

                        <div className="flex flex-wrap gap-2">
                            {report.tags?.map((tag) => (
                                <Badge key={tag} variant="outline" className="border-primary/20 text-primary bg-primary/5">
                                    {tag}
                                </Badge>
                            ))}
                        </div>
                    </header>

                    <div className="site-prose dark:site-prose-invert site-prose-lg [overflow-wrap:anywhere] site-prose-pre:[overflow-wrap:normal] site-prose-table:[overflow-wrap:normal] [.light_&]:text-foreground [.light_&]:site-prose-li:marker:text-muted-foreground max-w-none
                        site-prose-p:text-foreground/80 site-prose-p:leading-relaxed
                        site-prose-headings:text-foreground/90
                        site-prose-a:text-primary site-prose-a:no-underline hover:site-prose-a:underline
                        site-prose-strong:text-foreground site-prose-strong:font-semibold
                        site-prose-code:text-primary/90 site-prose-code:bg-primary/10 site-prose-code:px-1 site-prose-code:py-0.5 site-prose-code:rounded
                        site-prose-pre:bg-muted dark:site-prose-pre:bg-black/50 site-prose-pre:border site-prose-pre:border-border dark:site-prose-pre:border-white/10 site-prose-pre:p-6 site-prose-pre:rounded-lg
                        site-prose-blockquote:border-l-primary/50 site-prose-blockquote:bg-muted dark:site-prose-blockquote:bg-white/5 site-prose-blockquote:py-2 site-prose-blockquote:pr-4
                        site-prose-table:border-collapse site-prose-th:border site-prose-th:border-border dark:site-prose-th:border-white/10 site-prose-th:bg-muted dark:site-prose-th:bg-white/5 site-prose-th:px-3 site-prose-th:py-2 site-prose-td:border site-prose-td:border-border dark:site-prose-td:border-white/10 site-prose-td:px-3 site-prose-td:py-2">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                            {report.longDescription || ''}
                        </ReactMarkdown>
                    </div>
                </article>
            </div>
        </main>
    );
}
