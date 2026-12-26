<p align="center"><img src="assets/hero.svg" alt="Greenlight: your agents stop, find out why and get them moving again, on your signal" width="100%"></p>

You have six Claude Code tabs open. One died on an API error an hour ago. One is waiting for an answer. One finished, and you never noticed.

**Greenlight is a Claude Code session that watches the others.** It finds the ones that stopped, reads where each one left off, and proposes the exact next message. You type `go 12`. It sends that message, once, and checks what happened.

The approval is not a polite request in a prompt. **It is a hook, and it fails closed.**

## Start

macOS, Node 24+ and Claude Code. No build and no runtime dependencies.

```sh
git clone https://github.com/viniciustodesco/greenlight.git
cd greenlight
node src/cli.ts start
```

The repo ships its hooks in `.claude/settings.json`: any Claude Code session opened in this folder runs them, and they block Bash and messages if they fail. Your other folders are not affected.

That is all. It scans once and then **keeps watching**: when a session stops, it wakes up by itself, and a macOS notification tells you when it needs your `go`. Waiting uses no tokens. To watch a single session and leave the rest alone, use `start --only <id>`.

## Pick your light

| | 🔴 `cautious` | 🟡 `balanced` | 🟢 `send-it` |
|---|---|---|---|
| **Sends without asking** | nothing | resumes after an error or interruption | also questions and idle sessions |
| Automatic messages per session, until you write in it | 0 | 1 | 5 |
| Automatic messages per hour | 0 | 6 | 30 |
| Proposals and approvals expire after | 10 min | 15 min | 30 min |
| Stays away if you wrote there in the last | 3 min | 3 min | 1 min |
| Skips an unchanged session for | 60 min | 30 min | 10 min |

`cautious` is the default. Change it from your own terminal; the agent is blocked from doing it.

```sh
node src/cli.ts limits                               # what is active
node src/cli.ts limits balanced
node src/cli.ts limits send-it --set autoPerHour=10  # tune any row
```

**No profile answers for you.** When a session says it needs your yes, Greenlight brings it to you, with or without a question mark.

**No profile unlocks production.** Deploys, merges, pipelines and destructive actions always need you to type `go 12 prod`. The check also covers what the message would continue: the conversation and commands since your previous request, not just the words "keep going".

## What happens to a message

```mermaid
flowchart LR
    A[Session stops] --> B[Scan and read]
    B --> C[Propose exact message]
    C --> D{Hook}
    D -->|you typed go N| E[Send once]
    D -->|profile allows it| E
    D -->|anything else| F[Blocked]
    E --> G[Check the reaction]
```

The hook runs outside the model and releases a message only if all of this holds:

- **It is the same message.** Recipient and text match the recorded proposal, character by character.
- **You said so, or your profile did.** An approval must be typed by you, in this session, after the proposal. A message from another session does not count, and neither does accepting a suggested prompt.
- **Nothing moved.** The session is still idle, the conversation is unchanged, and you were not just typing there.
- **It has not been used.** One approval, one message.

If the hook crashes, or its files are damaged, nothing is sent.

## Send it, or hand it over

Claude Code labels these messages as coming from another session, and **the receiving agent does not treat them as your consent**. That is a good thing, and it shapes how you use Greenlight:

| The session… | Use |
|---|---|
| hit an API error, or was cut off mid-task | `go 12`: the work was already authorized, so it can continue |
| wants *your* yes, or a choice | `handoff 12`: copies the answer and opens the tab, and you paste it |
| is stuck on a permission prompt | `focus <id>`: opens the tab, and you decide |

## Commands

The agent runs these for you. They also work by hand, as `node src/cli.ts <command>`.

| | |
|---|---|
| `watch` | waits until a session stops; the agent keeps this running |
| `scan` | stopped sessions, most urgent first |
| `show <id>` | recent requests and replies from one session |
| `propose` · `review` | record a message for approval, or the decision to leave it alone |
| `confirm <run>` | check once whether the session reacted |
| `handoff <run>` · `focus <id>` | bring the Terminal.app tab forward, with or without the message copied |
| `teach` · `lessons` · `end-lesson` | corrections scoped to a session, a project or everything |
| `limits` · `stats` | the active profile, and how often you disagreed |

Tell it "leave this one until the PR merges" and it records a **hold**: the session leaves the queue until that happens.

## Your data

Rules live in `profile/` and history in `state/`. Both stay on your Mac and out of git. History keeps session names, folders, review notes and proposed messages, not transcripts.

Known credential formats and Brazilian CPFs are masked in conversation text and review notes before they are shown or stored. Session names and folder paths are kept as they are. What the agent reads does go to your model provider, as in any Claude Code session.

## Know the limits

- **It prevents mistakes. It is not a sandbox.** An agent with a free shell could get around it.
- **Sensitive actions are detected by keywords**, in English and Portuguese. A finished action in a report ("the servers were restarted") does not count, unless the same reply asks, negates or leaves something to do. Expect some extra prompts, and do not rely on it to catch every phrasing.
- **Transcripts are not a stable API.** A Claude Code update can break the scan.
- **Different permission modes can hold a message** in the receiving session until you accept it there.
- `focus` and `handoff` support Terminal.app only.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```

Tests run against a fake `claude` and never message a real session.

Inspired by [vectal-labs/director](https://github.com/vectal-labs/director), which does this for bb and cmux. Greenlight is a separate implementation for plain Claude Code.

## License

[MIT](LICENSE)
