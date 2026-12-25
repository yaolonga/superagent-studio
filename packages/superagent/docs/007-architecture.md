# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[ExecutionService]
  executor -->|embedded| dsh[EmbeddedDshDriver / DshExecutor]
  executor -->|hosted| hosted[HostedAgentDriver / AgentHost]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the state directory, opens the Store and builds each component. If construction fails, it closes the Store and releases the lock.

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, starts Policy syncs, resumes interrupted Assignments, and starts passes and effects. `ready` marks completion of startup.

Shutdown cancels turns, waits for passes, effects and agents, restores the process environment, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into main-Session messages. `eventNotice` handles domain notices; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareTicket`, `now` and `emit`.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions and first Assignment, the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes, resume and the messages a resume refuses, retry, restart, stop and end, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement, the answer, the result, the blocker notice and the attention message, each by the rule that allows it | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow a Source Thread, such as a pull request's, with `own` when the Ticket opened it. Binding a closed Thread again reopens it |
| Sources | `threadClosed(thread, outcome, at)` | Records the close for each open Ticket following the Thread. `followsDone` requires every Thread the Ticket opened to close, or all followed Threads if it opened none. The latest relevant close supplies the outcome (`merged` or `closed`). `unfinished` holds completion for outstanding work, authorization, follow-ups or required review |
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `prepareAcceptance(triggerId, outcome)` | Retrieves an earlier acceptance for replay or supplies the Trigger batch, strength, Eval identity and acceptance key for dispatch planning |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session | `reviewTicket(ticketId, decision, note?, reportVersion?, evidenceFingerprint?)` | Reviews the current `ready` Report as `main` when Policy allows |
| People | `reviewTicketFromPanel(ticketId, decision, note?, reportVersion?, evidenceFingerprint?)` | Reviews the current `ready` Report as `panel`, including when manual review is required |
| Main Session, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result`, `blocker` or `attention` |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Records delivery to the current Assignment separately from the worker's consumption of the Inputs |
| Executor | `inputsRead(ticketId, inputIds, at?, turn?)` | Records `readAt` and, when available, `readTurnId`. Embedded Sessions emit `user/message` on history insertion. Hosted attempts supply `consumed` evidence; recovery of older attempts without such events may match `turn-observed` to a completed turn. The follow-up's disposition is a separate fact |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records the Report and its questions. `dropped` ends the Ticket. A versioned `ready` Report can complete it once the result is current, any required review passes and the followed Threads permit completion |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId)` | An Assignment was running when the host stopped: one interrupted mid-work, or one that received an Input after its latest Report, starts again with a recovery note and the Inputs delivered to it that its Executor Session did not take, as a retry does; one that had reported since keeps its Session. The DshExecutor reports each at start (`resume`), oldest Ticket first, and queues again a launch that waits |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message has arrived since. Automatic Inputs and failed launches remain held while this is true.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Acknowledged, answered and handed-back messages are excluded. For older records without acknowledgement dispositions, the outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `ticket.resumed`, `ticket.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` into notices. A human `trigger.received` delivered to Tickets becomes a follow-up relay. `pullEndNotices` sends one chat notice, using a stable id, when a Ticket ends merged or closed. Other events currently have no consumer.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and its Executor Session is named after it (`workerSessionId` in `src/executor/dsh.ts`).

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `execution`, what the Executor chose (`name`, `directory` and `assignment`); `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

An Input that carries a Trigger records whether a person wrote it, which `waitsForPerson` reads. A Thread also lists in `context` the subscribed Tickets that follow it only for context, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor acknowledged or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Outside auto mode, an inferred accept becomes a “would accept” record.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets` and `decisions`, each with `get`, `save` and list queries. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 migration converts older supported records at startup.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `launch` | DshExecutor | Launches a pending Assignment: prepare command, Executor Session, assignment message | The free worker slots, none while paused | A passing failure of the model provider or the network runs again after 5 s doubling to 300 s, three times; any other failure, and a failed prepare command, fails its Ticket. One held by a pause or by full worker slots tries again after 5 s |
| `delivery` | DshExecutor | Hands a Ticket's waiting Inputs to its running Assignment, in order | 4, none while paused | 2 s doubling to 60 s; one that waits for a worker slot tries again after 2 s |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries. Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### DshExecutor

`DshExecutor` (`src/executor/dsh.ts`) provides one Session and directory per embedded Ticket. `start` and `deliver` enqueue `launch` and `delivery` effects. `stop` cancels the turn through `Store.afterCommit`, so a rolled-back end does not stop the worker.

`prepare(ticket, outcome)` supplies the Engine's `prepareTicket` hook: short name, directory and `ticketExecution` assignment text. `workerSessionId(ticket.id)` derives the Session id.

Transient provider and network failures get three retries. Launches use effect backoff; failed turns receive continuation messages after 15, 30 and 60 seconds. `inputMessage` renders each Input from current Ticket state, and `mandateInstructions` adds the matched-rule limits for inferred work.

`install` subscribes to Session events; `dispose` unsubscribes. A turn end normally reports waiting, except after readiness or while human action is required. Errors report failed. At startup, `resume` reports interrupted Assignments through `assignmentInterrupted` and requeues pending launches that do not wait for a person, oldest Ticket first.

### Routing and worker capacity

The main Session shares one `RouteQueue` across overlapping calls to `orchestrator_route` and `orchestrator_eval_decide`. It runs up to four independent decisions concurrently. A decision waits behind earlier ones sharing its Trigger, Thread or Ticket. Accepting an Eval reserves every Thread referenced by the batch and the future Ticket id, so a later attach or stop cannot overtake it. For direct accepts the id depends on commit time; only unresolved targets need this extra wait. Waiting preserves dependency order without using a slot.

Explicit and inferred accepts both use `ExecutionRouter.accept`. Between `prepareAcceptance` and `decide`, `planDispatch` runs discovery and any model call outside the transaction. The router rejects a replaced Eval and returns an earlier acceptance on replay. The Engine checks the acceptance key, deadline and Policy before committing. Cancellation stops uncommitted work. Each commit wakes its own launch through `Effects.enqueue`; the extra evaluation pass waits until the queue drains so it cannot replace a direct request still being routed.

The dispatch trace separates `queueMs` (time before the decision could run) from `elapsedMs` (selection, including discovery). Optional `modelMs` is part of selection time; a rule match needs no model call. For comparable new targets the selector can prefer spare capacity. `nodeRunning` and `nodeCapacity` cover the whole remote node and may be unknown; `profileRunningOnNode` counts only this Profile's share. Later Inputs retain the saved target.

`WorkerSlots` counts running and reserved Tickets once each across embedded and hosted drivers in one Profile. It reserves synchronously before launches and wakes. A person's message or status request can use one extra slot beyond `executor.maxWorkers`. `ExecutionService.activeCount` supplies panel load.

The remote AgentHost's ledger enforces `maxConcurrentAttempts` (default 4) across Profiles, including priority wakes. After checking replay, fence and ordinal, it checks capacity and reserves an attempt synchronously. Accepted, executing or uncertain starts and submits count, as does work whose stop is unconfirmed. Replays do not consume another slot, and cancellation can proceed at capacity. A disconnect or a lone `turn.ended` does not free the slot.

On `NODE_CAPACITY_EXHAUSTED` the node has not admitted the command or consumed its ordinal. The hosted driver releases the Profile slot, preserves the target, attempt and command, and defers with `Later` and jitter without counting a provider failure. A submit waiting on a still-busy previous turn retains that turn's slot and workspace protection. Ticket details expose the node, start time and command kind in `capacityWait`. Before replay the driver restores writer protection; an uncertain receipt requires reconciliation with the original node.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch.

