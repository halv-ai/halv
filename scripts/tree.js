const rows=[...document.querySelectorAll('[role=treeitem]')].filter(visible);
const tree=rows.map(r=>{const g=r.querySelector('[data-agent-kind],[data-kind],[data-glyph]'); const t=r.querySelector('.truncate,[class*=title]'); return (g?(g.getAttribute('data-agent-kind')||g.getAttribute('data-kind')||g.getAttribute('data-glyph')):'?')+' | '+norm(r.innerText).slice(0,60)});
const tabs=[...document.querySelectorAll('[data-workspace-tab-strip] .workspace-tab')].map(t=>t.getAttribute('data-tab-kind')+(t.hasAttribute('data-shell')?'(shell)':'')+':'+(t.getAttribute('data-active')==='true'?'*':'')+norm(t.textContent));
return {tree,tabs};
