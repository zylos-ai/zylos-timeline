import { source } from '@/lib/source';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import type { ReactNode } from 'react';

export default async function Layout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;

  return (
    <DocsLayout
      tree={source.getPageTree(locale)}
      // The site navbar sits above; on phones Fumadocs' own bar (hidden from md up)
      // is the only way to reach docs search and the page tree.
      nav={{ title: locale === "zh" ? "文档" : "Documentation", url: locale === "zh" ? "/zh/docs" : "/docs" }}
      themeSwitch={{ enabled: false }}
      // Language switching lives in the site navbar; Fumadocs' own select would link
      // English to a duplicate /en/... path instead of /docs.
      i18n={false}
      links={[]}
      sidebar={{
        defaultOpenLevel: 1,
      }}
    >
      {children}
    </DocsLayout>
  );
}
