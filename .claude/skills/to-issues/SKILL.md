---
name: to-issues
description: Use when a plan, spec, idea or conversation needs to become trackable work. Splits it into small GitHub issues in the issue-form format, each with acceptance criteria, type, files and blockers, creates them after the user confirms the list, and links them natively as sub-issues of the spec and with blocked-by relations.
---

# To Issues

Turn a plan into issues an agent can pick up one at a time.

## Steps

0. **Start from a spec when there is one** (an issue labelled `spec` from
   `to-spec`). Cover its user stories between the issues. Use `GLOSSARY.md`
   terms. If the work is big and has no spec, suggest `grill` then `to-spec`.
1. **Draft the list first, don't create anything yet.** Vertical slices: each
   delivers something that works end to end, not a layer. One PR each.
2. **Write each body in the issue-form format below**, so issues made by agents
   and issues made in the GitHub web form read the same and `dispatch` can parse
   them. Title: a verb phrase ("Add vote counting to the game engine").
3. **Show the whole list to the user and wait for a yes.** Creating issues is
   visible outside this machine. Never create without confirmation.
4. **Create** with `gh issue create --title ... --body-file ... --label ...`,
   blockers first so you have their numbers. Labels: `ready` if it can start
   now, `blocked` if it waits, `bug` for bugs, `human-verified` when a criterion
   needs the user by hand (hardware, feel, a live demo).
5. **Link them natively** (GitHub shows them on the spec and enforces nothing
   by itself, but `dispatch` reads them):
   ```bash
   python3 <skills-dir>/to-issues/relate.py --repo <owner/name> sub <spec> <issue>...
   python3 <skills-dir>/to-issues/relate.py --repo <owner/name> blocked <issue> <blocker>...
   ```
   Safe to run again; existing links are skipped. If it fails (no `gh`, or the
   repo doesn't support it), the `### Blocked by` text still works.
6. Report the numbers, links, and which issue to start with.

## Body format

```markdown
### Why

<one or two sentences>

### Acceptance criteria

- [ ] <observable result, checkable by someone else>
- [ ] <a criterion only the user can check> (needs you)

### How it will be proven

<a test, screenshot, command output, before/after pair>

### Type

<feature | ui | bug | refactor | docs>

### Files

<paths or folders likely to change, comma-separated; empty only if unknown>

### Glossary terms

<terms from GLOSSARY.md, or _No response_>

### ADRs

<docs/adr/000N..., or _No response_>

### Design references

<sites/x.md (part to reuse); style mode, or _No response_>

### Part of spec

<#n or _No response_>

### Blocked by

<#12, #13, or _No response_>
```

Every heading stays, even when empty (`_No response_`), matching what the web
form produces.

## Rules

- Small beats complete. If an issue needs more than one PR, split it.
- No vague criteria ("works well"). `dispatch` won't run an issue with no
  checklist item.
- An issue with an empty `### Files` runs alone, so fill it in when you can.
- Don't edit or close issues you didn't create unless asked.
- No `gh`? Use the GitHub MCP tools for issues and links. If neither works, stop and say so.
- Missing labels: `github/setup.sh` in the factory creates them all.
