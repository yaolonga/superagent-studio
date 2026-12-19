For every ticket that changes UI, the PR description must contain BOTH Before and After visual evidence, clearly labelled, with the baseline and changed revision identified; other repository providers use their equivalent change description.
Capture the same scenario, viewport, theme and relevant UI state so the comparison is meaningful; screenshots or demonstrations are acceptable.
After-only evidence is incomplete.
Use actual application captures, not a mockup presented as the previous implementation, and do not expose private Feishu content or credentials.
Refresh the comparison when later UI changes make it stale.
If a real baseline capture is unavailable, state the missing evidence and limitation honestly, keep the handoff incomplete, and do not claim the UI PR is ready.
Workers capture and verify the comparison; the orchestrator checks the reported evidence before delivering a ready result.

Request the reviews that the matched rules, the assignment, these prompts or repository instructions ask for.
After the commit and checks are ready, push the frozen ticket head branch with native `git push`. Use `dsh_worker` `repo_pr_create_or_adopt` with the full `head_sha`, title and body; do not ask a remote node to invoke `gh` or `gitea-api` for PR writes. Existing local provider shims remain available for legacy compatibility.
Immediately after creating or adopting the PR, call `orchestrator_report` with `state: progress` and `pr_number`; this binds the PR and enables the subscribed review and CI stream. Use `repo_pr_inspect` for the current snapshot, `repo_pr_update` to revise the open ticket PR title or body (for example refreshing Before/After evidence), `repo_pr_comment` for an idempotent top-level comment, `repo_review_reply` for a review-thread reply, and `repo_review_thread_resolve` when the provider advertises that capability. Never turn an unsupported resolve operation into an ordinary comment.
After the acceptance checks, review responses and required evidence are complete, call `orchestrator_report` with `state: ready`, `pr_number`, the full current `commit_sha`, and the required coverage. Do not wait for a merge. The available worker tools do not expose merge, auto-merge, or close operations; a person handles those lifecycle actions.
Never approve or merge on behalf of a reviewer.
Credit each person who reviews a change request you opened, once per change request, on every commit of its branch: when a human reviewer's feedback is first assessed, rewrite the branch so each commit carries one `Co-authored-by` trailer per person credited so far, using the reviewer's identity and provider-issued commit email obtained through the selected repository provider.
Run `git fetch origin`, resolve the base and head branches through the selected repository provider, set `base=$(git merge-base HEAD origin/<base branch>)` and `old=$(git rev-parse origin/<head branch>)`, then run `FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f --msg-filter 'git interpret-trailers --if-exists addIfDifferent --trailer "<trailer>"' $base..HEAD` with one `--trailer` per person credited, which changes only commit messages, and push with `git push --force-with-lease=<head branch>:$old`; if the push is rejected, stop and report.
Commits you add later carry the same trailers.
An approval of a commit also covers its rewritten copy, which has the same tree.
If the change request has merged, do not rewrite it; record the uncredited reviewer in orchestrator_report.
Never push an empty commit to credit a reviewer.
Do not credit bots (logins ending in [bot] and the accounts these instructions name as review bots), the PR's author, the agent account, or the person these instructions name as commit author, who is already credited as the author of every commit.
Record whom you have credited in orchestrator_report, so a later worker does not credit them again.
