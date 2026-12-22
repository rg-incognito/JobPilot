// Runs in the page's own JS world on naukri.com (manifest "world":"MAIN").
// Passes window.open() through untouched, but reports the URL to the extension first (as a "nf-open" event), so
// the hunt knows the company-site address even when Chrome blocks the pop-up or the page redirects away at once.
(() => {
  if (window.__nfMain) return;
  window.__nfMain = true;
  const realOpen = window.open;
  window.open = function (url, ...rest) {
    try { if (url) window.dispatchEvent(new CustomEvent("nf-open", { detail: String(url) })); } catch (e) { /* ignore */ }
    return realOpen.call(this, url, ...rest);
  };
})();
