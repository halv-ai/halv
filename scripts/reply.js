window.__qaStartReply = async () => {
  const tc = [...document.querySelectorAll("button")].filter(visible).find((b) => /^Text conversation/.test(norm(b.innerText)));
  if (tc) { tc.click(); await Q.sleep(1500); }
  const ta = [...document.querySelectorAll("textarea")].filter(visible).pop();
  ta.focus(); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; set.call(ta, "QA long reply for Escape check"); ta.dispatchEvent(new Event("input", { bubbles: true })); await Q.sleep(400);
  Q.click(/^Send message/); await Q.sleep(4000);
};
window.__qaReply = () => ({ stop: Q.buttons().filter((b) => /^Stop/.test(b)), blocks: (Q.text().match(/Block \d+ of the QA reply/g) || []).length, interrupted: /interrupted|Stopped/i.test(Q.text()), cancelIpc: window.__qaIpc.slice(window.__qaReplyMark || 0).map((x) => x[1]).filter((c) => /cancel|interrupt|stop|abort/i.test(c)) });
