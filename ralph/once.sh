#!/bin/bash

issues=$(cat issues/*.md 2>/dev/null || echo "No issues found")
commits=$(git log -n 5 --format="%H%n%ad%n%B---" --date=short 2>/dev/null || echo "No commits found")
prompt=$(cat ralph/prompt.md)

# Windows limits command length, so write the context to a file instead
printf "Previous commits:\n%s\n\nIssues:\n%s\n\n%s\n" "$commits" "$issues" "$prompt" > ralph/context.md

claude --model sonnet --permission-mode acceptEdits \
  "Read ralph/context.md in full and follow the instructions in it."