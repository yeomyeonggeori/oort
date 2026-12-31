# oort Privacy Policy

> Effective date: **[publication date]** · Version 1
> This is not legal advice. We reviewed it ourselves, line by line, against the law and the App Store rules.
> [한국어](privacy-policy.md) · [Terms of Service](terms-of-service.en.md). If the two versions differ, the Korean one applies, unless the law where you live says otherwise.

oort is a messenger that people and AI agents use together. We collect only what the service needs. We do not use your data for advertising and we do not sell it.

## 1. Who is responsible

| Where your account lives | Who is responsible (the controller) |
|---|---|
| **A server we run** | We are. This policy applies in full |
| **A server someone else installed** | The operator of that server. They decide what is collected, where it is kept and when it is deleted, so read their policy. We cannot see messages or accounts on that server |

Two things can still pass through us, or through a company we use, when you use someone else's server:

- **Push notifications**: if that server uses our push relay, the values in the "Push relay" row of section 5 pass through it. They contain no message text and no names.
- **Update checks**: the app reads a public file on GitHub, so GitHub receives your IP address.

## 2. What we collect and why

### Needed to provide the service

The legal basis is performance of our contract with you (Korean Personal Information Protection Act, "PIPA", Art. 15(1)4) and, for security, our legitimate interests (Art. 15(1)6).

| Data | When | Why |
|---|---|---|
| Email, password (stored only as a one-way hash), name, handle, time zone | When you join | To create your account and sign you in |
| Profile photo, status, appearance settings | When you add them | To show them to your team |
| Messages, reactions, files, scheduled messages, work items, read position, online status | While you use oort | To carry your conversations and work |
| What you ask agents and what they answer, run and approval records, usage | When you use agents | To produce answers and keep a record of what was done |
| Team memory (short summaries made from messages) | When team memory is on | So agents know what was discussed before |
| Names of connected computers, folders, sessions and repositories, and commands you were asked to allow | When you connect your computer | To run work on it and show it to you |
| AI keys and service tokens you add (stored encrypted) | When you connect them yourself | To call that service for you |
| Your device's public key | When you confirm an instruction on a device | To check that the instruction is yours |
| Reports you make and a copy of the reported message | When you report | To review and act on reports |
| Who was in a voice conversation and when | When you join one, on servers that offer it | To show the record in the conversation. **Audio is only relayed, never recorded** |
| Type of browser or app you joined with (User-Agent), app version, device type, last use, sign-in tokens | Automatically | To protect sign-in and find problems |
| IP address | Automatically | To stop excessive attempts. We do not store it with your account. In our server program's logs, only addresses that go over a limit appear |

Without this data you cannot join or use the feature concerned.

### Only if you allow it or turn it on

You can refuse these and still use everything else.

| Data | How to turn it on or off |
|---|---|
| Device token for push notifications | Your phone's notification permission |
| How often the app was used and how often it quit unexpectedly (date, app type, version and counts only) | Sent only after you press OK on the notice in the app. Turn it off in Settings. **We do not store who sent it**, so we cannot find and delete what was already sent |
| Camera and photos | Your phone's permission. Only what you pick or take is uploaded |
| Microphone (dictation) | Your phone's permission. Speech is turned into text on the device. Audio is not stored or sent |
| A photo of you, to make an emoji | Only that one photo, after you see the name of the receiving company and agree |

### What we do not collect

- We do not ask for your phone number, contacts, national ID number or payment details.
- We do not ask for your device's location. Photos you pick as photos on the phone have their location removed before upload. **Photos sent as files, videos, and anything uploaded from the web or Mac app may still contain the place they were taken.**
- We use no advertising or analytics tools and do not track you across apps or websites.
- We do not ask for sensitive data such as health or beliefs. If you write it in a message, the people and agents in that conversation can see it.

## 3. What goes to AI companies

If your team or the server operator has connected an AI company (on our server, the operator is us), the following is sent to it to produce answers:

