import fs from "fs";
import path from "path";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link } from "@/lib/i18n/navigation";
import { ArrowLeft } from "lucide-react";
import { setRequestLocale } from "next-intl/server";
import { hasLocale } from "next-intl";
import { routing } from "@/lib/i18n/routing";
import { legalMetadata } from "@/lib/legal-metadata";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  return legalMetadata.appPrivacy[locale === "zh" ? "zh" : "en"];
}

export default async function AppPrivacyPolicy({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (hasLocale(routing.locales, locale)) setRequestLocale(locale);
  const file = locale === "zh" ? "app-privacy.zh.md" : "app-privacy.en.md";
  const content = fs.readFileSync(
    path.join(process.cwd(), "content", "legal", file),
    "utf8",
  );
  return (
    <main
      lang={locale === "zh" ? "zh-CN" : "en"}
      className="min-h-screen bg-background text-foreground"
    >
      <div className="container mx-auto px-4 pt-24 pb-12 max-w-3xl">
        <Link
          href="/"
          className="inline-flex items-center text-muted-foreground hover:text-primary transition-colors mb-8"
        >
          <ArrowLeft className="w-4 h-4 mr-2" />
          {locale === "zh" ? "返回首页" : "Back to Home"}
        </Link>
        <div className="site-prose dark:site-prose-invert max-w-none [overflow-wrap:anywhere] site-prose-a:text-primary site-prose-headings:text-foreground/90 site-prose-p:text-foreground/80 site-prose-li:text-foreground/80">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
        </div>
      </div>
    </main>
  );
}
