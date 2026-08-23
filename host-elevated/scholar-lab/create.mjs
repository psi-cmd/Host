export default async ({ host }) => {
  const BASE = 'https://scholar.google.com/scholar_labs/search?hl=zh-CN';
  const web = await host.browser.launch({ engine: 'camoufox' });
  const existing = web.pages();
  const page = existing.length ? existing[0] : await web.newPage();

  const parse = async (question, limit = 10) => page.evaluate(({ question, limit }) => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim();
    const turns = [...document.querySelectorAll('.gs_as_cp_tr')];
    let turn;
    if (question) turn = turns.find(t => clean(t.querySelector('.gs_as_cp_tq')?.textContent) === clean(question));
    else {
      turn = [...turns].reverse().find(t => clean(t.querySelector('.gs_as_cp_tq')?.textContent));
      question = clean(turn?.querySelector('.gs_as_cp_tq')?.textContent);
    }
    if (!turn) return { question: question || '', sessionUrl: location.href, status: 'pending', count: 0, results: [] };

    const results = [...turn.querySelectorAll('.gs_as_r')].slice(0, limit).map((card, i) => {
      const root = card.querySelector('.gs_r[data-cid]') || card.querySelector('.gs_r') || card;
      const titleA = root.querySelector('.gs_rt a');
      const pdfA = root.querySelector('.gs_ggs a');
      const citedA = root.querySelector("a[href*='/scholar?cites=']");
      const relatedA = root.querySelector("a[href*='related:']");
      const versionsA = root.querySelector("a[href*='/scholar?cluster=']");
      const citedMatch = clean(citedA?.textContent).match(/(\d[\d,]*)/);
      const summaryBox = root.querySelector('.gs_rs');
      const direct = summaryBox ? [...summaryBox.children].find(el => el.tagName === 'DIV') : null;
      return {
        rank: i + 1,
        scholarId: root.getAttribute('data-cid') || titleA?.id || '',
        title: clean(titleA?.textContent),
        url: titleA?.href || '',
        pdf: pdfA?.href || '',
        meta: clean(root.querySelector('.gs_a')?.textContent),
        summary: clean(direct?.textContent),
        highlights: [...root.querySelectorAll('.gs_asl li')].map(li => clean(li.textContent)).filter(Boolean),
        citedBy: citedMatch ? Number(citedMatch[1].replace(/,/g, '')) : null,
        citedUrl: citedA?.href || '',
        relatedUrl: relatedA?.href || '',
        versionsUrl: versionsA?.href || ''
      };
    }).filter(r => r.title);
    if (results.length) return { question, sessionUrl: location.href, status: 'ok', count: results.length, results };

    const visibleMsg = root => [...root.querySelectorAll('.gs_as_cp_msg')].find(e => e.getClientRects().length > 0 && clean(e.textContent));
    const msg = visibleMsg(turn) || [...document.querySelectorAll('.gs_as_cp_err .gs_as_cp_msg')].find(e => e.getClientRects().length > 0 && clean(e.textContent));
    if (msg) return { question, sessionUrl: location.href, status: 'error', error: clean(msg.textContent), count: 0, results: [] };
    return { question, sessionUrl: location.href, status: 'pending', count: 0, results: [] };
  }, { question, limit });

  const start = async (question, { newSession = true } = {}) => {
    if (newSession) await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    const input = page.locator('#gs_as_i_t');
    await input.waitFor({ state: 'visible' });
    await input.fill(question);
    await page.evaluate(() => document.querySelector('#gs_as_i_s')?.click());
    await page.waitForTimeout(250);
    return { question, sessionUrl: page.url(), status: 'submitted' };
  };
  const isTransientError = r => r?.status === 'error' && /^(出错了[。.!]?|Something went wrong[.!]?)$/i.test((r.error || '').trim());
  const retryVisibleError = async () => page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim();
    const visible = e => e.getClientRects().length > 0;
    const err = [...document.querySelectorAll('.gs_as_cp_err')].find(visible);
    if (!err) return false;
    const retry = [...err.querySelectorAll('a,button')].find(e => visible(e) && /^(重试|Retry)$/i.test(clean(e.textContent)));
    if (!retry) return false;
    retry.click();
    return true;
  });
  const waitShort = async (question, { limit = 10, waitMs = 7000, retryTransientOnce = false } = {}) => {
    const waitAttempt = async () => {
      const deadline = Date.now() + waitMs;
      let r = await parse(question, limit);
      while (r.status === 'pending' && Date.now() < deadline) {
        await page.waitForTimeout(400);
        r = await parse(question, limit);
      }
      return r;
    };
    let r = await waitAttempt();
    if (retryTransientOnce && isTransientError(r) && await retryVisibleError()) {
      await page.waitForTimeout(250);
      r = await waitAttempt();
    }
    return r;
  };
  const search = async (question, opts = {}) => { await start(question, { newSession: true }); return waitShort(question, { ...opts, retryTransientOnce: true }); };
  const followUp = async (question, opts = {}) => { await start(question, { newSession: false }); return waitShort(question, { ...opts, retryTransientOnce: true }); };
  const poll = (question, { limit = 10 } = {}) => parse(question, limit);
  const current = (limit = 10) => parse(null, limit);
  Object.assign(web, { start, poll, search, followUp, current });
  return web;
}