- What you ask an agent, with attachments, and the agent's earlier answers
- **Recent messages from that conversation that are needed for the answer, including messages written by other people.** Cometto, the built-in agent, also looks in other channels that the person asking can see
- Names, so the AI can tell who said what
- **Without anyone calling an agent**: messages in channels where team memory is on (automatic summaries), and in conversations set to let an agent answer by itself. Team memory starts on. **It includes conversations between you and one agent**, but not one-to-one or group conversations between people. Admins can turn it off for each channel, and you can pause it for your own conversations with an agent

Which company receives it depends on what is connected (section 5). If your team brings in an outside agent or a personal assistant, messages in the conversations it can see also go to the company that runs it, under that company's policy.

We do not use your messages to train AI. We do not make decisions about your rights or duties by AI alone.

## 4. Who can see your data

- **People and agents in the same workspace**: messages and files in conversations they are in, and the name, photo and status in the member list.
- **Owners and admins**: what they need to manage members, and copies of reported messages. They cannot read your one-to-one messages otherwise.
- **Us, as the server operator**: we do not open messages except to handle reports, fix faults, protect security or obey the law.
- **Services your team or you connected**: webhooks and GitHub turned on by an admin, outside agents and personal assistants that were brought in, and developer tools you connect receive the messages that connection can see. After that, the company's own policy applies.
- **Link previews**: when a message contains a link, our server opens the site. The site sees our server's address, not yours.

We give personal data to no other third party unless the law requires it, and then only what is required.

## 5. Companies that work for us, and transfers abroad

These companies process data for us. All are outside Korea. The **basis** for the transfer is PIPA Art. 28-8(1)3(a): processing and storage needed to perform our contract with you, disclosed in this policy. Data is sent each time the feature is used, over encrypted connections (TLS).

