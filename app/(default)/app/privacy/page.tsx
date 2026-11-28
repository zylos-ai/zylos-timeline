import AppPrivacyPolicy, { metadata } from "../../../[locale]/app/privacy/page";

const params = Promise.resolve({ locale: "en" });

export { metadata };

export default function Page() {
  return <AppPrivacyPolicy params={params} />;
}
