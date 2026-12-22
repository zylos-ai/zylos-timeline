import { Fragment, type ReactNode } from "react";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import { routing } from "@/lib/i18n/routing";
import catalog from "@/public/models.json";

const runtimeNames = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
};
const rateFields = ["input", "output", "cacheRead", "cacheCreation"] as const;

type RuntimeName = keyof typeof runtimeNames;
type Rates = Record<(typeof rateFields)[number], number>;
type Price = Rates & {
  fastModeMultiplier?: number;
  longContext?: Rates & { inputTokenThreshold: number };
};
type Model = {
  id: string;
  displayName: string | null;
  efforts: string[];
  defaultEffort: string | null;
  contextWindow: number | null;
  minRuntimeVersion: string | null;
  deprecated: boolean;
};
type Runtime = {
  models: Model[];
  pricing: Record<string, Price>;
  serviceTiers?: { priority: Record<string, Price> };
  pricingSources: string[];
};
type Translations = Awaited<ReturnType<typeof getTranslations<"ModelCatalog">>>;
type PageProps = { params: Promise<{ locale: string }> };

const runtimes: Record<RuntimeName, Runtime> = catalog.runtimes;

async function getCatalogLocale({ params }: PageProps) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return locale;
}

export async function generateMetadata(props: PageProps) {
  const locale = await getCatalogLocale(props);
  const t = await getTranslations({ locale, namespace: "ModelCatalog" });
  return { title: t("title"), description: t("description") };
}

