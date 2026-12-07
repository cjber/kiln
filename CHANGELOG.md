# Changelog

What changed in each release, in the terms someone using kiln would notice. Dates are UTC.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). The entries are prose rather than bare
Added/Fixed lists. Each version's entry is also its GitHub release notes, and older entries are kept
verbatim.

## [Unreleased]

- **Background task notifications no longer block Claude failover.** A notification recorded only in the transcript preserves the usage limit, so eligible work can continue on another account or in Codex.
- **Claude-to-Codex handoff notices distinguish startup from acknowledgment.** The notice gives a `kiln msg handoff` command that shows the successor's stated scope and first action once acknowledged. The address stays usable across Codex account retries, and Kiln keeps the first receipt for up to seven days.
- **Codex becomes available when its quota window resets early.** A newer reading with headroom clears the recorded limit for that window.
- **Screenshot generation reports Chrome startup errors.** If Chrome exits or its debug port never opens, the command shows Chrome's diagnostics and the temporary directory in use.
