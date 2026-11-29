import { ResearchList } from "@/components/research-list";
import { getContent } from "@/lib/posts";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { hasLocale } from "next-intl";
import { routing } from "@/lib/i18n/routing";

export async function generateMetadata({
    params,
}: {
    params: Promise<{ locale: string }>;
}) {
    const { locale } = await params;
    const t = await getTranslations({ locale: locale === "zh" ? "zh" : "en", namespace: "Research" });
    return { title: `${t("title")} | Zylos`, description: t("subtitle") };
}

export default async function ResearchPage({
    params,
}: {
    params: Promise<{ locale: string }>;
}) {
    const { locale } = await params;
    if (hasLocale(routing.locales, locale)) setRequestLocale(locale);
    // Load metadata only for list view (no full content)
    const reports = getContent('research', true);
    const t = await getTranslations("Research");
    const languageNote = t("languageNote");

    return (
        <main className="min-h-screen bg-background text-foreground overflow-x-hidden selection:bg-primary/20 pt-32 px-8 pb-8">
            <div className="max-w-6xl mx-auto">
                <header className="mb-12 flex flex-col md:flex-row md:items-center justify-between gap-6">
                    <div>
                        <h1 className="text-4xl md:text-5xl font-bold text-foreground">
                            {t("title")}
                        </h1>
                        <p className="text-muted-foreground mt-2 max-w-2xl">
                            {t("subtitle")}
                        </p>
                        {languageNote && (
                            <p className="text-sm text-muted-foreground/70 mt-2">{languageNote}</p>
                        )}
                    </div >
                </header >

                <ResearchList reports={reports} />
            </div >
        </main >
    );
}