`assessmentOutcome` converts the model's answer. Inferred accepts use the same routing queue and dispatch checks as explicit requests. The four concurrent assessment effects deliver candidate cards; that limit is independent of the four routing slots.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

Every save declares its origin: `panel`, `tool` or `sync`. Only `panel` can change the execution environment, `executor.manualReviewOnly` or fields listed in `SETUP_FIELDS` (`src/deployment.ts`). Enabling manual review forces `reviewGate` on.

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. `current`, `version` and `history` read them; `validate`, `preview` and `save(value, baseRevision, source)` check and save them. `compose` and `skills` build Session text.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages DeepSeek Harness Sessions for both roles. `ensure` creates a Session with its role's model. `install` follows agent events and registers prompts, skills and tools for managed Sessions.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify the main Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for the main Session |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Tool arguments of the main Session and the Executor Sessions into calls of the core classes, and their results into cards |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | GitHub and Feishu payloads into Triggers and Thread facts, and messages into CLI calls |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, CLI transport, the agent's process environment |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ExecutorToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.
- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Assignments | Engine |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Engine's messages and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, `worker` the DshExecutor, a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread` and `threadClosed`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Source-specific dependencies

Some generic modules still refer directly to GitHub or Feishu:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`.
- `src/app/resources.ts` reads the `feishu/` and `github/` originals; `src/app/cards.ts` uses `pullOf` for Ticket cards.
- Runtime sends `pullEndNotices` for merged or closed Tickets.
- Executor tools bind reported pull requests with `readPull` and `claimPull`, using the GitHub context exposed by Runtime.
- MasterAssessor reads repository files with `readRepositoryPath`.
- Sessions and Prompts register built-in skills only for GitHub and Feishu. Migration converts their schema-10 records.
- Setup probes only GitHub and Feishu account fields (`SETUP_FIELDS`). Only those Sources receive account setup problems through `SourceContext.problem`.


## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `resolveDeployment` and `resolveFeishuBot` read the repository and the accounts from the Source settings, each CLI run as Executor shells run it; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/navigation.ts` | Opens a DeepSeek Harness Session from the panel once the host's catalog lists it |
| `../core/src/model.ts` | The domain types, among them the typed Ticket and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `../core/src/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `../core/src/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `../core/src/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `../core/src/authorization.ts` | 依据原始 Mandate、当前策略及来源范围判断工单能否执行、恢复或交付 |
| `../contracts/src/studio-handoff.ts` | Studio 交接请求身份与附件数量、类型和大小约束 |
| `../core/src/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `../core/src/evals.ts` | `Evals`: the Evals of Threads and their Decisions |
| `../core/src/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs |
| `../core/src/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `../core/src/replies.ts` | `Replies`: the Engine's Channel writes |
| `../core/src/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `../core/src/errors.ts` | `UserError` and `USER_ERRORS` |
| `../core/src/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `../contracts/src/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `../core/src/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `../core/src/index.ts` | The core's exports |
| `../core/src/interaction/answers.ts` | Interaction answer resolution helpers for Source-originated questions |
| `../core/src/interaction/coverage.ts` | 校验工单需求清单的全量修订、逐项证据、验收条件引用和用户撤回依据 |
| `../core/src/interaction/model.ts` | Domain types and models for pending user interaction questions |
| `../core/src/interaction/pending.ts` | Pending question extraction and expiration helpers |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/activity-index.ts` | 项目库打开时建立消息到决策的反向索引；统计窗口按消息到达时间计算 |
| `src/app/workspace-read.ts` | 按执行器分类、定位工作区分页，仅取当页摘要和指定的尝试历史 |
| `../agent-host/src/ledger-transcript.ts` | 按执行尝试增量建立可淘汰的会话位置索引，按游标读原事件及本页回执 |
| `src/app/migration.ts` | The schema 11 migration: one step from schema 10 that writes every stored record in its current shape |
| `src/app/migration-12.ts` | The schema 12 migration: upgrades repository provider defaults and namespaces legacy Gitea Thread identities |
| `src/app/migration-13.ts` | schema 13 的仓库历史迁移：仅按可信来源证据为旧 GitHub 记录补齐仓库命名空间，保留无证据历史 |
| `src/app/migrations/execution-origins.ts` | 从触发或接受工单前的配置历史冻结执行仓库身份；证据缺失的旧 IM 工作区保持隔离 |
| `src/app/migrations/gitea-observations.ts` | 为旧版已开启的 Gitea 观察类型继承停机读取窗口，保留新开启类型的激活基线 |
| `src/app/devlog.ts` | Persistent structured development log store for diagnostic events and passes |
| `src/app/guard.ts` | Runtime safety guards and invariants across passes and deliveries |
| `src/app/watchdog.ts` | 独立于编排轮次定时巡检工单和队列，按异常的复查时间触发后续检查 |
| `src/app/watchdog/queues.ts` | 核对当前执行尝试的输入等待，检查积压的评估、回复、附件投递和取消确认 |
| `src/app/watchdog/incidents.ts` | 持久化每次异常的发现、升级和恢复记录，在同一事务内安排通知 |
| `src/app/watchdog/evidence.ts` | 核对当前执行归属，提取有长度限制的脱敏证据供语义巡检比较 |
| `src/app/watchdog/diagnosis.ts` | 调用无工具权限的模型，验证诊断结论及其证据引用，记录用量 |
| `src/app/watchdog/semantic.ts` | 按预算和工单冷却时间抽样，丢弃过期结论，诊断仅供查看 |
| `src/app/review-evidence.ts` | 将远端 PR、提交、检查结果和已发布产物绑定到工单报告版本，批准前重新核验 |
| `src/app/ci-trial/contracts.ts` | 约定 CI 试跑请求、隔离执行接口和可返回的结构化证据 |
| `src/app/ci-trial/policy.ts` | 面板与服务端共用的试跑授权规则，限定仓库、分支、检查项、命令参数和时限 |
| `src/app/ci-trial/index.ts` | 核实失败检查的来源，管理试跑去重、预算和重启后的清理，只记录证据 |
| `src/app/ci-trial/docker.ts` | 从本地 Git 镜像导出指定提交，在断网且有资源限制的 Linux 容器内执行授权命令 |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/executor-settings.ts` | 区分管理面板与模型可读的执行设置，按直连地址保留或清除凭据 |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/master-health.ts` | Monitors the main Session lifecycle and activity, surfacing stop, error and stall findings through health and Watchdog |
| `src/app/monitor-activity.ts` | Keeps a bounded, content-free stream of recent domain, Session and delivery activity for the execution monitor |
| `src/app/sessions.ts` | Sessions |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session |
| `src/app/delivery/authorization.ts` | Authorizes repository delivery against the live Ticket, Assignment, repository identity and current execution Attempt |
| `src/app/delivery/git-credentials.ts` | Resolves short-lived Git credentials only for the Profile's exact configured repository |
| `src/app/delivery/service.ts` | Ticket-scoped Forge delivery, with serialized writes, durable intents, ownership checks and retry recovery |
| `src/app/delivery/store.ts` | `DeliveryIntentStore`: SQLite persistence for idempotent PR delivery intents and receipts |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/remote-execution-authorization.ts` | 控制面根据账本校验远程连接的节点、Profile 和执行尝试，限制工具回调和网关操作 |
| `src/app/remote-artifact-path.ts` | 解析符号链接后，将远程读取范围限制在当前工单附件目录内的普通文件 |
| `src/app/report-artifacts.ts` | 按执行尝试校验报告产物，查询工单可用的文件，并将图片附加到会话 |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | The main Session's tools |
| `src/app/tools/route-queue.ts` | Shared four-slot queue for routing and Eval decisions, preserving Trigger, Thread and Ticket dependencies across calls |
| `src/app/tools/executor.ts` | An Executor Session's tools |
| `src/app/tools/devlog.ts` | Tools for reading and appending structured devlog entries |
| `src/app/tools/skill-env.ts` | Controlled skill environment manifest management (`skill_env`) and command runner (`run_skill_command`) |
| `src/app/interaction/source-answer.ts` | Routing answers submitted on Source channels back to Engine tickets |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits and one status per kind of failure |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/workspaces.ts` | Workspace and worker-session projections categorized by execution driver and provider |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/app/views/execution-monitor.ts` | Read-only execution-monitor projection of workers, routing targets, recent activity, health and Watchdog findings |
| `src/executor/dsh.ts` | DshExecutor：派工、输入投递、恢复与自动重试的生命周期，以及每次进入工作区前的仓库身份检查 |
| `src/executor/workspace.ts` | 缺失工作区的准备及失败边界，首次进入和复用目录均验证 Git 凭据配置 |
| `src/executor/background.ts` | A worker's background work in DeepSeek Harness, the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`): `runningJobs`, `untilQuiet`, `killJobs`, `collectJobs`, `stopSubagents`, `stopBackground`, `until`, and `cancelled`, the workers whose turn a stop of their subagents cancelled |
| `src/execution/application/workspace-identity.ts` | Derives and freezes the repository and branch identity of a hosted execution workspace |
| `src/execution/application/attachments.ts` | 内置及托管 Worker 共用的入站附件准备、逐项回执与必需项阻塞 |
| `src/execution/application/ticket-execution.ts` | Pure helpers: worker session naming (`workerSessionId`, `ticketOfSession`) and `ticketExecution` metadata for newly accepted tickets |
| `../contracts/src/index.ts` | Stage 1 execution driver, read port, and inspection interfaces decoupling control plane from drivers |
| `../contracts/src/agent-auth-terminal.ts` | 节点登录终端的能力声明、会话事件和请求参数 |
| `../contracts/src/agent-model-test.ts` | 智能体模型测试的请求、结果、时间和输出限制 |
| `../contracts/src/eligibility.ts` | 派工目标的可用性判定与原因 |
| `../contracts/src/hosted.ts` | Stage 2 hosted agent contracts: runs, fenced attempts, commands, events, recovery, and tool control |
| `../contracts/src/remote-protocol.ts` | Stage 3 JSON-RPC 2.0 remote agent protocol contracts, handshake, discovery snapshots, and transport interfaces |
| `src/execution/application/execution-service.ts` | Application-layer `ExecutionService` routing per-ticket lifecycle and reads between embedded DSH and hosted drivers |
| `src/execution/application/hosted-driver.ts` | Thin `HostedAgentDriver` coordinating hosted runs, `WorkerSlots`, workspace locking, and `ExecutionGateway` |
| `src/execution/application/hosted/capacity.ts` | Persists waits for node capacity or a previous turn, defers retries and restores workspace protection before replay |
| `src/execution/application/hosted/inputs.ts` | Hosted turn input formatting, attachment staging, devlog recall, and prompt hot-update builders |
| `src/execution/application/hosted/recovery.ts` | Startup reconciliation for hosted runs, reconciling active/orphaned attempts and resuming interrupted assignments |
| `src/execution/application/hosted/transcript-reader.ts` | Hosted `ExecutionReadPort` / `LegacyExecutionResourcePort` projections and synthetic user-entry enrichment |
| `src/execution/application/hosted/remote-start-command.ts` | Durable outbox and recovery for remote start commands whose RPC result may be lost |
| `src/execution/application/hosted/remote-submit-command.ts` | 远程追加输入前持久化命令，丢失回执时按原命令重投，从原事件游标继续监督 |
| `src/execution/application/hosted/observations.ts` | 从远程事件计算执行状态，保留近期证据摘要，跟踪断线、告警升级和恢复通知 |
| `src/execution/application/hosted/outcome.ts` | 按轮次判断报告是否有效，将结果回报与主会话通知一同提交 |
| `src/execution/application/hosted/watcher.ts` | 核验执行归属与输入已读凭据，将远程轮次结束事件的游标与重试计划或处理结果一同提交 |
| `src/execution/application/hosted/workspace-recovery.ts` | 派单前逐一核对历史写入者的执行身份和停止状态，阻止工作区并发写入 |
| `../agent-host/src/ledger.ts` | 持久化执行记录、命令、事件、输入、工具调用和本机停止核验记录，按执行代次隔离旧任务 |
| `src/execution/application/cleanup.ts` | Workspace locking and stale worktree TTL cleanup re-exported cleanly for application layer |
| `src/execution/application/messages.ts` | Assignment and input message formatting helpers for application layer |
| `src/execution/application/repository-origin.ts` | Deployment origin matching helpers for ticket launch and recovery |
| `src/execution/application/route-policy.ts` | First dispatch by rule, natural-language policy or default target (initially embedded DSH), with queue, selection and model timings |
| `src/execution/application/route-inventory.ts` | Filters eligible agents by task and reports capabilities, models, node capacity and Profile load |
| `src/execution/application/slots.ts` | Synchronous `WorkerSlots` reservations shared by embedded and hosted drivers within a Profile |
| `src/execution/application/target-resolver.ts` | Provider-agnostic `TargetResolver`, `negotiateCapabilities()`, and deterministic config revision digests (`R07`, `R10`) |
| `../contracts/src/transcript-page.ts` | Shared transcript tail-window pagination, tool call/result merging, and argument formatting helpers |
| `../agent-host/src/transient-error.ts` | Shared transient failure detector for network, rate-limit, and upstream model-provider outages |
| `src/execution/builtin-dsh/driver.ts` | `EmbeddedDshDriver` wrapping `DshExecutor` behind `ExecutionDriver` and `ExecutionReadPort` |
| `src/execution/builtin-dsh/worker-sessions.ts` | DSH worker session policy and prompt composition adapter |
| `../agent-host/src/agent-registry.ts` | `DefaultAgentRegistry` mapping external provider/connection pairs to adapters |
| `src/execution/agent-host/approval.ts` | 处理执行中智能体提出的权限申请及答复 |
| `../agent-host/src/host.ts` | `AgentHost` and `LocalExecutionGateway` managing command idempotency, attempt sessions, reconciliation, and events |
| `../agent-host/src/command-failure.ts` | Durable command failure recording and structured provider errors |
| `../agent-host/src/mcp-bridge.ts` | Per-attempt loopback HTTP + stdio JSON-RPC 2.0 MCP bridge for external hosted agents |
| `../agent-host/src/process-tree.ts` | Cross-platform process-tree supervision and termination (`kill -pid` on POSIX, `taskkill /T /F` on Windows) |
| `src/execution/agent-host/tool-service.ts` | `ControlToolService` enforcing host-bound Ticket/Attempt ownership, fences, guard policy, and deduplication |
| `../agent-host/src/transcript.ts` | Projects persisted `AgentHost` execution events and observation into paginated UI `TranscriptPage` entries |
| `../agent-host/src/remote/control-tool-service.ts` | Remote control tool calls routed through the agent host with ownership validation |
| `../contracts/src/connection-config.ts` | 解释监听、主动直连和 Hub 开关，规范化 WebSocket 地址，将旧单地址解析成连接列表 |
| `../agent-host/src/remote/direct/client-pool.ts` | 按地址增删主动直连的 AgentHost，独立进行握手、重连和状态跟踪 |
| `../agent-host/src/remote/ownership.ts` | 比对认证连接和账本记录中的控制面、Profile、节点和执行尝试，判定远程操作权限 |
| `../agent-host/src/remote/endpoint-ownership.ts` | 将控制面和 Profile 持久绑定到直连端点或 Hub 客户端，按绑定选择回调通道 |
| `../agent-host/src/remote/hub-client.ts` | SuperAgent 轮询 Hub 的节点清单，按节点身份建立并维护执行连接 |
| `../agent-host/src/remote/hub-host.ts` | AgentHost 向 Hub 注册并接受来自 SuperAgent 的转发连接 |
| `../agent-host/src/remote/json-rpc-peer.ts` | Bidirectional JSON-RPC 2.0 peer and loopback transport pair for remote execution |
| `../agent-host/src/remote/node-registry.ts` | Control-plane `RemoteNodeRegistry` for node handshake, discovery, `control.call`, and `events.batch` |
| `../agent-host/src/remote/gateway.ts` | `RemoteExecutionGateway` implementing `ExecutionGateway` over `RemoteNodeRegistry` |
| `../agent-host/src/remote/host-bridge.ts` | `RemoteHostBridge` adapting a host-side `ExecutionGateway` to a remote `RemoteTransport` |
| `../agent-host/src/remote/ws-transport.ts` | Zero-dependency RFC 6455 WebSocket server (`RemoteWsServer`) and Node 22+ client transport |
| `../agent-host/src/remote/cli.ts` | AgentHost 运行入口，启动监听、主动直连和 Hub 连接，并在退出时释放资源 |
| `../agent-host/src/remote/recover-interrupted.ts` | 独立 AgentHost 接收连接前核对上次中断的命令和执行，记录失败事件并保留未确认的工作区占用 |
| `../agent-host/src/remote/management/commands.ts` | 解析并分派 AgentHost 的进程、配置和本机管理命令 |
| `../agent-host/src/remote/management/agent-config-hub.ts` | 绑定 Hub 的节点身份、请求和配置回执 |
| `../agent-host/src/remote/management/agent-config-protocol.ts` | 节点智能体配置的版本、字段、请求和响应校验 |
| `../agent-host/src/remote/management/agent-config-store.ts` | 持久化节点智能体配置、修订号和操作结果 |
| `../agent-host/src/remote/management/agent-config-web.ts` | 本机管理页的智能体配置接口 |
| `../agent-host/src/remote/management/agent-config.ts` | 按适配器校验、应用节点默认值，解析每次执行的有效配置 |
| `../agent-host/src/remote/management/auth-terminal.ts` | 在目标执行机启动受限的 CLI 登录终端并管理会话生命周期 |
| `../agent-host/src/remote/management/managed-host.ts` | 装配独立节点的执行服务和管理功能 |
| `../agent-host/src/remote/management/model-test-command.ts` | 本机智能体模型测试命令入口 |
| `../agent-host/src/remote/management/model-test.ts` | 用隔离临时目录运行智能体模型测试并分类失败原因 |
| `../agent-host/src/remote/management/workspaces.ts` | 检查节点工作区的归属、状态和清理条件 |
| `../agent-host/src/remote/management/ui/agent-config.ts` | 节点管理页的智能体配置表单与操作反馈 |
| `../agent-host/src/remote/management/config.ts` | 解析配置路径，读写节点配置并确定稳定的节点 ID |
| `../agent-host/src/remote/management/providers.ts` | 复用本机执行器目录，探测节点程序、约束远程参数并发布当前可用的执行器快照 |
| `../agent-host/src/remote/management/legacy-config.ts` | 将旧版启动参数转换为 AgentHost 配置 |
| `../agent-host/src/remote/management/process.ts` | 按配置启动和重启前台或后台进程 |
| `../agent-host/src/remote/management/process-control.ts` | 通过本机 IPC 注册、查询和停止指定实例，同时核对配置路径和实例标识 |
| `../agent-host/src/remote/management/routes.ts` | 本机查看路由绑定，停机且没有未结束操作时允许迁移绑定 |
| `../agent-host/src/remote/management/state-lock.ts` | 用独立的 SQLite 锁避免不同配置同时占用同一状态目录 |
| `../agent-host/src/remote/management/stop-resolution.ts` | 停机后列出占用未明的执行，并按原执行身份和工作区在本机登记人工核验结果 |
| `../agent-host/src/remote/management/web.ts` | AgentHost 的本机 Web 管理页面与配置、进程操作接口 |
| `../agent-host/src/remote/management/ui/page.ts`, `script.ts` | 管理页的监听、主动连接和 Hub 表单，展示可达地址并控制进程 |
| `../agent-host/src/remote/workspace/git-worktree.ts` | 在执行节点按归属准备仓库镜像和工作树，复用前检查仓库来源 |
| `../agent-host/src/remote/artifacts/protocol.ts` | 声明产物上传版本、工具参数、文件大小限制和传输状态 |
| `../agent-host/src/remote/artifacts/chunk.ts` | 编解码二进制分块并校验上传 ID、偏移和长度 |
| `../agent-host/src/remote/artifacts/sender.ts` | 在发送端校验文件，计算摘要并根据接收进度续传 |
| `../agent-host/src/remote/artifacts/receiver.ts` | 将连接上的传输请求与二进制分块交给接收端存储 |
| `../agent-host/src/remote/artifacts/store.ts` | 持久记录传输进度，检查权限、配额和文件摘要，回收过期的未完成传输 |
| `../agent-host/src/remote/artifacts/downloader.ts` | 在执行端按执行尝试请求输入附件，将校验后的文件放入目标目录 |
| `../agent-host/src/remote/routed-gateway.ts` | `RoutedExecutionGateway` routing `ExecutionGateway` calls between local `AgentHost` and remote nodes by `ExecutionTarget` |
| `../agent-host/src/providers/registry.ts` | Explicit local provider registration catalog mapping Provider IDs to adapters, settings options, and runtime resolvers (`R13`) |
| `../agent-host/src/providers/configurations.ts` | 汇集内置智能体的执行配置定义 |
| `../agent-host/src/providers/runtime-inventory.ts` | 执行端程序探测与可用能力快照 |
| `../agent-host/src/providers/acp/provider.ts` | 将 ACP 目录条目注册为本机或节点可运行的执行器 |
| `../agent-host/src/providers/acp/session-discovery.ts` | 在临时目录探测 ACP 会话元数据，不发送模型请求 |
| `../agent-host/src/providers/acp/session-options.ts` | 从实时会话读取模型选项并校验切换回执 |
| `../agent-host/src/providers/acp/catalog.ts` | 节点可启动的 ACP 程序目录、固定参数、别名与探测选项 |
| `../agent-host/src/providers/acp/discovery.ts` | 从执行机环境中查找已安装的程序，按目录指定的方式检查版本和启动参数 |
| `../agent-host/src/providers/acp/adapter.ts` | 通过 ACP v1 在工单工作区执行一轮任务，绑定 MCP 工具、恢复会话并管理停止确认 |
| `../agent-host/src/providers/acp/transport.ts` | 处理双向 JSON-RPC 帧、响应匹配、流量控制和进程异常退出 |
| `../agent-host/src/providers/acp/updates.ts` | 将当前轮的 ACP 通知转换为输入回执、执行进展、工具记录与候选结果 |
| `../agent-host/src/providers/codex/adapter.ts` | `CodexAdapter` driving local Codex CLI via `exec --json` and `exec resume <UUID>` |
| `../agent-host/src/providers/codex/discovery.ts` | Read-only local Codex CLI discovery across env override, native `PATH`, and default install locations |
| `../agent-host/src/providers/codex/jsonl.ts` | `CodexJsonlDecoder` streaming UTF-8/CRLF JSONL decoder and event normalizer |
| `../agent-host/src/providers/codex/configuration.ts` | Codex 执行选项、默认值和面板字段 |
| `../agent-host/src/providers/codex/provider.ts` | 注册 Codex 运行时、模型测试和登录能力 |
| `../agent-host/src/providers/claude/configuration.ts` | Claude Code 模型与执行权限配置 |
| `../agent-host/src/providers/claude/provider.ts` | 注册 Claude Code 运行时、模型测试和登录能力 |
| `../agent-host/src/providers/codebuddy/discovery.ts` | 合并 CodeBuddy 账号与本机自定义模型，探测认证状态 |
| `../agent-host/src/providers/codebuddy/provider.ts` | CodeBuddy 启动、模型、配置和认证策略 |
| `../agent-host/src/providers/gemini/configuration.ts` | Gemini 模型、沙箱和审批选项 |
| `../agent-host/src/providers/gemini/provider.ts` | Gemini 启动与会话能力解析 |
| `../contracts/src/agent-defaults.ts` | 校验并合并智能体默认值和实例覆盖 |
| `../agent-host/src/providers/shared/registration.ts` | 适配器注册契约和通用运行时解析 |
| `../agent-host/src/providers/claude/adapter.ts` | `ClaudeAdapter` driving local Claude Code CLI (`claude -p --verbose --output-format stream-json --mcp-config --resume`) |
| `../agent-host/src/providers/claude/discovery.ts` | Read-only local Claude Code CLI, auth (`CLAUDE_CONFIG_DIR`/settings/OAuth), and model catalog discovery |
| `../agent-host/src/providers/claude/stream-json.ts` | `ClaudeStreamJsonDecoder` normalizer for `system:init`, `thinking`, `text`, `tool_use`/`tool_result`, and `result` events |
| `../contracts/src/canonical-digest.ts` | Deterministic canonical JSON hashing shared across `TargetResolver`, `LocalProviderCatalog`, and `AgentHost` (`R17`) |
| `../agent-host/src/providers/shared/cli-candidates.ts` | Shared OS-native CLI candidate lookup across env override, native `PATH`, and default install directories |
| `../agent-host/src/providers/shared/cli-presentation.ts` | 插件与 AgentHost 共用的执行器名称和内嵌 SVG 图标 |
| `../agent-host/src/providers/shared/cli-capabilities.ts` | 适配器和设置面板共用的 CLI 能力声明 |
| `../agent-host/src/providers/shared/discovery.ts` | Shared local CLI discovery vocabulary (`CliRuntimeStatusBase`), default `--version` probe, and `RuntimeStatusCache` with a shared in-flight probe |
| `../agent-host/src/providers/shared/jsonl-stream.ts` | Shared streaming UTF-8/CRLF JSONL line parser and bounded output formatting helpers |
| `../agent-host/src/providers/shared/turn-prompt.ts` | Shared external-agent prompt envelope and non-zero exit failure formatter |
| `src/infra/base-branch.ts` | Base branch resolution helpers across repository providers |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the configured repository and validated; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's process environment: command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/infra/until.ts` | 在操作完成、超时或运行时退出时释放等待计时器及监听器 |
| `src/sources/kind.ts` | The `SourceKind` protocol |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/secrets.ts` | Source 只写凭据契约：统一元数据、脱敏、配置状态、显式凭据变更及浏览器草稿清洗 |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub and Feishu polling share: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/repo/index.ts` | Unified repository Source kind (`github`) and plugin entry, exported as `./github-watch`, dispatching GitHub and Gitea strategies |
| `src/sources/repo/provider.ts` | Forge provider strategy schema (`github` / `gitea`) and base URL normalization |
| `src/sources/repo/identity.ts` | Canonical repository origin (`provider`, `baseUrl`, `repository`) extraction and comparison |
| `src/sources/repo/change-port.ts` | Selects the configured GitHub or Gitea repository-write adapter for the control plane |
| `src/sources/repo/changes/common.ts` | Shared Forge validation, write guards and deterministic idempotency markers |
| `src/sources/repo/changes/contract.ts` | Provider-neutral contract, capabilities, receipts and errors for repository writes |
| `src/sources/repo/changes/gitea.ts` | Gitea pull-request creation, update and issue-comment adapter with explicit unsupported review operations |
| `src/sources/repo/changes/github.ts` | GitHub pull-request, comment, review-reply and review-thread resolution adapter |
| `src/sources/repo/common.ts` | Shared repository helpers for CI check snapshots, thread naming, and idempotent reply markers |
| `src/sources/repo/review.ts` | 从部署指定的 GitHub 或 Gitea 读取差异与检查结果，前后核对 PR 以排除读取期间的变更 |
| `src/sources/repo/github/index.ts` | GitHub polling round: notifications, pull requests of open Tickets with CI, and subscribed Threads |
| `src/sources/repo/github/state.ts` | 按平台、站点与仓库身份隔离 GitHub 游标、通知重试、观察流及 CI 基线 |
| `src/sources/repo/github/trigger.ts` | Repository comments, reviews, Issue bodies, CI changes as Triggers, and namespaced Thread/channel addresses |
| `src/sources/repo/github/pull.ts` | The pull request rules (`claimPull`, `observePull`), closes reported to the Engine, and `pullEndNotices` |
| `src/sources/repo/github/channel.ts` | The GitHub Channel: comments and review thread replies, `sent` or `gone` |
| `src/sources/repo/github/read.ts` | CI snapshots, repository reads, `github/` resources, and `githubThreadContext` |
| `src/sources/repo/gitea/index.ts` | Gitea polling round: paginated notifications, observed issue/PR/comment/CI streams, and subscribed Threads |
| `src/sources/repo/gitea/streams.ts` | Gitea 独立观察流、分类启用基线、逐项摄取、取消传播及成功后游标提交 |
| `src/sources/repo/gitea/state.ts` | Gitea 通知、观察流、讨论及 CI 的类型化持久键，供轮询和升级迁移共用 |
| `src/sources/repo/gitea/client.ts` | Gitea REST API client with timeout and AbortSignal support |
| `src/sources/repo/gitea/pull.ts` | Gitea PR normalization into the shared `Pull` model |
| `src/sources/repo/gitea/channel.ts` | The Gitea Channel: idempotent issue/PR comment replies with origin validation |
| `src/sources/repo/gitea/read.ts` | Gitea contents, issue/PR reads, CI status snapshots, and thread context pagination |
| `src/sources/feishu/index.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/feishu/trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu/loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/sources/feishu/channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu/read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/feishu/image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/sources/dingtalk/index.ts` | The DingTalk kind and plugin entry, exported as `./dingtalk-watch` |
| `src/sources/dingtalk/client.ts` | DingTalk Stream/OpenAPI transport client |
| `src/sources/dingtalk/trigger.ts` | DingTalk messages as Triggers |
| `src/sources/dingtalk/loops.ts` | DingTalk event stream consumer and background loops |
| `src/sources/dingtalk/channel.ts` | The DingTalk Channel replies |
| `src/sources/dingtalk/read.ts` | DingTalk thread and message reads |
| `src/sources/dingtalk/image.ts` | DingTalk message image reads and MIME detection |
| `src/sources/media.ts` | Shared Markdown local image and file upload helpers for DingTalk and Feishu channels |
| `src/sources/inbound-media.ts` | 将钉钉、飞书和 Studio 的入站附件准备到工单工作区，区分瞬态重试和明确失败 |
| `src/sources/studio/index.ts`, `trigger.ts`, `ingress.ts` | Studio 来源配置、请求归一、签名校验与流订阅 |
| `src/sources/studio/attachments.ts`, `channel.ts` | 按摘要存取签名交接附件，持久化可重放的结果、产物引用及告警 |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Studio |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/studio-bridge.ts`, `studio.css` | Studio 内嵌面板的导航通信与样式 |
| `src/client/source-icons.tsx` | Self-contained Source icons for Feishu, DingTalk, GitHub and Gitea |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/page-buttons.tsx` | 工单及工作区的分页导航 |
| `src/client/workspaces/transcript-window.ts` | 保持翻页后的连续会话窗口，合并重叠记录，优先展示真实输入 |
| `src/client/env.tsx` | Skill environment variable editor and execution variable display page |
| `src/client/execution-monitor.tsx` | Interactive live execution map with worker, route, event and health inspection |
| `src/client/execution-monitor.css` | Layout and visual styles for the live execution monitor |
| `src/client/workspaces.tsx` | Workspaces tab: filter and select worktrees and execution attempts, then read the selected transcript |
| `src/client/workspaces/tree.tsx` | Main DSH session entry and its child Ticket workspaces, with each worker Session or hosted Attempt kept distinct |
| `src/client/workspaces/labels.ts` | Executor and Session labels shared by the workspace tree and transcript header |
| `src/client/workspaces/turn-cache.ts` | 轮询工作区时复用未变化的已完成轮次 |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, Inputs and Assignments |
| `src/client/ticket/questions.tsx` | Pending interaction questions panel section on Ticket detail page |
| `src/client/ticket/artifacts.tsx` | 按报告版本展示产物、下载文件并重试可恢复的投递 |
| `src/client/ticket/review.tsx` | 按需加载远端 PR 审查证据，报告变更时重置批准确认框 |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/settings/secret.tsx` | 只写凭据输入控件：空白保留、输入替换、显式勾选删除及仅内存保存提示 |
| `src/client/settings/execution-routing.tsx` | 编辑候选执行器、默认目标、自然语言策略和匹配规则 |
| `src/client/settings/direct-clients.tsx` | 编辑多台 AgentHost 的直连地址，按地址保留凭据、匹配状态并排除草稿中的直连 Token |
| `src/client/settings/cli-workers.tsx` | 本机和远程的 CLI 选择、可用状态、版本与刷新操作 |
| `src/client/settings/agent-options.tsx` | 按所选执行机和适配器声明展示模型与执行选项 |
| `src/client/settings/dispatch-preview.tsx` | 预览路由规则与候选执行目标 |
| `src/client/dispatch-record.tsx` | 展示工单派工依据与实际绑定 |
| `src/client/workspaces/session.tsx` | 工作区会话记录与操作界面 |
| `src/client/settings/remote-nodes.tsx` | 远程连接设置、节点探测与所选节点的执行器列表 |
| `src/client/settings/ci-trial.tsx` | 编辑分支 CI 试跑配置，单独启用授权或清除已保存的规则 |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Studio |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/locales/settings.ts` | 凭据设置与执行器审计的中英文扩展文案 |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text |

