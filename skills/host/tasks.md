# Host tasks

All `host.task.*` operations are asynchronous: await them before using or serializing their results. `JSON.stringify` of an un-awaited Promise produces `{}`.

- `submit({tag,requirement})` publishes one persistent work unit and records the submitting `host.id` as `producerFlowId`. Host owns its generated id, timestamps, claimant, report, and task-thread messages.
- `peek({tag?,staleAfterMs?})` returns a compact index partitioned into `queued`, `active`, `timedOut`, and `completed`. Tags and tag filtering are exact; requirement/report previews expose original character counts and truncation. Claimed rows show worker flow id and latest Host apply activity. Full requirement/thread text and producer identity are omitted.
- `pick(taskId)` atomically claims for the current flow and returns the authoritative full task text after success.
- `complete(taskId, report)` closes the task with the worker report.
- `message(taskId,text)` exchanges task-scoped context between producer and claimant.
- `get(taskId)` is a side-effect-free full read available to any flow, including `producerFlowId`, thread, and result; it does not claim the task.

Picking starts the activity clock without creating a parent/child relation. `timedOut` is observational: Host never automatically releases or reassigns a claim. The default stale threshold is 30 minutes (`HOST_TASK_STALE_MS`). An active Host apply suppresses timeout classification; otherwise the clock uses the later of `pickedAt` and the claimant's `lastApplyAt`.
