const fs=require('fs');
const b=fs.readFileSync('web/recovered/assets/index-barter-lock-82627974d0c8.js','utf8');
const s = b.indexOf('const NS=[')+9;
let depth=0, inStr=false, esc=false, i=s;
for(; i<b.length; i++){
  const ch=b[i];
  if(esc){ esc=false; continue; }
  if(ch==='\\'){ esc=true; continue; }
  if(ch==='\"'){ inStr = !inStr; continue; }
  if(inStr) continue;
  if(ch==='['||ch==='{') depth++;
  else if(ch===']'||ch==='}'){ depth--; if(depth===0){ i++; break; } }
}
console.log('NS ends at', i, 'len', i-s);
try {
  const arr = JSON.parse(b.slice(s,i));
  console.log('NS entries:', arr.length, 'first:', arr[0].version, 'last:', arr[arr.length-1].version);
} catch(e) {
  console.log('JSON parse FAILED:', e.message);
  // 找到出错位置
  const m = e.message.match(/position (\d+)/);
  if(m){
    const pos = +m[1];
    console.log('context around pos', pos, ':', JSON.stringify(b.slice(s+pos-40, s+pos+40)));
  }
}
console.log('after ]:', JSON.stringify(b.slice(i, i+30)));
