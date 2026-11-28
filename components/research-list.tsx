"use client";

import React, { useEffect, useRef, useState } from 'react';
import { contentLang } from '@/lib/content-lang';
import { useTranslations } from 'next-intl';
import { motion } from 'framer-motion';
import { ContentItem } from '@/lib/posts';
import { ArrowRight, Search, FileText } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Link } from '@/lib/i18n/navigation';

interface ResearchListProps {
    reports: ContentItem[];
}

const PAGE_SIZE = 30;

export function ResearchList({ reports }: ResearchListProps) {
    const t = useTranslations("Research");
    const [searchQuery, setSearchQuery] = useState("");
    const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
    const listRef = useRef<HTMLDivElement>(null);
    // Index of the first note revealed by "Show more"; focus moves there so
    // keyboard users continue into the new results.
    const focusIndex = useRef<number | null>(null);

    useEffect(() => {
        if (focusIndex.current === null) return;
        const links = listRef.current?.querySelectorAll<HTMLAnchorElement>('a[href]');
        links?.[focusIndex.current]?.focus();
        focusIndex.current = null;
    }, [visibleCount]);

    // Filter reports by search query
    const filteredReports = reports.filter(report => {
        return report.title?.toLowerCase().includes(searchQuery.toLowerCase()) ||
            report.description?.toLowerCase().includes(searchQuery.toLowerCase());
    });
    const shownReports = filteredReports.slice(0, visibleCount);

    return (
        <div className="space-y-6">
            {/* Search Section */}
            <div className="pb-6 border-b border-white/5">
                <div className="relative w-full md:w-96">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <Input
                        placeholder={t("searchPlaceholder")}
                        value={searchQuery}
                        onChange={(e) => {
                            setSearchQuery(e.target.value);
                            setVisibleCount(PAGE_SIZE);
                        }}
                        className="pl-9 bg-white/5 border-white/10 text-foreground placeholder:text-muted-foreground/50 focus:border-primary/50"
                    />
                </div>
            </div>

            {filteredReports.length === 0 ? (
                <div className="text-center py-20 text-muted-foreground">
                    {t("noResults")}
                </div>
            ) : (
                <div ref={listRef} className="grid grid-cols-1 gap-2">
                    {shownReports.map((report, index) => (
                        <motion.div
                            key={report.date + index}
                            initial={{ opacity: 0, x: -10 }}
                            animate={{ opacity: 1, x: 0 }}
                            transition={{ duration: 0.2, delay: (index % PAGE_SIZE) * 0.02 }}
                        >
                            <Link href={`/research/${report.slug}`}>
                                <div className="group flex flex-col md:flex-row md:items-center gap-4 p-4 rounded-xl hover:bg-white/5 border border-transparent hover:border-white/5 transition-all cursor-pointer">
                                    {/* Date & Icon */}
                                    <div className="flex items-center gap-3 w-32 shrink-0">
                                        <div className="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center text-primary shrink-0">
                                            <FileText className="w-5 h-5" />
                                        </div>
                                        <span className="text-sm font-mono text-muted-foreground whitespace-nowrap">{report.date}</span>
                                    </div>

                                    {/* Title & Desc */}
                                    <div className="flex-1 min-w-0" lang={contentLang(report.title, report.description)}>
                                        <h3 className="text-lg font-semibold text-foreground group-hover:text-primary transition-colors">
                                            {report.title}
                                        </h3>
                                        <p className="text-sm text-muted-foreground line-clamp-2 md:truncate opacity-70 group-hover:opacity-100 transition-opacity">
                                            {report.description}
                                        </p>
                                    </div>

                                    {/* Arrow */}
                                    <div className="shrink-0 pl-2 hidden md:block">
                                        <ArrowRight className="w-4 h-4 text-muted-foreground group-hover:text-primary group-hover:translate-x-1 transition-all" />
                                    </div>
                                </div>
                            </Link>
                        </motion.div>
                    ))}
                </div>
            )}

            {filteredReports.length > 0 && (
                <div className="flex flex-col items-center gap-3 pt-4">
                    <span className="text-sm text-muted-foreground">
                        {t("count", { shown: shownReports.length, total: filteredReports.length })}
                    </span>
                    {shownReports.length < filteredReports.length && (
                        <button
                            type="button"
                            onClick={() => {
                                focusIndex.current = shownReports.length;
                                setVisibleCount((n) => n + PAGE_SIZE);
                            }}
                            className="px-4 py-2 rounded-lg border border-white/10 bg-white/5 text-sm text-foreground hover:border-primary/50 hover:text-primary transition-colors"
                        >
                            {t("loadMore")}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}

