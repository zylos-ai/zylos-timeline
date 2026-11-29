import ResearchPage, { generateMetadata as generateLocalizedMetadata } from "../../[locale]/research/page";

const params = Promise.resolve({ locale: "en" });

export function generateMetadata() {
  return generateLocalizedMetadata({ params });
}

export default function Page() {
  return <ResearchPage params={params} />;
}
