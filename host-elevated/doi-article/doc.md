DOI article reader over the operator's shared authenticated Camoufox profile.

Await `fetch(doi, opts)` for one article, including the ACM eReader. For an explicit ACM progress snapshot use `fetch(doi,{wait:false})` and advance a pending read with `poll(doi)`.

Await `fetchMany(dois,{concurrency:6,timeoutMs:60000,settleMs:5000,tickMs:500})` for a batch. Options are optional. The timeout applies per article. The returned `results` array contains `{doi,result}` entries in first-input order, with duplicates removed. Check each article's status. Host tracks the completed count. If the edit is still running, collect its execution. Cancelling the execution stops scheduling and closes its batch pages.

For an independently managed batch, retain the capability in `host.ns` and call `submitMany(dois,opts)`. It returns a batch ID immediately. `pollBatch(id)` delivers newly completed items. `collectBatch(id)` returns a summary while running and the ordered available results once terminal. `cancelBatch(id)` stops that batch.

Persistent caches: canonical DOI URL and normalized StructuredArticle. Raw HTML is opt-in only via keepRaw:true; reparseRaw:true consumes an existing raw snapshot if present. Only status:'ok' enters normalized cache.

Supported publishers: Wiley, Springer, Nature, IEEE, ACM, ACS, RSC, AIP, IOP, AAAS Science, PLOS, Frontiers, ScienceDirect, Cambridge Core, APS / Physical Review, Oxford Academic, MDPI.

Access: results carry `access {openAccess, fullAccess, institutional}` as the publisher page shows it. A non-`ok` result without full text that is not open access also has `fullTextMissing:true` and `accessHint`; the usual cause is missing subscription or institutional access in the shared profile, but a parser gap looks the same. When a bot check or an institutional sign-in page stands in front of the article, fetch and batch results have status `verification-required` or `sign-in-required` with `resolvedUrl` and `hint`.

A person can clear either in the shared Camoufox profile: `await doi.openSignIn(result.resolvedUrl)` restarts it headed and opens that page; afterwards `await doi.setHeadless(true)` and fetch again with `{refresh:true}`. The restart closes pages of running batches and other flows on that profile; batch jobs whose pages closed finish as `source-not-ready`, and ACM jobs restart on the next poll.
