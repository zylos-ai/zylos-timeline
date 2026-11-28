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
                    <header className="mb-10 pb-10 border-b border-white/5">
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

                    <div className="prose dark:prose-invert prose-lg [overflow-wrap:anywhere] prose-pre:[overflow-wrap:normal] prose-table:[overflow-wrap:normal] [.light_&]:text-foreground [.light_&]:prose-li:marker:text-muted-foreground max-w-none
                        prose-p:text-foreground/80 prose-p:leading-relaxed
                        prose-headings:text-foreground/90
                        prose-a:text-primary prose-a:no-underline hover:prose-a:underline
                        prose-strong:text-foreground prose-strong:font-semibold
                        prose-code:text-primary/90 prose-code:bg-primary/10 prose-code:px-1 prose-code:py-0.5 prose-code:rounded
                        prose-pre:bg-muted dark:prose-pre:bg-black/50 prose-pre:border prose-pre:border-border dark:prose-pre:border-white/10 prose-pre:p-6 prose-pre:rounded-lg
                        prose-blockquote:border-l-primary/50 prose-blockquote:bg-muted dark:prose-blockquote:bg-white/5 prose-blockquote:py-2 prose-blockquote:pr-4
                        prose-table:border-collapse prose-th:border prose-th:border-border dark:prose-th:border-white/10 prose-th:bg-muted dark:prose-th:bg-white/5 prose-th:px-3 prose-th:py-2 prose-td:border prose-td:border-border dark:prose-td:border-white/10 prose-td:px-3 prose-td:py-2">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                            {report.longDescription || ''}
                        </ReactMarkdown>
                    </div>
                </article>
            </div>
        </main>
    );
}