`src/sources/github.ts` and `src/sources/feishu.ts` are also the entries of the two Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch` and `./feishu-watch`. The bundle's `cordis.patch.yml` inserts the three plugins, with Feishu disabled.

## Tests

| Test | Covers |
| --- | --- |
| `../core/tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `../core/tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/profile-proxy.spec.ts` | Profile identity checks, connection authorization and forwarding of JSON-RPC and binary frames |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, health |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, and repository-scoped GitHub calls |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, and when it lets go |
| `tests/background.spec.ts` | Waiting for a worker's shell jobs and subagents: an end that woke it, and a host that stops |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for each role, and the shapes and checks of the other main Session tools |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, Tickets that change during deliveries and launches |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/settings-secrets.spec.ts` | 面板和模型读取脱敏、凭据修改权限、空值保持、失败保留旧值、显式删除与审计历史 |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/panel-cli-workers.spec.tsx` | 本机与远程执行器选择、离线与过期状态、刷新及策略保存 |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/panel-secrets.spec.tsx` | 浏览器凭据输入、显式删除、只在内存保留替换值，以及旧草稿清理 |
| `tests/panel-ci-trial.spec.tsx` | 试跑需单独授权，命令参数按原值保存，已保存的配置可清除 |
| `tests/panel-ticket-review.spec.tsx` | 报告变化时重置批准状态，忽略迟到的旧证据，核对语义巡检建议与用量展示 |
| `tests/markdown-lite.spec.tsx`, `studio-bridge.spec.ts`, `workspace-turn-cache.spec.ts` | 面板 Markdown 渲染、Studio 导航桥和工作区轮次复用 |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |
| `tests/devlog.spec.ts`, `tests/guard.spec.ts`, `tests/reliability.spec.ts`, `tests/review-gate.spec.ts`, `tests/watchdog.spec.ts`, `tests/worktree-cleanup.spec.ts` | Devlog persistence, runtime guards, reliability checks, review gate, watchdog and worktree cleanup |
| `tests/master-session-watchdog.spec.ts` | Main Session stop, error and stall detection integrated with Watchdog without self-relay |
| `tests/watchdog-semantic.spec.ts` | 巡检证据归属、模型失败隔离、跨重启预算、过期诊断及只读边界 |
| `tests/requirement-coverage.spec.ts` | 多项需求的修订与验收、撤回后重提、PR 提前合并、重试和旧报告隔离 |
| `tests/delivery-intent-store.spec.ts` | Durable Forge delivery intent and receipt state across SQLite reopen and schema upgrade |
| `tests/forge-change-port.spec.ts` | GitHub and Gitea Forge adapter contract for PR, comment, review and ownership operations |
| `tests/pull-delivery-binding.spec.ts` | Requires frozen repository and base-branch identity when binding delivered or observed PRs |
| `tests/repo-delivery.spec.ts` | Ticket-scoped repository delivery authorization, idempotency, retries and ownership protections |
| `tests/review-evidence.spec.ts` | GitHub 与 Gitea 的远端 PR 审查、报告和产物绑定、批准前复核以及旧报告退回 |
| `tests/ci-trial.spec.ts` | 试跑来源与授权、预算、沙箱隔离、超时清理和重启恢复 |
| `tests/dingtalk.spec.ts`, `tests/gitea.spec.ts`, `tests/gitea-cancel.spec.ts`, `tests/repository-origin.spec.ts`, `tests/sessions-skills.spec.ts` | DingTalk Source, Gitea strategy & cancellation, repository origin isolation, and dynamic Source skill registration |
| `tests/repository-isolation.spec.ts` | 仓库范围内的事件、Thread、PR 与状态隔离，以及 schema 13 只迁移有证据历史的边界 |
| `tests/execution-origin-migration.spec.ts` | 旧工单从历史配置和触发冻结执行身份，无法识别的 IM 工作区禁止自动复用 |
| `tests/execution-workspace-identity.spec.ts` | Hosted workspace branch identity and collision prevention across controllers, Profiles and Tickets |
| `tests/inbound-media.spec.ts`, `studio-source.spec.ts` | 入站附件失败、重试、签名交接与项目事件队列恢复 |
| `tests/managed-git-credentials.spec.ts` | Scoped control-plane Git credential lookup and malformed or unauthorized request rejection |
| `tests/remote-workspace-cleanup.spec.ts` | Safe remote worktree cleanup and authorized removal through the remote gateway |
| `tests/execution-boundaries.spec.ts` | 初次派工、投递、恢复与工作区复用时的仓库身份和 Git 配置检查 |
| `tests/execution-phase1.spec.ts` | Stage 1 execution driver boundary routing and contract purity |
| `tests/execution-routing.spec.ts` | 工单首次路由的规则优先级、默认目标和后续输入沿用已保存目标 |
| `tests/route-batch.spec.ts` | Independent launches, batch order, dependent decisions, shared routing limits, cancellation and stale Eval rejection |
| `tests/execution-hosted-profile.spec.ts` | 远程任务排队前必须保存明确的 Profile，本机运行兼容旧配置 |
| `tests/execution-hosted-resilience.spec.ts` | 终止与延迟启动的竞态、丢失确认后的重试、断线告警和重启后未结算轮次的恢复 |
| `../agent-host/tests/execution-ledger-ownership.spec.ts` | 账本持久化与读取执行归属，旧记录缺失身份时保持未知 |
| `../agent-host/tests/execution-node-capacity.spec.ts` | Direct and Hub admission races, load snapshots, replay, cancellation, overlapping turns and unconfirmed stops across restarts |
| `tests/execution-connection-config.spec.ts` | 独立连接开关和旧模式的解析 |
| `../agent-host/tests/execution-hub-client.spec.ts` | Hub 节点发现、身份绑定、协议不兼容及避免与直连节点争用 |
| `../agent-host/tests/execution-agent-host-management.spec.ts` | 本机多配置进程管理、实例身份和残留 PID 防误停 |
| `tests/execution-agent-approval.spec.ts` | 验证工具审批绑定和权限答复 |
| `../agent-host/tests/execution-agent-auth-terminal.spec.ts` | 登录终端能力协商与会话边界 |
| `../agent-host/tests/execution-agent-config.spec.ts` | 节点智能体配置校验、并发修订和恢复 |
| `../agent-host/tests/execution-agent-host-cli.spec.ts` | 节点进程 CLI 参数与操作行为 |
| `../agent-host/tests/execution-agent-host-workspaces.spec.ts` | 节点工作区展示和清理保护 |
| `../agent-host/tests/execution-agent-model-test.spec.ts` | 智能体模型测试的本机和 Hub 调用 |
| `../agent-host/tests/execution-codebuddy-discovery.spec.ts` | CodeBuddy 登录状态与模型目录合并 |
| `../agent-host/tests/execution-gemini-discovery.spec.ts` | Gemini 运行时、模型与认证探测 |
| `../agent-host/tests/execution-gemini-options.spec.ts` | Gemini 配置解析和执行参数 |
| `../agent-host/tests/execution-model-test-isolation.spec.ts` | 模型测试中的工具隔离、授权拒绝与会话模型确认 |
| `tests/execution-workspace-history.spec.ts` | 工作区历史与执行记录关联 |
| `tests/execution-monitor.spec.ts` | Content-free activity signals, worker states, routing targets and execution-monitor projections |
| `tests/panel-monitor.spec.tsx` | Monitor activity direction, worker placement, quiet state, refresh and patrol health presentation |
| `tests/panel-workspaces.spec.tsx` | 工作区面板展示与交互 |
| `tests/workspace-pagination.spec.ts` | 工作区与历史工单分页、深链和大数据集对照 |
| `tests/activity-index.spec.ts` | 统计口径对照、事务回滚、旧库重建和大历史窗口 |
| `tests/runtime-lifetime.spec.ts` | 会话释放、停止与恢复的生命周期边界 |
| `../agent-host/tests/transcript-pagination.spec.ts` | 长会话的新旧回放对照、游标、工具更新及缓存淘汰 |
| `../agent-host/tests/execution-agent-host-web.spec.ts` | 通过本机 HTTP 管理页编辑、停用和保存三种连接配置 |
| `tests/execution-multi-direct.spec.ts` | 通过真实 WebSocket 验证多节点并发、单独重连、同名冲突和不同 Profile 的权限隔离 |
| `tests/execution-remote-providers.spec.ts` | 远程节点执行器发布、探测刷新、选项边界与跨连接派工 |
| `tests/execution-agent-host-recovery.spec.ts` | 独立节点启动时处理受理后中断的命令，覆盖追加输入崩溃、结果补报和工作区防双写 |
| `../agent-host/tests/execution-agent-host-stop-resolution.spec.ts` | 人工核验的身份、目录和独占约束，审计记录持久化及重启后禁止旧命令重放 |
| `../agent-host/tests/execution-agent-host-routes.spec.ts` | Hub 地址变更、停机迁移和状态目录互斥，禁止其他客户端接管或迁移仍在运行的任务 |
| `tests/execution-remote-lifecycle.spec.ts` | 三条连接通道独立启停，直连握手超时后重新连接，关闭时等待尚在启动的监听器 |
| `../agent-host/tests/execution-remote-ownership.spec.ts` | 远程操作的控制面、节点、Profile 和执行尝试授权矩阵 |
| `tests/execution-runtime-remote-authorization.spec.ts` | 控制面按持久化归属授权回调，拒绝缺失身份或来自其他节点的操作 |
| `../agent-host/tests/execution-remote-routing.spec.ts` | 按完整执行尝试路由，归属不明或节点离线时禁止改投其他端点 |
| `../agent-host/tests/execution-remote-isolation.spec.ts` | 多个 Profile 的仓库镜像和工作树隔离，仓库不匹配时保护原目录 |
| `tests/execution-remote-watcher-resilience.spec.ts` | 用户通知和诊断回调同时失败时仍能继续轮询 |
| `../agent-host/tests/execution-artifact-upload.spec.ts` | 二进制产物续传、分阶段授权和同连接输入附件下载 |
| `../agent-host/tests/execution-remote-artifact-boundary.spec.ts` | 远程读取产物的节点归属、执行身份和内联数据限制 |
| `tests/remote-artifact-path.spec.ts` | 输入附件路径限制，禁止访问控制面状态文件及越界路径 |
| `tests/execution-wsl-windows.spec.ts` | 按需启用的 WSL 控制面与 Windows AgentHost 跨系统工单测试 |
| `tests/execution-remote-start.spec.ts` | Durable remote start dispatch, ambiguity, and cancellation recovery |
| `tests/execution-replay.spec.ts` | 托管输入按需恢复与全量回放对照、旧账本重开、终态轮次和隔离性能基准 |
| `tests/mcp-bridge.spec.ts` | Hosted MCP HTTP bridge normal calls and disconnect cancellation |
| `tests/execution-codex-runtime.spec.ts` | Codex JSONL decoding, ledger idempotency/fencing, MCP bridge, process-tree cancel, dual-driver routing, and runtime discovery |
| `tests/execution-claude-runtime.spec.ts` | Claude Code stream-json decoding, CLI/catalog discovery, MCP loopback config without argv token leaks, session resume, timeout/cleanup, and target resolution |
| `tests/execution-phase-a.spec.ts` | Phase A invariants (`R01`–`R06`), >500-event stream recovery, and `ControlToolService` guard boundaries |
| `tests/execution-phase-b.spec.ts` | Phase B executor verification (`R07`–`R10`): provider-agnostic adapter routing, capability rejection, command recovery, watcher filtering, and config consistency |
| `tests/execution-acp.spec.ts` | ACP 子进程握手、会话与进展、交互请求、错误、取消和停止确认 |
| `tests/execution-acp-matrix.spec.ts` | 对照命令目录，逐项通过模拟 CLI 子进程核对启动参数、环境和 ACP 执行结果 |
| `tests/execution-local-acp.spec.ts` | 从本机派工到 MCP 回报和待审查，覆盖原生会话加载与宿主上下文续轮 |
| `tests/execution-doubao.spec.ts` | Doubao provider registration, launch arguments, permission modes, model tests and auth terminal |
| `tests/execution-cli-providers.spec.ts` | 本机和远端注册表的一致性、安装探测、图标、路由绑定与刷新 |
| `tests/execution-remote-protocol.spec.ts` | Stage 3 remote JSON-RPC 2.0 protocol, node registry handshake/discovery, `control.call`, `events.batch`, and offline `RemoteExecutionGateway` tests |
| `tests/execution-hosted-codex.spec.ts` | End-to-end hosted turn lifecycle: waiting semantics, transient retries, attachments, hard timeout, input read sync, transcript pagination, and child cleanup |
| `tests/base-branch.spec.ts` | Base branch resolution rules across GitHub and Gitea configurations |
| `tests/panel-env.spec.tsx`, `tests/skill-env.spec.ts` | Skill environment UI editing, secret masking, manifest isolation, and `run_skill_command` execution |
| `tests/dingtalk/text.spec.ts` | DingTalk message text extraction and formatting |
| `tests/dingtalk/threads.spec.ts` | 多层引用在重启后仍直通原订阅工单，覆盖乱序、重复回调和会话隔离 |
| `../core/tests/interaction/core.spec.ts`, `tests/interaction/integration.spec.ts`, `tests/interaction/transport.spec.ts` | Core pending-question lifecycle, transport adapter, and end-to-end interaction flows |
| `tests/sources/interaction-context.spec.ts` | Interaction context extraction across Sources |
| `tests/gitea/api.spec.ts` | CI 状态与评论分页、同一 context 最新状态归并，以及跨分页取消 |
| `tests/gitea/poll.spec.ts` | 通知失败隔离、持久重试、各观察流启用基线与取消后游标不前移 |
| `tests/gitea/upgrade.spec.ts` | schema 13 为已启用的旧观察流继承停机窗口，保留新增启用类型、站点及子路径边界 |

