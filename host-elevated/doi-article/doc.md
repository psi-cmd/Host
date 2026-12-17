Factory-backed DOI article reader over the operator's shared authenticated Camoufox profile.

Single article: fetch(doi, opts). ACM may use poll(doi) for its eReader path.

Batch article reading is autonomously scheduled. submitMany(dois,{concurrency=6,timeoutMs=60000,settleMs=5000,tickMs=500}) performs cache preflight, dispatches the initial concurrency window, starts a background scheduler owned by the loaded capability, and returns immediately. The scheduler continues across host_apply calls: it harvests parseable results, silently lets incomplete parser outputs settle, fills freed concurrency slots, and runs until the batch is done, failed, or cancelled. pollBatch(batchId) is observation-only; it does not advance scheduling. collectBatch(batchId) returns status while running and the ordered available results once terminal. cancelBatch(batchId) closes active pages/jobs.

Persistent caches: canonical DOI URL and normalized StructuredArticle. Raw HTML is opt-in only via keepRaw:true; reparseRaw:true consumes an existing raw snapshot if present. Only status:'ok' enters normalized cache. Normalized cache versioning follows parser code rather than scheduling/cache plumbing.

Supported publishers: Wiley, Springer, Nature, IEEE, ACM, ACS, RSC, AIP, IOP, AAAS Science, PLOS, Frontiers, ScienceDirect, Cambridge Core, APS / Physical Review, Oxford Academic, MDPI. Browser verification remains owned by the Host browser substrate.

Access: results carry `access {openAccess, fullAccess, institutional}` as the publisher page shows it. A non-`ok` result without full text that is not open access also has `fullTextMissing:true` and `accessHint`; the usual cause is missing subscription or institutional access in the shared profile, but a parser gap looks the same. When a bot check or an institutional sign-in page stands in front of the article, fetch and batch results have status `verification-required` or `sign-in-required` with `resolvedUrl` and `hint`.

A person can clear either in the shared Camoufox profile: `await doi.openSignIn(result.resolvedUrl)` restarts it headed and opens that page; afterwards `await doi.setHeadless(true)` and fetch again with `{refresh:true}`. The restart closes pages of running batches and other flows on that profile; batch jobs whose pages closed finish as `source-not-ready`, and ACM jobs restart on the next poll.
