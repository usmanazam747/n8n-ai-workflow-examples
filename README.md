# n8n workflows for property management

[![CI](https://github.com/usmanazam747/n8n-ai-workflow-examples/actions/workflows/ci.yml/badge.svg)](https://github.com/usmanazam747/n8n-ai-workflow-examples/actions/workflows/ci.yml)

Two importable n8n workflows. The AI helps to sort, fixed rules handle danger, and a person decides about money. CI runs both in a real n8n, with stand-in servers for the AI and the other systems. All data is invented.

## 1. Tenant message triage

[`workflows/tenant-message-triage.json`](workflows/tenant-message-triage.json)

```mermaid
flowchart LR
  M[Tenant message] --> C{Input valid?}
  C -->|no| X[Refuse, say why]
  C -->|yes| A[AI sorts it<br/>contact data removed]
  A --> R{Rules:<br/>emergency?}
  R -->|yes| E[Alert on-call now]
  R -->|no| T[Ask the team] --> F[Approval form<br/>login, 3 days]
  F -->|clear yes| O[Create repair order]
  F -->|no, unclear, too late| N[No order, tell the team]
```

| Rule | Why |
|---|---|
| Words like "Gasgeruch" or "stuck in the elevator" always raise an alarm | The AI may raise an alarm but never cancel one |
| Only an answer in exactly the expected form counts | If the AI is down or talks nonsense, a person sorts the message |
| Emails, phone numbers and IBANs are removed before the AI call | The AI does not need them |
| No order without a named person's yes | An unclear answer or silence means no order |
| Creating the order is never retried automatically | A second try could create a second order |

## 2. Merge property listings

[`workflows/merge-listings.json`](workflows/merge-listings.json)

Reads two sources with different field names and number formats every morning and saves one clean list.

- "Musterstr. 5 A" and "Musterstraße 5a" are recognised as the same address.
- If the rents differ, both are kept and the listing is flagged. The workflow never picks one silently.
- Two similar flats in one building are not merged by guess.
- A source that is down is reported as missing. It is not treated as an empty source, so nobody deletes listings by mistake.

## Use them

1. In n8n, import a file from [`workflows/`](workflows/).
2. Open the **Settings** step and enter your addresses. The examples point to `example.invalid`, which never exists.
3. For the triage, create three credentials: *Tenant portal key* (header), *AI provider key* (header `Authorization: Bearer ...`) and *Approval form login* (basic auth).

Never put a key into a workflow file. n8n stores keys as credentials, and an export does not contain them.

## Change and test

The rules live in [`src/`](src/) as plain functions. `build.mjs` puts them into the workflow files.

```bash
node build.mjs                      # rebuild the workflow files
node --test tests/rules.test.mjs    # rules only, no installation needed
N8N_BIN=/path/to/n8n node tests/e2e.mjs
```

## Limits

- Tested with n8n 2.50.20. Not yet tested with version 3.
- The tests check the workflow and its rules, not how well a real AI model sorts messages.
- The emergency words cover German and English and will not catch every phrase. The answer to the tenant therefore never replaces an emergency number.
- Names and addresses inside a message can still reach the AI provider. Real use needs a data processing agreement.
- All approvers share one form login and type their name. Real use needs personal logins.
