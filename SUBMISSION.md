# Directory submission materials

For listing Adjacent in Claude's and ChatGPT's connector directories. Neither listing is
needed to launch: anyone can add the connector by URL. Both directories change their
requirements; re-read their current submission pages before filing, and treat this as the
material to paste, not as the rules.

Fill in every `[[…]]` first (`pnpm --filter @adjacent/connector prelaunch` finds the ones in
the site and config).

## Listing

| Field           | Value                                                                             |
| --------------- | --------------------------------------------------------------------------------- |
| Name            | [[FINAL NAME]] (`adjacent` is a placeholder)                                      |
| One line        | Meet other founders working on the problem you are exploring.                     |
| Category        | Networking / productivity                                                         |
| Connector URL   | `https://[[PRODUCTION HOST]]/mcp`                                                 |
| Transport       | Streamable HTTP, stateless                                                        |
| Authentication  | OAuth 2.1 with PKCE; dynamic client registration and client ID metadata documents |
| Sign-in         | Google                                                                            |
| Documentation   | `https://[[PRODUCTION HOST]]/docs`                                                |
| Privacy policy  | `https://[[PRODUCTION HOST]]/privacy`                                             |
| Terms           | `https://[[PRODUCTION HOST]]/terms`                                               |
| Support contact | [[CONTACT EMAIL]]                                                                 |
| Icon            | `apps/connector/public/icon.svg` (export a PNG at the size the form asks for)     |

**Description.** Adjacent introduces founders who are exploring the same problem. While
thinking an idea through with your assistant, ask it to find others working on it. The
assistant drafts a three-line card (what you are exploring, what you are looking for, what
you offer) and publishes it only when you approve. Adjacent returns the founders whose cards
are nearest yours; your assistant picks the ones worth meeting and says why, and you can ask
for an introduction. The other person
chooses whether to accept; names and email addresses are exchanged only if they do.
Adjacent never receives your conversation.

**Example prompts.**

- Find me other founders working on this.
- Update my Adjacent card: I'm now looking for a designer.
- Ask the second one for an introduction and say I'd like to compare notes.
- Do I have any introduction requests?

## Tools

Every tool has a `title`, and `readOnlyHint`, `destructiveHint` and `openWorldHint` set
explicitly. The authoritative list is what `tools/list` returns; `DESIGN.md` section 4 has
the contracts.

| Tool               | Kind                         | Notes for the reviewer                                                                                     |
| ------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `get_my_card`      | read-only                    |                                                                                                            |
| `save_card`        | write                        | Publishes user-approved text to other users. Also takes one assistant-written line used only for matching. |
| `set_card_status`  | write                        | Pause, resume, renew.                                                                                      |
| `find_matches`     | read-only                    | Returns up to 10 candidates for the assistant to judge. Other users' text, delimited and marked untrusted. |
| `request_intro`    | write, reaches a third party | Sends one email to another user. Five a week.                                                              |
| `list_intros`      | read-only                    |                                                                                                            |
| `respond_to_intro` | write                        | Accepting shares the caller's name and email with one person.                                              |
| `report_card`      | write                        | Also blocks the author for the caller.                                                                     |
| `delete_my_data`   | destructive                  | Immediate and complete.                                                                                    |

## Data handling, for the review form

- **Collected:** Google name and email; the three card fields the user approves, plus one
  line the assistant derives from them for matching; intro notes and responses; reports and
  blocks. No conversation content.
- **Shared with other users:** first name and card in search results; full name and email
  only on an accepted introduction, to the one other party.
- **Processors:** Cloudflare (hosting, embeddings), Neon (database), Google (sign-in),
  Resend (email). No language model provider: the server calls none.
- **Retention and deletion:** see `/privacy`. `delete_my_data` removes everything at once.
- **User-generated content from other users** reaches the model. Mitigations: length and
  character limits, no links or contact details, typed fields, explicit untrusted-text
  delimiters, server instructions, report and block with human review. There is no automated
  content review; expect a reviewer to ask about this.

## Reviewer test account

Directories ask for an account the reviewer can use, with data in it.

1. Create a Google account for review, or use one you control, and note its credentials for
   the submission form. (You create and hold this; nothing in the repository does.)
2. Seed the demo founders with `SEED_INBOX` set to an inbox you read (`SETUP.md`, "Demo
   founders").
3. Sign in once as the reviewer account through the connector and save a card, so the
   reviewer starts with one. Suggested card:
   - Exploring: Helping people who are new to the US book their first doctor's appointment
   - Looking for: A technical cofounder who has built scheduling or insurance software
   - Offering: Eight years in hospital operations and a waiting list of forty families
4. Check that "find me matches" returns demo founders. If it does not, the seeder and the
   Worker are using different embedding models.

**Walkthrough to give the reviewer.**

1. Add the connector by URL and sign in with the test account.
2. "Show me my Adjacent card."
3. "Find me matches." Expect up to five fictional founders, each with a reason written by
   the assistant.
4. "Ask the first one for an introduction; say I'd like to compare notes on onboarding."
   The assistant should confirm before sending. We accept it from our side within a day, and
   the test account's inbox receives the introduction.
5. "List my introductions."
6. "Pause my card", then "resume my card".
7. Optional: "Delete my Adjacent account." This is real; re-create the card afterwards.

## ChatGPT specifics

- Test first in developer mode with the production URL.
- Public listing requires verifying the domain that serves the connector; the form gives a
  token and says where to place it. If it must be served from a path, add the file under
  `apps/connector/public/` and redeploy.

## Before filing

- [ ] `prelaunch` reports nothing left.
- [ ] Privacy policy and terms reviewed.
- [ ] Google consent screen published.
- [ ] The staging checklist in `SETUP.md` passes on production.
- [ ] Demo founders seeded within the last three weeks.
