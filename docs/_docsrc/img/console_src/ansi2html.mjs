import fs from "node:fs"; import path from "node:path";
const [,, dir, title0] = process.argv;
const col = {30:"#4d4d4d",31:"#f14c4c",32:"#23d18b",33:"#f5f543",34:"#3b8eea",35:"#d670d6",36:"#29b8db",37:"#e5e5e5",90:"#8a8a8a",91:"#f14c4c",92:"#23d18b",93:"#f5f543",94:"#3b8eea",95:"#d670d6",96:"#29b8db",97:"#ffffff"};
const esc = s => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
for (const f of fs.readdirSync(dir).filter(f=>f.endsWith(".txt"))) {
  let t = fs.readFileSync(path.join(dir,f),"utf8").replace(/\r/g,"");
  let out="", st={}, open=false;
  for (const part of t.split(/(\x1b\[[0-9;]*m)/)) {
    const m = part.match(/^\x1b\[([0-9;]*)m$/);
    if (m) { for (const c of (m[1]||"0").split(";").map(Number)) { if (c===0) st={}; else if (c===1) st.b=1; else if (c===2) st.d=1; else if (c===22) {st.b=0;st.d=0;} else if (c===39) st.c=null; else if (col[c]) st.c=col[c]; }
      if (open) out+="</span>"; const css=[st.c?`color:${st.c}`:"",st.b?"font-weight:bold":"",st.d?"opacity:.65":""].filter(Boolean).join(";"); out+=`<span style="${css}">`; open=true; }
    else out+=esc(part.replace(/\x1b\[[0-9;?]*[A-Za-z]/g,""));
  }
  if (open) out+="</span>";
  const html=`<!doctype html><meta charset=utf-8><style>body{margin:0;background:#fff}.term{width:1240px;background:#1e1e1e;color:#d4d4d4;font:14px/1.5 'BIZ UDGothic','Consolas',monospace;padding:0 0 14px;border-radius:6px;overflow:hidden}.bar{background:#323233;color:#ccc;font:13px 'Yu Gothic UI';padding:6px 12px}pre{margin:0;padding:10px 16px;white-space:pre-wrap;word-break:break-all;font:inherit}</style><div class=term><div class=bar>PowerShell — ai-agent-lab</div><pre>${out}</pre></div>`;
  fs.writeFileSync(path.join(dir,f.replace(/\.txt$/,".html")),html);
}
