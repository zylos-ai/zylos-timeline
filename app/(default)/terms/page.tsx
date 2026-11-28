import { legalMetadata } from "@/lib/legal-metadata";
import TermsOfService from "../../[locale]/terms/page";

const params = Promise.resolve({ locale: "en" });

export const metadata = legalMetadata.terms.en;

export default function Page() {
  return <TermsOfService params={params} />;
}
