Factory-backed DOI article reader over the operator's shared authenticated Camoufox profile.

Single article: fetch(doi, opts). ACM may use poll(doi) for its eReader path.

Batch article reading is autonomously scheduled. submitMany(dois,{concurrency=6,timeoutMs=60000,settleMs=5000,tickMs=500}) performs cache preflight, dispatches the initial concurrency window, starts a background scheduler owned by the loaded capability, and returns immediately. The scheduler continues across host_apply calls: it harvests parseable results, silently lets incomplete parser outputs settle, fills freed concurrency slots, and runs until the batch is done, failed, or cancelled. pollBatch(batchId) is observation-only; it does not advance scheduling. collectBatch(batchId) returns status while running and the ordered available results once terminal. cancelBatch(batchId) closes active pages/jobs.

Persistent caches: canonical DOI URL and normalized StructuredArticle. Raw HTML is opt-in only via keepRaw:true; reparseRaw:true consumes an existing raw snapshot if present. Only status:'ok' enters normalized cache. Normalized cache versioning follows parser code rather than scheduling/cache plumbing.

Supported publishers: Wiley, Springer, Nature, IEEE, ACM, ACS, RSC, AIP, IOP, AAAS Science, PLOS, Frontiers, ScienceDirect, Cambridge Core, APS / Physical Review, Oxford Academic, MDPI. Browser verification remains owned by the Host browser substrate.
