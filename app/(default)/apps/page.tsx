import Apps, { generateMetadata as appsMetadata } from "../../[locale]/apps/page";

const params = Promise.resolve({ locale: "en" });

export function generateMetadata() {
  return appsMetadata({ params });
}

export default function Page() {
  return <Apps params={params} />;
}
