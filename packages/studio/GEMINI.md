# Development Conventions

- **Do NOT push (`git push`) or deploy to remote servers automatically after completing development.** Wait for the user to test and confirm before pushing.
- Use Chinese for non-technical prose in user responses.
- On Windows PowerShell 5.1, use `; if ($LASTEXITCODE -eq 0) { ... }` instead of `&&` when chaining commands.
