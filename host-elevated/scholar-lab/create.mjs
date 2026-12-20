export const UNUSUAL_TRAFFIC_NEEDLES = [
  '我们的系统检测到您的计算机网络中存在异常流量',
  'Our systems have detected unusual traffic from your computer network',
];

// Google's unusual-traffic block page, in Chinese or English.
export function detectUnusualTraffic(bodyText) {
  const compact = String(bodyText ?? '').replace(/\s+/g, '');
  const needle = UNUSUAL_TRAFFIC_NEEDLES.find((candidate) => compact.includes(candidate.replace(/\s+/g, ''))) || '';
  return { detected: Boolean(needle), needle };
}

export const SCHOLAR_LABS_BASE = 'https://scholar.google.com/scholar_labs/search?hl=zh-CN';
export const SIGN_IN_URL = 'https://accounts.google.com/ServiceLogin?continue=' + encodeURIComponent(SCHOLAR_LABS_BASE);
const SIGN_IN_HINT = 'Sign the shared Camoufox profile in to Google: await scholar.openSignIn(), let the person sign in in the visible window, then await scholar.setHeadless(true).';

const scholarError = (code, message, details) => Object.assign(new Error(message), { code, details });

// What a page that should show the Scholar Labs search box shows instead.
// state: { url, title, input, signInLink, captcha, text } read from the page.
export function classifyScholarPage(state = {}) {
  if (state.input) return null;
  const details = { url: state.url || '', title: state.title || '' };
  let host = '';
  try { host = new URL(state.url).host; } catch {}
  if (host === 'accounts.google.com' || state.signInLink) {
    return scholarError('SCHOLAR_LAB_SIGN_IN_REQUIRED', 'Scholar Labs needs a Google sign-in in the shared Camoufox profile. ' + SIGN_IN_HINT, details);
  }
  if (state.captcha || /\/sorry\//.test(String(state.url || '')) || detectUnusualTraffic(state.text).detected) {
    return scholarError('SCHOLAR_LAB_BLOCKED', 'Google is showing a CAPTCHA or an unusual-traffic block instead of Scholar Labs. A person can solve it in the visible window: await scholar.openSignIn(SCHOLAR_LABS_BASE).', details);
  }
  return scholarError('SCHOLAR_LAB_PAGE_UNAVAILABLE', 'The Scholar Labs search box did not appear (' + (details.title || details.url || 'blank page') + '). The page layout may have changed or the site may be unavailable here.', details);
}

