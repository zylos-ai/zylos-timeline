import { legalMetadata } from "@/lib/legal-metadata";
import PrivacyPolicy from "../../[locale]/privacy/page";

const params = Promise.resolve({ locale: "en" });

export const metadata = legalMetadata.privacy.en;

export default function Page() {
  return <PrivacyPolicy params={params} />;
}