function Table({
  label,
  headers,
  children,
}: {
  label: string;
  headers: string[];
  children: ReactNode;
}) {
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={0}
      className="overflow-x-auto rounded-lg border border-border focus-visible:outline-2 focus-visible:outline-primary"
    >
      <table className="w-full min-w-max text-sm">
        <thead className="bg-muted/50 text-left text-muted-foreground">
          <tr>
            {headers.map((header) => (
              <th scope="col" key={header} className="px-4 py-3 font-medium">{header}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border [&>tr>*]:px-4 [&>tr>*]:py-3">
          {children}
        </tbody>
      </table>
    </div>
  );
}

function ModelsTable({
  models,
  label,
  t,
  format,
}: {
  models: Model[];
  label: string;
  t: Translations;
  format: Intl.NumberFormat;
}) {
  return (
    <Table label={label} headers={[t("model"), t("id"), t("efforts"), t("context"), t("minVersion")]}>
      {models.map((model) => (
        <tr key={model.id} className={model.deprecated ? "bg-muted/35 text-muted-foreground" : undefined}>
          <th scope="row" className="text-left font-medium">
            {model.displayName ?? model.id}
            {model.deprecated && <span className="mt-1 block text-xs font-normal">{t("deprecated")}</span>}
          </th>
          <td><code className="text-xs">{model.id}</code></td>
          <td>
            <ul className="flex max-w-64 flex-wrap gap-x-3 gap-y-1.5">
              {model.efforts.map((effort, index) => (
                <li key={`${effort}-${index}`}>
                  {effort}
                  {effort === model.defaultEffort && (
                    <span className="ms-1 rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                      {t("defaultEffort")}
                    </span>
                  )}
                </li>
              ))}
              {model.efforts.length === 0 && <li aria-hidden="true">—</li>}
            </ul>
          </td>
          <td className="tabular-nums">{model.contextWindow === null ? t("runtimeContext") : format.format(model.contextWindow)}</td>
          <td>{model.minRuntimeVersion}</td>
        </tr>
      ))}
    </Table>
  );
}

function PricingTable({
  runtime,
  label,
  t,
  format,
}: {
  runtime: Runtime;
  label: string;
  t: Translations;
  format: Intl.NumberFormat;
}) {
  const groups = [
    { label: null, prices: runtime.pricing },
    { label: t("priority"), prices: runtime.serviceTiers?.priority ?? {} },
  ];

  return (
    <Table label={label} headers={[t("priceKey"), ...rateFields.map((field) => t(field))]}>
      {groups.flatMap((group) => Object.entries(group.prices).map(([key, price]) => {
        const { longContext } = price;
        return (
          <Fragment key={`${group.label}-${key}`}>
            <tr>
              <th scope="row" className="text-left font-medium">
                <code className="text-xs">{key}</code>
                {group.label && <span className="ms-2 text-xs text-muted-foreground">{group.label}</span>}
                {price.fastModeMultiplier !== undefined && (
                  <span className="ms-2 text-xs text-muted-foreground">
                    {t("fastMode", { multiplier: format.format(price.fastModeMultiplier) })}
                  </span>
                )}
              </th>
              {rateFields.map((field) => (
                <td key={field} className="tabular-nums">{format.format(price[field])}</td>
              ))}
            </tr>
            {longContext && (
              <tr className="bg-muted/35">
                <th scope="row" className="text-left font-normal">
                  <code className="text-xs">{key}</code>
                  <span className="ms-2 text-xs text-muted-foreground">
                    {[group.label, t("longContext", { threshold: format.format(longContext.inputTokenThreshold) })]
                      .filter(Boolean).join(" · ")}
                  </span>
                </th>
                {rateFields.map((field) => (
                  <td key={field} className="tabular-nums">{format.format(longContext[field])}</td>
                ))}
              </tr>
            )}
          </Fragment>
        );
      }))}
    </Table>
  );
}

export default async function ModelCatalog(props: PageProps) {
  const locale = await getCatalogLocale(props);
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: "ModelCatalog" });
  const format = new Intl.NumberFormat(locale, { maximumSignificantDigits: 21 });

  return (
    <main className="mx-auto w-full max-w-7xl px-4 pt-24 pb-16 sm:px-8">
      <header className="max-w-3xl">
        <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">{t("title")}</h1>
        <p className="mt-4 text-muted-foreground">{t("description")}</p>
      </header>
      <nav aria-label={t("title")} className="mt-6 flex flex-wrap gap-x-5 gap-y-2 text-sm">
        {(Object.keys(runtimeNames) as RuntimeName[]).map((id) => (
          <a key={id} href={`#${id}`} className="text-primary underline underline-offset-4">{runtimeNames[id]}</a>
        ))}
      </nav>
      {(Object.keys(runtimeNames) as RuntimeName[]).map((id) => {
        const name = runtimeNames[id];
        const runtime = runtimes[id];

        return (
          <section key={id} id={id} aria-labelledby={`${id}-title`} className="mt-12 scroll-mt-24 border-t border-border pt-6">
            <h2 id={`${id}-title`} className="text-2xl font-semibold tracking-tight">{name}</h2>
            <h3 className="mt-5 mb-2 font-medium">{t("modelTable")}</h3>
            <ModelsTable models={runtime.models} label={`${name} · ${t("modelTable")}`} t={t} format={format} />
            <div className="mt-7 mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h3 className="font-medium">{t("pricingTable")}</h3>
              <p className="text-sm text-muted-foreground">{t("priceUnit")}</p>
            </div>
            <PricingTable runtime={runtime} label={`${name} · ${t("pricingTable")}`} t={t} format={format} />
            <h4 className="mt-4 text-sm font-medium">{t("sources")}</h4>
            <ul className="mt-1 space-y-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
              {runtime.pricingSources.map((source, index) => (
                <li key={`${source}-${index}`}>
                  {source.startsWith("https://") ? (
                    <a href={source} className="underline underline-offset-4 hover:text-primary">{source}</a>
                  ) : source}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <footer className="mt-12 flex flex-wrap gap-x-5 gap-y-2 border-t border-border pt-6 text-sm">
        <p className="text-muted-foreground">{t("updatedAt", { date: catalog.updatedAt })}</p>
        <a href="/models.json" className="text-primary underline underline-offset-4">{t("download")}</a>
      </footer>
    </main>
  );
}
