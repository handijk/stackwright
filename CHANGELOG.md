# Changelog

## 0.2.0

A failure that changed what a task did, or what its result is worth, no longer ends in the container log
alone: it is in the task's record and result, in the state, and in `/health`.

### Fixed

- A rollback that did not go through was one log line, and the result read "not landed after N attempts"
  while the remote's main still held the commit whose deploy had failed. When the remote refuses the push
  that rewinds main, when the deploy of the rollback itself does not report done, or when the remote cannot
  be read after a failed deploy (then nothing is forced), and no later attempt lands, the task's `error`
  says where main was left and the state says `action_required`.
- The mirror was pushed after the result had gone out, and a refused push was one log line. It is pushed
  before the result now: a task that landed while the mirror refused is `completed` with an `error` that
  says so, and the state says `action_required` until a later landing has pushed the mirror again.
- Work the agent left uncommitted was removed unseen and the commits landed without it (a new file that
  `git commit -am` leaves out), and an agent that edited and never committed read as `no-changes`. An
  attempt that stops with changed or untracked files now lands nothing: the list goes back to the agent,
  which commits or removes it, and after the last attempt the task fails with that list. A clean tree
  without a commit is still `no-changes`. What a check wrote into the clone is removed, and the log says
  what it was. What an aborted attempt had not committed is listed in the log and for the next attempt.
- `action_required` was cleared by the next task that started, whoever sent it. It now stays until a task
  lands, also while other tasks run (the message carries both) and over a restart: the sentence is on the
  record of the task it came from, as `escalation`.
- Task records that could not be written were one log line, and the task went on without a record: after
  a restart it answered 404, or was reported a second time from an older file. `POST /tasks` now answers
  `500` and does not take the task, and the state says `action_required` with the reason for as long as
  it lasts. A task already under way goes on and hands its result out.
- A check's time limit ended the shell and nothing the shell had started, and stackwright then waited for
  whatever still held the output: a stalled install kept the task `running` and the queue behind it for
  ever. A command with a time limit now runs as a process group that is ended as a whole, the wait ends
  with the command, and the check's output starts by saying that it ran into the limit.
- Task records that could not be read at start were logged and then overwritten by the next write. The
  file is now moved aside (`tasks.json.unreadable-<time>`) and the state says that tasks in flight before
  the start are not reported.
- A failure of stackwright itself around a task (before its first step, or while its result was handed
  out) left the task `running` for ever with one log line. The task is failed with what was thrown and
  reported like any other; a task that had its outcome keeps it, and the state says that its result could
  not be handed out.
- Git answers that were also the failure value: commits and changed files that could not be listed read
  as "none" (no check ran), a failed `reset` or `clean` left the previous task's files for the next one, a
  failed checkout before the rollback moved the task branch instead of main, any git error read as "not
  on main", and a remote that could not be fetched was answered from the clone's stale copy. Each of
  these now fails the task with what git said. After a restart with a remote that cannot be asked, a task
  whose branch is not on the clone's copy of main is failed as "not known", not as "did not land".
- A webhook that never took a result was three log lines. The record now says `webhook_taken: false`
  and the state says `action_required`.
- An MCP server Claude Code could not use when a run started (`failed`, `needs-auth`) was not mentioned
  anywhere: it is in the log and at the end of the task's `summary`.
- A command ended by a signal was worded "after N ms" whenever it had a time limit, whoever ended it.

### Changed

- The state: `action_required` can come with `tasks` and a message that also names the tasks in flight.
  A reader that took `action_required` to mean "nothing is running" should read `tasks`.
- The system prompt tells the agent to stop with a clean `git status`.
- `npm test` gives every test two minutes, and `Tasks.idle(ms)` rejects with what is still in flight
  instead of waiting for ever: a task that never ends fails a test run, it does not hang it.

### Added

- `GET /health`: `status` and `message` (the state's, for a reader without a broker), `results_untaken`
  while the broker has not taken results, and `mqtt: {connected, error}` for the connection to the broker.
  The log says once when that connection is gone.
- On the task record: `escalation` and `webhook_taken`.

## 0.1.3

### Fixed

- A task that a restart caught before its first commit was reported as completed ("landed; the result
  was lost to a restart"): its branch still pointed at the commit it was made from, and that commit is on
  main. The record now keeps that commit (`branched_from`), and such a task is failed. A record written by
  an older version counts as landed only when it lists commits.
- A task that did land before a restart now says, in `error` and `summary`, that the deploy's verdict is
  not known when `deployDonePattern` is set: the restart cut the push off before its answer was read.
- An attempt that was aborted at the time limit after it had committed went on to the checks and the push,
  and the result read "Landed on the first attempt". An aborted attempt is now a failed attempt whatever it
  committed: nothing of it is checked or pushed, its commits stay on the branch for the next attempt, which
  is told so, and when it was the last attempt the task fails with the abort as its last failure.
- A result published on MQTT while the broker or its reader was away reached nobody, and nothing said so.
  Results are now published at QoS 1 and followed until the broker has acknowledged them: the log says when
  one waits, the record says `result_taken`, the state lists `results_untaken`, and the next start publishes
  again what the broker never took. A subscriber with a persistent session gets the results it missed; a
  result can arrive twice, so `task_id` is the key. Stopping stackwright with a result still out does not
  wait on the broker: after two seconds the connection is ended by force.

### Changed

- What an aborted attempt had not committed is discarded before the next attempt, also when it had
  committed nothing; the prompt of the next attempt says so.

## 0.1.2

### Added

- `cost` on the task record and in the delivered result: Claude Code's own estimate (dollars, and tokens
  per model), added up over the attempts. A subscription run reports it too, as what the task would have
  cost on an API key.

## 0.1.1

### Added

- stackwright on npm, published by the release workflow with provenance: `npx stackwright` runs it without
  a container.
- The arm64 image next to amd64.

## 0.1.0

### Added

- The loop of a task: a branch from the deploy remote's main, the agent (Claude Code through the Agent SDK),
  the checks on the files the commits touch, the replay on the current main, the fast-forward and the push
  that deploys, the mirror push; attempts that resume the agent's session with the failure in front of it;
  the rollback of a deploy the remote reported as failed, unless someone else pushed in between.
- The HTTP API: `POST /tasks`, `GET /tasks`, `GET /tasks/<id>`, `GET /health`, an optional bearer token.
- Results over a webhook (retried) and MQTT; the state retained on MQTT.
- Credentials as Claude Code reads them (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`), `agent.auth` to pin
  one, and Claude Code's own `setup-token` login over HTTP when `api.setupToken` is on.
- Recovery after a restart: a task whose branch landed is completed, one caught mid-flight is failed.
