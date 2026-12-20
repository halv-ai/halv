window.__qaSend = async (text) => {
  if (Q.find("button", /^Text conversation/)) { Q.click(/^Text conversation/); await Q.sleep(1500); }
  const ta = [...document.querySelectorAll("textarea")].filter(visible).pop();
  ta.focus(); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; set.call(ta, text); ta.dispatchEvent(new Event("input", { bubbles: true })); await Q.sleep(400);
  Q.click(/^Send message/); await Q.sleep(1200);
};
