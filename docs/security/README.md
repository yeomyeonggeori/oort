# Security and limits

What to know before you run oort for your team. How to report a vulnerability is in [SECURITY.md](../../SECURITY.md). A longer page with the evidence behind each statement is [in Korean](README.ko.md).

## Your data

**Your server is the source of truth.** Messages, approvals, run state and the audit log live in your PostgreSQL. Third parties appear only where you choose them:

| Outside service | What it receives |
|---|---|
| The AI backend you pick | The work context it needs |
| A Google shared drive, only if you pick it over your server's volume | Files |
| The push relay, optional, the only service we run for you | Ids and routing data. Never message bodies, prompts, approval details or attachments ([ADR-0120](../adr/0120-push-notification-boundary.md)) |

oort hands out the work and records it. It is not the AI provider.

## Credentials

- **Subscription logins** (ChatGPT/Codex, Claude) belong in your Hermes volume. oort refuses to create new subscription-token links, and older ones stay sealed until deleted.
- **An API key or Hermes bearer** you give oort is stored as AES-256-GCM ciphertext under its own master key, never as plaintext, and shown back as at most its last four characters ([ADR-0004](../adr/0004-codex-oauth-hermes-provider-boundary.md) · [evidence, in Korean](README.ko.md#자격증명과-provider)).

## Limits

- **Not end-to-end encrypted.** The server, and whoever runs it, can read message content: search and agents need it.
- **Not audited or certified.** No third-party security audit, penetration test, SOC 2 or ISO certification ([current limits, in Korean](README.ko.md#현재-한계와-도입-시-확인할-점)).
- **The Mac and iPhone apps are test builds** for our own team. Public builds wait for the [store gate](../cicd/03-store-readiness-gate.md).
