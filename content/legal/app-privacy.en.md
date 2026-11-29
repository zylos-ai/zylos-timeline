# Zylos App Privacy Policy

**Effective date: November 29, 2026**

[中文版](/zh/app/privacy/)

This policy explains what data the Zylos Android app (package `ai.zylos.app`, "the app") handles, where it goes, and what choices you have. The app is published by Zylos AI, an individual developer ("we", "us").

## 1. Summary

- The app is a client for **your own** Zylos, which you run on your own machine or server. It does not work without it.
- Your messages, files and conversations go only between your phone and your own Zylos. We do not run servers that receive them.
- You do not create an account with us.
- Notifications use Firebase Cloud Messaging and a small relay we run. The relay only passes on an empty "wake" signal. It carries no message content.
- Usage statistics are collected only if you agree, and you can turn them off.
- We do not sell your data, and the app shows no ads.

## 2. Your own Zylos

When you set up the app, you enter the address of your Zylos Dashboard and log in with your Dashboard password. From then on, the app connects directly to that address.

Everything you do in the app (chats, conversations, files, schedules and tasks, memory, machine overview, terminal view, settings) is sent to and from your own Zylos. That data is stored on your own machine or server, under your control. We have no access to it. How it is kept and protected there depends on your own setup.

The app only connects to Dashboard addresses that use HTTPS, so this traffic is encrypted in transit.

## 3. Data stored on your phone

The app stores on your phone:

- the address of your Zylos Dashboard;
- your login session (a session cookie), kept in Android's encrypted secure storage;
- your app settings (for example, whether notifications, app lock and usage statistics are on);
- text you have typed but not yet sent (drafts), per conversation;
- small technical records used to check for new replies (conversation and message identifiers, no message text).

The app does not keep a copy of your message history; it loads conversations from your Zylos each time. When notifications are on, reply text appears in Android's notifications like any other app's.

Your Dashboard password is used to log in and is not stored by the app.

Uninstalling the app, or clearing its data, removes this information from your phone. Logging out removes the login session.

## 4. App lock

You can lock the app with your fingerprint, face or screen lock. Android handles this check. The app only learns whether the check passed. It never receives your fingerprint, face data or screen-lock code.

## 5. Notifications

If you turn on notifications, the app uses **Firebase Cloud Messaging (FCM)**, a Google service:

1. The app gets a notification token from FCM. This token is a random identifier that lets FCM reach this copy of the app.
2. The app registers the token with your own Zylos, together with the address of our push relay (`push.zylos.ai`).
3. When your agent replies, your Zylos sends the token to our relay. The relay, which runs on Google Cloud Run, asks FCM to deliver an empty "wake" message to your phone. The wake message carries no message content and no information about which conversation it relates to.
4. Your phone then fetches new replies from your own Zylos and shows the notification itself. The notification text never passes through our relay or FCM.

Our relay keeps no database. It does not log tokens or request content. The hosting platform (Google Cloud) keeps standard request logs, such as the time of each request and the network address of the calling server (your Zylos, not your phone), for 30 days.

Only after you turn on notifications, and to make them work, the Firebase SDK in the app sends Google a Firebase installation ID and basic technical information (such as app version, Android version and device model). Google processes this as our service provider. See Google's privacy policy: https://policies.google.com/privacy.

Your Zylos deletes your token when you turn notifications off, when you log out, or when your login session ends. A token that FCM reports as no longer valid is also deleted.

## 6. Usage statistics (optional)

After you first sign in, the app asks once whether you want to share optional usage statistics. If you do not agree, or close the question, nothing is collected. You can change your choice at any time in Settings > About > Usage statistics.

If you agree, the app uses **Google Analytics for Firebase** to collect:

- which screens you open and which features you use;
- an app-instance ID, a random identifier for this copy of the app;
- basic device and app information (such as device model, Android version, app version and language);
- when you open the app and how long you use it;
- how the app was installed (for example, from Google Play);
- an approximate location (country or region) that Google derives from your network address.

We use this only to understand how the app is used and to fix problems. We do not collect the advertising ID, we do not link this data to your name or email, and we do not use it for advertising. The statistics never include the content of your messages, files or conversations. Google Analytics keeps user-level and event-level statistics for 2 months and then deletes them. Aggregated reports (totals such as the number of active users per day) are not covered by this setting and may be kept longer.

## 7. Feedback and reporting AI replies

You can send us feedback by email. If you choose to report an AI reply, the app opens a draft email to us in your email app, containing the text of the reply you are reporting. You can read and change the draft. Nothing is sent unless you send the email yourself.

When you email us, we receive your email address and what you write. We use it only to answer you and to look into the problem, and we delete it when it is no longer needed for that purpose.

## 8. Permissions

The app asks for:

- **Internet**: to connect to your own Zylos and to receive notifications.
- **Notifications**: to show reply notifications. You can refuse or turn them off.
- **Biometrics**: to use fingerprint or face unlock for the optional app lock.

## 9. Sharing

We do not sell, rent or trade your data. We do not share it with anyone for advertising.

The only outside parties involved are Google (Firebase Cloud Messaging, Google Analytics for Firebase if you opt in, and Google Cloud Run, which hosts our relay), acting as our service providers. Google may process this data on servers outside your country.

We may disclose information if the law requires it.

## 10. Deleting your data

- **On your phone:** log out, or uninstall the app.
- **On your Zylos:** you control this data yourself.
- **Notification token:** turn notifications off or log out; your Zylos deletes it.
- **Usage statistics:** turn them off in Settings. To ask us to delete statistics already collected, or emails you sent us, write to support@zylos.ai.

## 11. Children

The app is not directed to children under 13, and we do not knowingly collect data from them. If you believe a child has sent us personal data, contact us and we will delete it.

## 12. Security

The login session is kept in encrypted storage on your phone. Our relay and Google's services use encrypted connections (HTTPS). The app connects to your Zylos only over HTTPS. No method of storage or transfer is completely secure.

## 13. Changes to this policy

If we change this policy, we will publish the new version on this page and update the effective date.

## 14. Contact

Zylos AI
Email: support@zylos.ai
Website: https://zylos.ai