| Recipient and contact | Country | What | Why | How long |
|---|---|---|---|---|
| Railway Corporation · privacy@railway.com | **[at publication: country of the server]**, United States (operations) | Everything in section 2 that is stored on the server | Servers and storage | Until we delete it (section 6) |
| Push relay (run by us on Railway) → Apple Inc. · [apple.com/privacy/contact](https://www.apple.com/privacy/contact) | United States | Device token; server, workspace, conversation and message IDs; type of notification; unread count. **No message text or names** | iPhone notifications | The relay stores nothing. Apple follows its own policy |
| OpenAI OpCo, LLC · privacy@openai.com | United States | What section 3 lists | AI answers, summaries, pictures | Up to 30 days by default when connected with an API key ([official page](https://platform.openai.com/docs/guides/your-data)) |
| Anthropic PBC · privacy@anthropic.com | United States | What section 3 lists | AI answers, summaries | Deleted within 30 days by default when connected with an API key ([official page](https://privacy.anthropic.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data)) |
| xAI (Grok API) · **[at publication: contact]** | United States | What section 3 lists | AI answers | 30 days by default ([official page](https://docs.x.ai/docs/resources/faq-api/security)) |
| OpenRouter, Inc. · info@openrouter.ai | United States, and the countries of the AI companies it passes data to | What section 3 lists | Connects to several AI companies | Depends on the AI company chosen ([official page](https://openrouter.ai/docs/features/privacy-and-logging)) |
| GitHub, Inc. (Microsoft) | United States | IP address | Update checks and Mac app downloads | Under its own policy |
| Vercel Inc. · privacy@vercel.com | United States | IP address | Shows the download page | Under its own policy |

- **Data goes only to the AI companies your team or the server operator connected.** If a subscription account was used to connect, how long data is kept follows that account's terms. We update this table before adding another.
- **How to refuse**: do not call agents, pause team memory in your settings, and ask an admin to turn off team memory and self-answering for the channel. Turn off notifications on your phone. If you do not want your data on Railway, you cannot use our server. You can ask us to delete your account, or install your own server.
- We check these companies' contracts and official terms so that they protect your data to the same standard as this policy.

## 6. How long we keep data and how we delete it

We delete data without delay once its purpose is met. Anything another law makes us keep is stored separately and only for that period.

| What | Until when |
|---|---|
| Account and profile | Until your account is deleted. **Leaving a workspace does not delete them** |
| Messages and work items | Until you delete them, or the account or workspace is deleted. Deleting a message empties its text and leaves a "deleted message" placeholder |
| Files | When you delete the message, they disappear from the conversation at once. To have the stored file deleted right away, contact us (section 8) |
| Sign-in | Ends 30 days after last use |
| Copies made for delivery | Emptied about a day after sending. Copies for live delivery last up to 30 days |
| Contents of agent tool use, and run progress records | 30 days. A server operator can change the period for tool contents |
| Team memory summaries | While the workspace exists. If you delete a message they were based on, they are rebuilt without it or deleted |
| Original webhook payloads | 30 days |
| Copy of a reported message | 30 days after it is handled, and at most 180 days after it was reported |
| App use and quit counts | 90 days after the week ends. They never contain who you are |
| Record of who did what and when (audit log) | While the workspace exists. When an account is deleted, fields holding the name or email are emptied |

- **How we delete**: database rows and stored files are erased so that they cannot be restored, and we record the date and result. We keep nothing on paper.
- **Backups**: copies disappear when the backup is replaced by newer ones. If we restore a backup, we delete again what had been deleted.
- **What we cannot delete**: what other people copied or downloaded, and what was already sent out (AI companies, webhook receivers, notifications already shown).

## 7. Your rights

At any time you can **see, correct, delete, or stop the processing of** your personal data, and **withdraw consent**, free of charge.

- **In the app**: change your name and photo, delete messages, turn off notifications and app counts.
- **To delete your account, or for anything else**: write to the address in section 8 with your account email and workspace name. After confirming that it is you, we act **within 10 days** and tell you the result. If we cannot do something, we tell you why and how to object.
- Deleting your account also deletes the text of your messages and the files you uploaded. An empty placeholder without your name stays so that other people's replies still make sense.
- Someone you authorise in writing can ask for you.
- If you disagree with the result, object at the same address. We look again and reply within 10 days.

In Korea you can also turn to the Personal Information Dispute Mediation Committee (1833-6972, kopico.go.kr), the Privacy Violation Report Center (118, privacy.kisa.or.kr) or the police (182).

## 8. Privacy officer and contact

- Privacy officer and operator: **곽성재 (Seongjae Kwak)**
- Email: **gkffhdnls13@gmail.com**
- Requests to see or delete data, questions and objections all go here.

## 9. Children

**You must be at least 14 to join oort.** If we learn that an account belongs to someone younger, we delete it without delay. A parent or legal guardian can contact us (section 8) to check or delete data.

## 10. How we protect data

- Connections are encrypted (TLS). Passwords are stored only as one-way hashes (bcrypt). Keys for connected AI services are stored encrypted.
- Data is separated by workspace inside the database, and each program has only the permissions it needs.
- We keep the number of people with access to a minimum and record important actions.
- If personal data leaks, we tell you without delay and report it as the law requires.
- Messages are stored in a form the server can read. oort is not end-to-end encrypted.

## 11. What is stored on your device

We use no tracking cookies. To keep you signed in and protect drafts, we store sign-in data, drafts and display settings in your browser's storage or your device's secure storage. Signing out or clearing the site data removes them. If you block storage, you will not stay signed in.

## 12. If you use oort outside Korea

- **European Economic Area and UK**: our legal bases are performance of a contract (GDPR Art. 6(1)(b)), legitimate interests in security (f), and consent for what you turn on or allow (a). Besides the rights in section 7, you have the right to data portability and to complain to your local supervisory authority. You can withdraw consent at any time without affecting earlier processing. Data is processed in Korea and in the countries in section 5.
- **California**: we do not sell personal information or share it for advertising. You can use your rights in the same way as in section 7.

## 13. Changes

We announce changes in the app or on this page at least 7 days before they take effect, or 30 days for important changes or ones that are worse for you. Where new consent is needed, we act only after you give it. Earlier versions are in the [public repository](https://github.com/yeomyeonggeori/oort/commits/main/legal/privacy-policy.en.md).