`tests/fixtures/` contains the simulated DeepSeek Harness host in `host.ts`, the fake management API and page wrapper in `panel-server.ts` and `panel.tsx`, a resolved deployment in `deployment.ts`, and hosted routing tables in `execution-routing.ts`. Tests share the Git environment from `git.ts`, which names no repository, and the helpers in `async.ts`.

## Persistence

One SQLite file, `<stateDir>/orchestrator.sqlite`, which only the Store opens.

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, and those whose Executor acknowledged or answered it | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution, Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `decision` | Decisions, by Thread | Engine |
| `decision_trigger` | Rebuildable reverse lookup for the activity window, one pair per Trigger and Decision | Store startup and SQLite triggers on `decision` |
| `execution_event` | 本地账本按执行尝试和序号追加的原始事件；远端完整日志仍在相应执行节点 | ExecutionLedgerStore |
| `execution_event_replay_v1` | 仅恢复时按尝试建立的派生索引。保留回执、轮次、候选结果及每个新增区间末尾的序号和类型。最大序号仅表示已检查到哪里，不证明已读，缺表时可从原事件重建 | LedgerReplay |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Source state | GitHub 使用 `repository-state:<identity>:` 范围内的游标、重试和 CI 基线；Gitea 按站点与仓库保存通知和独立观察流状态；飞书保留主题已读位置。旧无范围状态仅在迁移证据充分时复制 |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` 只递增，当前为 13。数据库版本高于程序支持范围时拒绝启动；schema 10 至 12 分别由迁移模块在启动事务内逐步升级。仓库命名空间和执行身份只根据旧触发及配置历史证据迁移，无证据历史保留并禁止自动执行。

## Model-facing interfaces

### Main Session tools

The main Session exposes these orchestration tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Review a Report | `orchestrator_artifact_image`, `orchestrator_ticket_review` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Configure | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |

`orchestrator_route` accepts 1–20 decisions. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_eval_decide` accepts either one assessment or a `decisions` array of 1–20 assessments, never both. Independent items may commit out of order. `orchestrator_ticket_note` sends a fact as context, not authority.

