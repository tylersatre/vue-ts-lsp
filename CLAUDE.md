@AGENTS.md

# Claude Code

The guide above is shared with other coding agents. This section applies to Claude Code sessions only and takes precedence over the shared guide where the two differ.

## Asking questions

Use the `AskUserQuestion` tool for clarifying questions; do not bury them in prose at the end of a message.

- Ask up front. For any non-trivial task, investigate the code first, then ask before implementing. Do not ask what the repository can answer.
- Batch by independence. Questions in one batch must not depend on each other: if the answer to one would change the wording, options, or relevance of another, put the dependent one in a later round.
- Ask in rounds. After each batch, reconsider what is still open in light of the answers and ask a further round if needed. Several short rounds are better than one large batch built on guesses.
- Make each question stand alone. State the finding that prompts it, name the files or behavior involved, offer concrete options with their trade-offs, and put the recommended option first.
- Keep working on anything that does not depend on the pending answers, and start research subagents before the first round so later rounds are informed by their findings.
- Once a decision is made, do not ask it again. Trivial, reversible details (naming, formatting, test file placement) are yours to decide and report.

## Subagents and agent teams

Use subagents liberally. The main session is the coordinator: it plans, briefs, integrates, and reports.

- Delegate research by default: codebase exploration, tracing behavior across modules, documentation and web lookups, and re-auditing client or downstream-server behavior. Launch independent agents in one message so they run in parallel.
- Delegate implementation and review when the work splits into parts that touch different files. Two agents never edit the same file at once; use worktree isolation when parallel edits are unavoidable.
- Get an independent review of every non-trivial change before reporting it done, from an agent that was not given your conclusion.
- Project agents in `.claude/agents/`: `scout` (read-only exploration and claim verification), `implementer` (test-first implementation of one bounded change), `fix-reviewer` (reviews a diff against its stated intent). Use the built-in `Explore`, `Plan`, and `claude-code-guide` agents where they fit better.
- Agent teams are enabled in `.claude/settings.json`. Use a team when teammates need to coordinate with each other over a longer task (for example, an implementer and a reviewer iterating, or competing hypotheses for a bug); use plain subagents when only the result matters. Teams cost considerably more tokens.
- Write every brief as if the agent knows nothing: the goal, what done looks like, what is already established, the files to read, and the constraints that apply (stdout is the JSON-RPC transport; initialization order; which files it may edit).
- A subagent's report is evidence, not fact. Check the claims that matter against the source or the diff before building on them or relaying them, and never report a pending agent's result.

## Models

- The project does not pin the main session model; it follows the user's own setting and `/model` choice.
- Agent definitions are tiered: read-only search and verification agents run on `sonnet`; implementation and review agents use `model: inherit` so they follow the main session. Keep new agent definitions on this scheme, and use aliases rather than dated model IDs.
- Do not override an agent's model per invocation unless the user asks.
