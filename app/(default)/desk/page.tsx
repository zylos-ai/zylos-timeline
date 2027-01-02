import DeskDownload, { generateMetadata as deskMetadata } from "../../[locale]/desk/page";

const params = Promise.resolve({ locale: "en" });

export function generateMetadata() {
  return deskMetadata({ params });
}

export default function Page() {
  return <DeskDownload params={params} />;
}
