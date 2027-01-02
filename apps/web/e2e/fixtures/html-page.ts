export const HTML_PAGE_PROMPT = "Show the page isolation fixture.";
export const HTML_PAGE_REPLY = "The page fixture is ready.";
export const HTML_PAGE_CDN = "https://cdn.example.test/fixture.js";
export const HTML_REPLY_PROMPT = "Show the suggested reply fixture.";
export const HTML_REPLY_TEXT = "Show <details> as text.";
export const UPDATED_HTML_REPLY = "Explain the updated page.";
export const STREAM_HTML_PAGE_PROMPT = "Show the streaming page fixture.";
export const STREAM_HTML_PAGE_IMAGE = "https://cdn.example.test/streaming-page.png";
export const STREAM_HTML_PAGE_CUT = "<section data-phase=";
export const STREAM_HTML_PAGE = {
  title: "Streaming page fixture",
  summary: "Shows a page while it is being written.",
  html: `<h1>First section</h1>
    <p id="bridge">Waiting for scripts</p>
    <script>document.querySelector('#bridge').textContent = typeof window.ownbot?.suggestReply;</script>
    <img src="${STREAM_HTML_PAGE_IMAGE}" alt="">
    ${STREAM_HTML_PAGE_CUT}"complete"><h2>Second section</h2></section>`,
};

export function replyPage(title: string, suggestion: string) {
  return { title, summary: "Offers a draft for the next turn.", html: `
    <style>button { color: rgb(0, 128, 0); }</style>
    <h1>${title}</h1>
    <button id="suggest" type="button">Suggest a reply</button>
    <button id="oversized" type="button">Suggest a long reply</button>
    <output id="posted"></output>
    <script>
      const suggest = (text) => { document.querySelector('#posted').value = ownbot.suggestReply(text); };
      document.querySelector('#suggest').onclick = () => suggest(${JSON.stringify(suggestion)});
      document.querySelector('#oversized').onclick = () => suggest('x'.repeat(2001));
    </script>` };
}

export const HTML_PAGE = {
  title: "Page isolation fixture", summary: "Shows the results of browser isolation checks.", height: 320,
  html: `<!doctype html><main>
    <h1>Page isolation checks</h1>
    <p id="checks">Running checks</p>
    <p id="cdn">CDN absent</p>
    <a href="https://guide.example.test/help">Read the guide</a>
    <a href="https://guide.example.test/examples">View examples</a>
    <button id="resize">Report height</button>
    <button id="loop">Run a bounded loop</button>
    <form method="post" action="/api/page-fixture-form" target="probe"><input name="probe" value="fixture"></form>
    <iframe name="probe" title="Form probe" hidden></iframe>
  </main>
  <script>
    document.querySelector('#resize').onclick = () => parent.postMessage({ type: 'height', height: 1000000 }, '*');
    document.querySelector('#loop').onclick = () => {
      const end = performance.now() + 700;
      while (performance.now() < end) {}
      document.querySelector('#loop').textContent = 'Loop finished';
    };
    (async () => {
      const blocked = (attempt) => {
        try { attempt(); return false; } catch { return true; }
      };
      const findings = [];
      if (blocked(() => top.document.body)) findings.push('parent blocked');
      if (blocked(() => localStorage.length)) findings.push('storage blocked');
      if (blocked(() => document.cookie)) findings.push('cookies blocked');
      try { await fetch('/api/page-fixture-fetch'); } catch { findings.push('fetch blocked'); }
      document.querySelector('#checks').textContent = findings.join(', ');
      // A blocked submission replaces its target frame, so it goes to a probe frame, not this page.
      try { top.location.href = '/api/page-fixture-top'; } catch {}
      document.forms[0].submit();
    })();
  </script>
  <script src="${HTML_PAGE_CDN}"></script>`,
};
