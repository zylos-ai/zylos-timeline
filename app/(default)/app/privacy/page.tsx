import { legalMetadata } from "@/lib/legal-metadata";
import AppPrivacyPolicy from "../../../[locale]/app/privacy/page";

const params = Promise.resolve({ locale: "en" });

export const metadata = legalMetadata.appPrivacy.en;

export default function Page() {
  return <AppPrivacyPolicy params={params} />;
}