### Report review

Read `ticket/<id>/result` for the current `report_version` and, when set, `manual_review_only`. Before approving a Report with a remote pull request or published artifacts, read `ticket/<id>/review/<report_version>` from offset 0 and pass its `evidence_fingerprint` to `orchestrator_ticket_review`. Inspect a published image with `orchestrator_artifact_image` using the version and artifact id from `ticket/<id>/artifacts`. Approval rechecks the evidence. Rejection requires a note and queues it as an Input for rework.

The Engine checks authorization, review policy and Report freshness again after evidence reads. With `manualReviewOnly`, only a person in the panel can approve or reject. The main Session still dispatches work and receives the approved result for delivery, including when a pull request remains open. A pending review appears in the panel's operator inbox only when the Report is actionable.

The entry point fixes the reviewer (`main` or `panel`). `review` holds the current decision and `reportReviews` retains the history with time, version, note and evidence fingerprint when available. Older records without a reviewer remain unattributed. The panel alone can use `approveClosedReport` to approve a still-current pending version on an older Ticket ended by its Executor as merged or closed. This preserves the original ending and worker lifecycle.

### Settings and Harness tools

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

The main Session also has DeepSeek Harness's `skill`, `bash`, `read`, `read_image`, `job_output`, `job_list` and `job_kill`. Avoiding code reads is a prompt rule, not a tool restriction.

