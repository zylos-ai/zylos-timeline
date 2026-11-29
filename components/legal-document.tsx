import fs from "fs";
import path from "path";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link } from "@/lib/i18n/navigation";
import { ArrowLeft } from "lucide-react";

// Same classes the hand-written legal pages used before they moved to markdown.
const components: Components = {
  h1: ({ children }) => (
    <h1 className="text-4xl font-bold mb-2 text-foreground">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="text-2xl font-semibold text-primary mb-4">{children}</h2>
  ),
  p: ({ children }) => (
    <p className="text-muted-foreground leading-relaxed">{children}</p>
  ),
  ul: ({ children }) => (
    <ul className="list-disc list-inside text-muted-foreground space-y-2 ml-4">
      {children}
    </ul>
  ),
  a: ({ href, children }) => {
    const external = href?.startsWith("http");
    return (
      <a
        href={href}
        className="text-primary hover:underline"
        {...(external
          ? { target: "_blank", rel: "noopener noreferrer" }
          : {})}
      >
        {children}
      </a>
    );
  },
};

// Renders content/legal/<name>.<en|zh>.md as a legal page.
export function LegalDocument({
  name,
  locale,
}: {
  name: string;
  locale: string;
}) {
  const zh = locale === "zh";
  const content = fs.readFileSync(
    path.join(process.cwd(), "content", "legal", `${name}.${zh ? "zh" : "en"}.md`),
    "utf8",
  );
  return (
    <main
      lang={zh ? "zh-CN" : "en"}
      className="min-h-screen bg-background text-foreground"
    >
      <div className="container mx-auto px-4 pt-24 pb-12 max-w-3xl">
        <Link
          href="/"
          className="inline-flex items-center text-muted-foreground hover:text-primary transition-colors mb-8"
        >
          <ArrowLeft className="w-4 h-4 mr-2" />
          {zh ? "返回首页" : "Back to Home"}
        </Link>

        {/* The paragraph right after the title is the "Last updated" line. */}
        <div className="site-prose dark:site-prose-invert max-w-none [overflow-wrap:anywhere] [&>h1]:mt-0 [&>h1+p]:mt-0 [&>h1+p]:mb-8">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
            {content}
          </ReactMarkdown>
        </div>

        <footer className="mt-16 pt-8 border-t border-border text-center text-muted-foreground text-sm">
          <p>&copy; 2026 Zylos AI</p>
        </footer>
      </div>
    </main>
  );
}
