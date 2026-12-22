import ModelCatalog, { generateMetadata as catalogMetadata } from "../../[locale]/models/page";

const params = Promise.resolve({ locale: "en" });

export function generateMetadata() {
  return catalogMetadata({ params });
}

export default function Page() {
  return <ModelCatalog params={params} />;
}
