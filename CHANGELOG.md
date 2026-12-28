# Changelog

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
