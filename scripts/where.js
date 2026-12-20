const cur = document.querySelector("[aria-current=page],[aria-current=true]");
const dock = document.querySelector("[data-attention-queue=dock]");
const log = window.__qaKeys || [];
return {
  dialogs: qaDialogs(),
  focus: qaFocusInfo(),
  current: norm(cur ? cur.innerText : "").slice(0, 60),
  queue: norm(dock ? dock.innerText : "").slice(0, 30),
  log: log.slice(0, 4).concat(["…"], log.slice(-3)),
};