### Presets and wait limits

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`). Shell commands and job waits return after 5 seconds. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or `WORKER_PRESET` for a worker.

The `noWait` guard in `src/app/sessions.ts` refuses main-Session shell commands that invoke `sleep` at a command position, shell `timeoutMs` above 30 seconds, and `job_output` waits above 5 seconds. Reports and job results arrive automatically, so waiting only delays incoming candidates.

Existing main Sessions on `standard` also need explicit timeouts for foreground commands and job waits; otherwise that preset's defaults hold the step for 60 and 30 seconds respectively. The host determines the current preset through `presetForSession`, falls back to the Session projection or header, and assumes `standard` if it cannot read the value.

### Executor tools

Each Executor has six application tools:

| Tool | Purpose |
| --- | --- |
| `orchestrator_read` | Read resources available to its own Ticket |
| `orchestrator_ack` | Acknowledge a request |
| `orchestrator_report` | Report progress or an outcome, binding a pull request under the pull-request rules |
| `orchestrator_thread_unrelated` | Drop an unrelated attached Thread, hand back its owned follow-ups and tell the main Session why |
| `orchestrator_thread_follow` | Subscribe to a related Thread for context and tell the main Session |
| `orchestrator_trigger_handback` | Hand back a message once, with a reason carried by its candidate |

A hand-back returns `queued: false` if another Ticket still owns the message, or this Ticket never owned it. For example, a bot message went to Eval independently.

The worker preset is defined in `cordis.patch.yml` and selected through `WORKER_PRESET`. `WORK_TOOLS` in `src/app/sessions.ts` retains available file, search, shell, job, web, skill, todo and subagent tools. Workers do not receive tools for asking or presenting to a person, changing the profile, scheduling work outside worker slots, starting or messaging other Sessions, or editing external documents. Tool calls are refused after the Ticket ends.

### Result shapes and assessment context

Single assessments return `{decision?, reason, ticket?}`. Both routing tools return `{results}` for a batch, preserving input order and each item's `trigger_id`. Explicit routing also returns `kind`. Once the batch passes the tool schema, an invalid or refused decision carries its own `refused` reason without stopping independent items.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept, assessment or `orchestrator_ack`.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/result`, `/artifacts`, `/review/<report_version>`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/…`, `github/…` | Original Source records, described in the Source skills |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md`.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Studio edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.

## Related references

- [003 Execution](003-execution.md)
