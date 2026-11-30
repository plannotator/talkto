# TalkTo Agent Skills

Portable [Agent Skills](https://agentskills.io) shipped with TalkTo.

## Skill suites

| Folder                                | What it is                                                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`use-agents/`](use-agents/README.md) | Recruit and delegate work to another AI agent over TalkTo — default unified `use-agents` skill plus 23 standalone exact-ID shortcuts (`use-claude-code`, `use-codex`, `use-grok`, `use-gemini`, `use-chatgpt`, and more). |

## Install

```bash
# Default unified skill (recommended)
npx skills add plannotator/talkto --skill use-agents

# Browse all available skills
npx skills add plannotator/talkto --list

# Install an individual agent shortcut
npx skills add plannotator/talkto --skill use-claude-code

# Install the entire suite
npx skills add plannotator/talkto
```