export default async ({ host, background }) => {
  const BASE = SCHOLAR_LABS_BASE;
  const web = await host.browser.launch({ engine: 'camoufox' });
  // The page is opened on first use and reopened after a browser restart
  // (for example a switch to headed sign-in), which closes it.
  let ownPage = null;
  const getPage = async () => {
    if (!ownPage || ownPage.isClosed()) ownPage = await web.newPage();
    return ownPage;
  };
  const inspect = async (page) => page.evaluate(() => {
    const visible = e => !!e && e.getClientRects().length > 0;
    return {
      url: location.href,
      title: document.title,
      input: visible(document.querySelector('#gs_as_i_t')),
      signInLink: [...document.querySelectorAll('a[href*="ServiceLogin"], a[href*="accounts.google.com/signin"], a[href*="accounts.google.com/v3/signin"]')].some(visible),
      captcha: !!document.querySelector('#gs_captcha_f, #captcha-form, iframe[src*="recaptcha"]'),
      text: (document.body?.innerText || '').slice(0, 2000),
    };
  }).catch(() => ({ url: page.url(), input: false }));

  const readTurn = (page, question, limit) => page.evaluate(({ question, limit }) => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim();
    const turns = [...document.querySelectorAll('.gs_as_cp_tr')];
    let turn;
    if (question) turn = turns.findLast(t => clean(t.querySelector('.gs_as_cp_tq')?.textContent) === clean(question));
    else {
      turn = [...turns].reverse().find(t => clean(t.querySelector('.gs_as_cp_tq')?.textContent));
      question = clean(turn?.querySelector('.gs_as_cp_tq')?.textContent);
    }
    const visibleMsg = root => [...root.querySelectorAll('.gs_as_cp_msg')].find(e => e.getClientRects().length > 0 && clean(e.textContent));
    const msg = (turn && visibleMsg(turn)) || [...document.querySelectorAll('.gs_as_cp_err .gs_as_cp_msg')].find(e => e.getClientRects().length > 0 && clean(e.textContent));
    if (!turn) {
      if (msg) return { question, sessionUrl: location.href, status: 'error', error: clean(msg.textContent), count: 0, results: [] };
      if (!document.querySelector('#gs_as_i_t') && document.readyState === 'complete') return null;
      return { question: question || '', sessionUrl: location.href, status: 'pending', count: 0, results: [] };
    }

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

    if (msg) return { question, sessionUrl: location.href, status: 'error', error: clean(msg.textContent), count: 0, results: [] };
    return { question, sessionUrl: location.href, status: 'pending', count: 0, results: [] };
  }, { question, limit });

  const parse = async (question, limit = 10, page) => {
    page ??= await getPage();
    const result = await readTurn(page, question, limit);
    if (result) return result;
    const problem = classifyScholarPage(await inspect(page));
    if (problem) throw problem;
    return { question, sessionUrl: page.url(), status: 'pending', count: 0, results: [] };
  };

  const open = async (page) => {
    try {
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      if (error?.code) throw error;
      throw scholarError('SCHOLAR_LAB_UNREACHABLE', 'Could not reach Scholar Labs: ' + (error?.message || error), { url: BASE });
    }
  };
  const start = async (question, { newSession = true } = {}) => {
    const signal = background?.execution?.current()?.signal;
    const page = await getPage();
    if (newSession || page.url() === 'about:blank') await open(page);
    const input = page.locator('#gs_as_i_t');
    try {
      await input.waitFor({ state: 'visible', timeout: 15000 });
    } catch (error) {
      if (error?.code) throw error;
      throw classifyScholarPage(await inspect(page)) || error;
    }
    signal?.throwIfAborted();
    await input.fill(question);
    signal?.throwIfAborted();
    await page.evaluate(() => document.querySelector('#gs_as_i_s')?.click());
    await page.waitForTimeout(250);
    return { question, sessionUrl: page.url(), status: 'submitted' };
  };
  const isTransientError = r => r?.status === 'error' && /^(出错了[。.!]?|Something went wrong[.!]?)$/i.test((r.error || '').trim());
  const retryVisibleError = page => page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim();
    const visible = e => e.getClientRects().length > 0;
    const err = [...document.querySelectorAll('.gs_as_cp_err')].find(visible);
    if (!err) return false;
    const retry = [...err.querySelectorAll('a,button')].find(e => visible(e) && /^(重试|Retry)$/i.test(clean(e.textContent)));
    if (!retry) return false;
    retry.click();
    return true;
  });
  const runTurn = async (question, newSession, { limit = 10, waitMs } = {}) => {
    const execution = background?.execution?.current();
    execution?.signal.throwIfAborted();
    execution?.progress({ phase: 'submitting' });
    await start(question, { newSession });
    // Stay on the submitted page. A restarted browser has lost this turn.
    const page = ownPage;
    const waitAttempt = async () => {
      const deadline = waitMs == null ? Infinity : Date.now() + Number(waitMs);
      execution?.progress({ phase: 'waiting' });
      for (;;) {
        execution?.signal.throwIfAborted();
        const result = await parse(question, limit, page);
        const left = deadline - Date.now();
        if (result.status !== 'pending' || !(left > 0)) return result;
        await page.waitForTimeout(Math.min(400, left));
      }
    };
    const result = await waitAttempt();
    execution?.signal.throwIfAborted();
    if (!isTransientError(result) || !await retryVisibleError(page)) return result;
    await page.waitForTimeout(250);
    return waitAttempt();
  };
  const search = (question, opts) => runTurn(question, true, opts);
  const followUp = (question, opts) => runTurn(question, false, opts);
  const poll = (question, { limit = 10 } = {}) => parse(question, limit);
  const current = (limit = 10) => parse(null, limit);
  // Sign-in state without submitting a question: signedIn true, false, or
  // null when the page shows neither (see error.code for why).
  const signInStatus = async () => {
    const page = await getPage();
    await open(page);
    const state = await inspect(page);
    const problem = classifyScholarPage(state);
    if (!problem) return { signedIn: true, url: state.url };
    return { signedIn: problem.code === 'SCHOLAR_LAB_SIGN_IN_REQUIRED' ? false : null, code: problem.code, message: problem.message, url: state.url };
  };
  // Restart the shared profile headed and open Google sign-in (or url) for a
  // person. Afterwards call setHeadless(true) on this object.
  const openSignIn = async (url = SIGN_IN_URL) => {
    await web.setHeadless(false);
    const page = await getPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    return { status: 'sign-in-open', url: page.url(), next: 'After the person signs in, call setHeadless(true).' };
  };
  Object.assign(web, { start, poll, search, followUp, current, signInStatus, openSignIn });
  return web;
}
