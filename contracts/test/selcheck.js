// 봇과 사이트의 하드코딩된 함수 선택자가 실제 컨트랙트 ABI 와 맞는지 확인
const compile=require('./compile.js');const fs=require('fs');const {ethers}=require('ethers');
const c=compile(['src/RandomBellHook.sol','src/ClosedLpLocker.sol','src/ClosedShop.sol','src/HourDeeds.sol','src/DoorNotes.sol','src/ClosedRouter.sol','src/SorryWereClosed.sol']);
const known={};
for(const f in c)for(const n in c[f])for(const x of c[f][n].abi)if(x.type==='function'){const sig=`${x.name}(${x.inputs.map(i=>i.type).join(',')})`;known[ethers.id(sig).slice(0,10)]=(known[ethers.id(sig).slice(0,10)]||new Set()).add(`${n}.${sig}`)}
let bad=0;
const check=(file,re)=>{const s=fs.readFileSync(file,'utf8');for(const m of s.matchAll(re)){const [_,name,sel]=m;const hit=known[sel]||({'0x0f28c97d':new Set(['Multicall3.getCurrentBlockTimestamp()'])})[sel];const ok=hit&&(sel==='0x0f28c97d'||[...hit].some(h=>h.split('.')[1].startsWith(name.replace(/^(buyDeed|claimAll|priceH|claimG|claimedG)$/,x=>({buyDeed:'buy',claimAll:'claim',priceH:'price',claimG:'claim',claimedG:'claimed'})[x])+'(')));console.log(ok?'ok ':'BAD',file.split('/').pop(),name,sel,hit?[...hit].join(' | '):'(no function)');if(!ok)bad++}};
check('bot/bell_bot.py',/"(\w+)":\s*"(0x[0-9a-f]{8})"/g);
check('site/index.html',/(\w+):"(0x[0-9a-f]{8})"/g);
console.log(bad?`\n${bad} mismatches`:'\nall selectors match');process.exit(bad?1:0);
