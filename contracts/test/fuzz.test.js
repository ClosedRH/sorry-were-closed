// 무작위 행동 퍼징: 배포 그대로 세운 뒤 수백 번 무작위 행동, 매번 불변식 검사 (실제 v4 PoolManager, PositionManager, Permit2)
const hre=require('hardhat');const {ethers}=require('ethers');const fs=require('fs');const path=require('path');
const compile=require('./compile.js');
fs.writeFileSync(__dirname+'/Create2Factory.sol',`// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;
contract Create2Factory{function deploy(bytes32 s,bytes memory c) external returns(address a){assembly{a:=create2(0,add(c,0x20),mload(c),s)} require(a!=address(0),"create2");}}`);
let pass=0,fail=0;const ok=(c,m)=>{if(c){pass++;console.log('  ✓',m)}else{fail++;console.log('  ✗',m)}};
async function reverts(p){try{await (await p).wait?.();return false}catch(e){return true}}
function compilePermit2(){
  const solc=require('solc017');const B=path.resolve(__dirname,'..')+'/lib/v4-periphery/lib/permit2/';
  const find=p=>{for(const [a,b] of [['solmate/',B+'lib/solmate/'],['src/',B+'src/']])if(p.startsWith(a))return{contents:fs.readFileSync(b+p.slice(a.length),'utf8')};try{return{contents:fs.readFileSync(B+p,'utf8')}}catch(e){return{error:'nf '+p}}};
  const input={language:'Solidity',sources:{'src/Permit2.sol':{content:fs.readFileSync(B+'src/Permit2.sol','utf8')}},settings:{viaIR:true,optimizer:{enabled:true,runs:1000000},outputSelection:{'*':{'*':['abi','evm.bytecode.object']}}}};
  const o=JSON.parse(solc.compile(JSON.stringify(input),{import:find}));(o.errors||[]).filter(e=>e.severity==='error').forEach(e=>console.log(e.formattedMessage));
  const c=o.contracts['src/Permit2.sol'].Permit2;return{abi:c.abi,bytecode:'0x'+c.evm.bytecode.object};
}
(async()=>{
 const C='@uniswap/v4-core/src/',P='@uniswap/v4-periphery/src/';
 const out=compile(['src/SorryWereClosed.sol','src/RandomBellHook.sol','src/ClosedLpLocker.sol','src/ClosedShop.sol','src/HourDeeds.sol','src/DoorNotes.sol','src/ClosedRouter.sol','test/Create2Factory.sol','test/Helpers.sol',C+'PoolManager.sol',C+'test/PoolSwapTest.sol',P+'PositionManager.sol']);
 const get=(f,n)=>({abi:out[f][n].abi,bytecode:'0x'+out[f][n].evm.bytecode.object});
 const provider=process.env.RPC?new ethers.JsonRpcProvider(process.env.RPC):new ethers.BrowserProvider(hre.network.provider);
 const me=await (await provider.getSigner(0)).getAddress();const signer=await provider.getSigner(0);
 const trader=await provider.getSigner(1);const feeTo=await (await provider.getSigner(2)).getAddress();const keeper=await provider.getSigner(3);
 const dep=async(a,...x)=>{const c=await new ethers.ContractFactory(a.abi,a.bytecode,signer).deploy(...x);await c.waitForDeployment();return c};
 const rpc=(m,p=[])=>provider.send(m,p);
 const ethBal=async a=>BigInt(await rpc('eth_getBalance',[a,'latest']));const now=async()=>Number((await rpc('eth_getBlockByNumber',['latest',false])).timestamp);
 const warpTo=async t=>{await rpc('evm_setNextBlockTimestamp',[t]);await rpc('evm_mine')};
 const G={gasLimit:5e6};
 const ring=async(c,who)=>{const f=()=>c.ringAndTip?c.connect(who).ringAndTip(G):c.connect(who).ringBell(G);await (await f()).wait();await rpc('evm_mine');return (await f()).wait();};

 const manager=await dep(get(C+'PoolManager.sol','PoolManager'),me);
 const permit2=await dep(compilePermit2());
 const weth=await dep(get('test/Helpers.sol','TestWETH'));
 const posm=await dep(get(P+'PositionManager.sol','PositionManager'),await manager.getAddress(),await permit2.getAddress(),100000,ethers.ZeroAddress,await weth.getAddress());
 const helpers=await dep(get('test/Helpers.sol','Helpers'));
 const factory=await dep(get('test/Create2Factory.sol','Create2Factory'));
 const swapR=await dep(get(C+'test/PoolSwapTest.sol','PoolSwapTest'),await manager.getAddress());
 let gasUsed=0n;const track=async tx=>{const r=await (await tx).wait();gasUsed+=r.gasUsed;return r};

 console.log('런칭 (배포 스크립트와 같은 순서)');
 const tokenF=new ethers.ContractFactory(get('src/SorryWereClosed.sol','SorryWereClosed').abi,get('src/SorryWereClosed.sol','SorryWereClosed').bytecode,signer);
 const token=await tokenF.deploy(me);gasUsed+=(await token.deploymentTransaction().wait()).gasUsed;
 const supply=await token.TOTAL_SUPPLY();
 const firstOpen=(await now())+3600, START=196600, LOW=-887200, MAX_ETH=ethers.parseEther('0.2'), MAX_TOK=ethers.parseEther('5000000');
 const H=get('src/RandomBellHook.sol','RandomBellHook');
 const init=H.bytecode+ethers.AbiCoder.defaultAbiCoder().encode(['address','address','uint256','uint256','uint256','address'],[await manager.getAddress(),await token.getAddress(),MAX_ETH,MAX_TOK,firstOpen,me]).slice(2);
 const ih=ethers.keccak256(init),fa=await factory.getAddress(),flags=(1n<<13n)|(1n<<11n)|(1n<<7n),mask=(1n<<14n)-1n;let salt;
 for(let i=0;;i++){salt=ethers.zeroPadValue(ethers.toBeHex(i),32);if((BigInt(ethers.getCreate2Address(fa,salt,ih))&mask)===flags)break}
 await track(factory.deploy(salt,init));const hookAddr=ethers.getCreate2Address(fa,salt,ih);const hook=new ethers.Contract(hookAddr,H.abi,signer);
 const key={currency0:ethers.ZeroAddress,currency1:await token.getAddress(),fee:0x800000,tickSpacing:200,hooks:hookAddr};
 await track(manager.initialize(key,await helpers.sqrtAt(START)));
 const SH=get('src/ClosedShop.sol','ClosedShop');
 const shop=await new ethers.ContractFactory(SH.abi,SH.bytecode,signer).deploy(hookAddr,await token.getAddress(),ethers.parseEther('0.0002'),ethers.parseEther('100000'),ethers.parseEther('1000000'));gasUsed+=(await shop.deploymentTransaction().wait()).gasUsed;
 const tokFmt=w=>Number(ethers.formatEther(w)).toLocaleString('en',{maximumFractionDigits:0});
 const DEED_START=ethers.parseEther('5000000'),DEED_FLOOR=ethers.parseEther('500000'),NOTE_MIN=ethers.parseEther('100000');
 const deeds=await dep(get('src/HourDeeds.sol','HourDeeds'),hookAddr,await token.getAddress(),await shop.getAddress(),DEED_START,DEED_FLOOR);
 const notes=await dep(get('src/DoorNotes.sol','DoorNotes'),hookAddr,await token.getAddress(),NOTE_MIN);
 const router=await dep(get('src/ClosedRouter.sol','ClosedRouter'),await manager.getAddress(),await token.getAddress(),hookAddr);
 const L=get('src/ClosedLpLocker.sol','ClosedLpLocker');
 const locker=await new ethers.ContractFactory(L.abi,L.bytecode,signer).deploy(await posm.getAddress(),await manager.getAddress(),feeTo,await keeper.getAddress(),await shop.getAddress(),await deeds.getAddress(),5000,2000,1000,ethers.parseEther('0.05'));gasUsed+=(await locker.deploymentTransaction().wait()).gasUsed;
 ok(await reverts(hook.connect(trader).setBuybacker(await locker.getAddress(),G)),'배포자 아닌 사람의 바이백 주소 지정 거부');
 await track(hook.setBuybacker(await locker.getAddress()));
 ok(await reverts(hook.setBuybacker(me,G)),'바이백 주소 재지정 거부');
 const liq=await helpers.liqFor1(LOW,START,supply);
 await track(token.approve(await permit2.getAddress(),supply));
 await track(permit2.approve(await token.getAddress(),await posm.getAddress(),supply,(await now())+3600));
 const acts=ethers.solidityPacked(['uint8','uint8'],[2,0x0d]);
 const coder=ethers.AbiCoder.defaultAbiCoder();const KEY='tuple(address,address,uint24,int24,address)';
 const p0=coder.encode([KEY,'int24','int24','uint256','uint128','uint128','address','bytes'],[[key.currency0,key.currency1,key.fee,key.tickSpacing,key.hooks],LOW,START,liq,0,supply,await locker.getAddress(),'0x']);
 const p1=coder.encode(['address','address'],[key.currency0,key.currency1]);
 const pid=await posm.nextTokenId();
 await track(posm.modifyLiquidities(coder.encode(['bytes','bytes[]'],[acts,[p0,p1]]),(await now())+3600));
 ok(await reverts(locker.connect(trader).lock(pid,G)),'배포자 아닌 사람의 lock 등록 거부');
 await track(locker.lock(pid));
 // 봉인 전: 배포자 거래가 아니면 유동성 추가 거부
 const jit=(owner,liqAmt)=>coder.encode(['bytes','bytes[]'],[acts,[coder.encode([KEY,'int24','int24','uint256','uint128','uint128','address','bytes'],[[key.currency0,key.currency1,key.fee,key.tickSpacing,key.hooks],START-2000,START,liqAmt,ethers.parseEther('1000'),ethers.parseEther('1000000'),owner,'0x']),p1]]);
 const LC=ethers.id('LiquidityClosed()').slice(2,10);
 const revertData=async p=>{try{await p;return ''}catch(e){return JSON.stringify(e.data||e.info||e.error||e.message||'')}};
 const rd1=await revertData(posm.connect(trader).modifyLiquidities.staticCall(jit(await trader.getAddress(),1000000n),(await now())+3600,{value:ethers.parseEther('1')}));
 ok(rd1.includes(LC),'봉인 전에도 배포자 아닌 사람의 유동성 추가 거부 (훅이 LiquidityClosed 로 막음)');
 ok(await reverts(hook.connect(trader).sealLiquidity(G)),'배포자 아닌 사람의 봉인 거부');
 await track(hook.sealLiquidity());
 ok(await hook.liquiditySealed(),'유동성 봉인 (이후 누구도 추가 불가)');
 const rd2=await revertData(posm.modifyLiquidities.staticCall(jit(me,1000000n),(await now())+3600,{value:ethers.parseEther('1')}));

 const warp2=async t=>warpTo(Math.max(t,(await now())+1));
 const tid=await locker.tokenId();
 const liq0=await posm.getPositionLiquidity(tid);
 const S=Number(process.env.SEED||7);let seed=S;const rnd=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;const pick=a=>a[Math.floor(rnd()*a.length)];
 const actors=[];for(let i=4;i<12;i++)actors.push(await provider.getSigner(i));
 const rA=await router.getAddress(),dA=await deeds.getAddress(),nA=await notes.getAddress(),sA=await shop.getAddress(),lA=await locker.getAddress();
 for(const a of actors){for(const x of [rA,dA,nA,sA,hookAddr])await (await token.connect(a).approve(x,ethers.MaxUint256)).wait();}
 const supply0=await token.totalSupply();let lastSupply=supply0;
 const happyBySession={};const stats={};const bump=k=>stats[k]=(stats[k]||0)+1;
 const tx=async(k,p)=>{try{await (await p).wait();bump(k+':ok');return true}catch(e){bump(k+':rev');return false}};
 let violations=0;const inv=(c,m)=>{if(!c){violations++;console.log('  ✗ INVARIANT',m)}};
 const N=Number(process.env.STEPS||500);
 for(let step=0;step<N;step++){
   const [open,elapsed,needsBell]=await hook.marketStatus();
   const a=pick(actors),aA=await a.getAddress();
   const r=rnd();
   if(needsBell&&r<0.5){await tx('ring1',shop.connect(a).ringAndTip(G));await rpc('evm_mine');await tx('ring2',shop.connect(a).ringAndTip(G));}
   else if(!open&&!needsBell&&r<0.6){const o=Number(await hook.nextOpen());const t=await now();if(o>t)await warp2(o+Math.floor(rnd()*400));}
   else if(r<0.12){await warp2((await now())+Math.floor(rnd()*900)+1)}
   else if(r<0.32){const v=ethers.parseEther((0.001+rnd()*0.3).toFixed(4));const ok2=await tx('buy',router.connect(a).buy(0,(await now())+600,{value:v,gasLimit:2e6}));if(!open)inv(!ok2,'closed market accepted a buy')}
   else if(r<0.42){const b=await token.balanceOf(aA);if(b>0n){const amt=b*BigInt(1+Math.floor(rnd()*60))/100n;const ok2=await tx('sell',router.connect(a).sell(amt,0,(await now())+600,G));if(!open)inv(!ok2,'closed market accepted a sell')}}
   else if(r<0.50){await tx('collect',locker.connect(a).collectFees(G))}
   else if(r<0.56){await tx('buyback',locker.connect(keeper).buyback(G))}
   else if(r<0.61){await tx('guess',shop.connect(a).guess(Math.floor(rnd()*24),G))}
   else if(r<0.65){await tx('checkIn',shop.connect(a).checkIn(G))}
   else if(r<0.68){await tx('overtime',hook.connect(a).buyOvertime(G))}
   else if(r<0.75){const h=Math.floor(rnd()*24);await tx('take',deeds.connect(a).take(h,ethers.MaxUint256,G))}
   else if(r<0.79){await tx('claimDeed',deeds.connect(a).claim(G))}
   else if(r<0.83){await tx('note',notes.connect(a).post('fuzz '+step,ethers.parseEther(String(100000+Math.floor(rnd()*900000))),G))}
   else if(r<0.87){const sn=Number(await hook.sessionNumber());await tx('settle',shop.connect(a).settle(sn-1,G));await tx('claimGame',shop.connect(a).claim(sn-1,G))}
   else if(r<0.93){await tx('drawHappy',hook.connect(a).drawHappy(G))}
   else {await warp2(Number(await hook.sessionEnd())+Math.floor(rnd()*120))}
   // ---- invariants ----
   inv((await posm.ownerOf(tid))===lA&&await locker.locked(),'LP NFT left the locker');
   inv((await posm.getPositionLiquidity(tid))===liq0,'locked liquidity changed');
   inv((await ethBal(rA))===0n&&(await token.balanceOf(rA))===0n,'router holds funds');
   let owed=0n;for(const x of actors)owed+=await deeds.owed(await x.getAddress());
   inv((await ethBal(dA))===owed,`deeds ETH ${await ethBal(dA)} != owed ${owed}`);
   inv((await ethBal(sA))>=(await shop.tipPot())+(await shop.gamePot()),'shop pots exceed balance');
   inv((await ethBal(lA))===(await locker.buybackBalance())+(await locker.creatorOwed()),'locker accounting');
   inv((await token.balanceOf(feeTo))===0n,'development fund received CLOSED');
   const sup=await token.totalSupply();inv(sup<=lastSupply,'supply increased');lastSupply=sup;
   const sn=Number(await hook.sessionNumber());
   if(Number(await hook.happySession())===sn&&(await hook.happyStart())>0n){happyBySession[sn]=happyBySession[sn]||String(await hook.happyStart());inv(happyBySession[sn]===String(await hook.happyStart()),'happy hour changed within a session')}
   for(const sz of ['1','100']){const f=await hook.quoteFee(true,true,ethers.parseEther(sz));inv(f<=800000n,'fee above 80%')}
   const nb=Number(await hook.nextOpen()),db=Number(await hook.drawBase());
   if(sn>1&&db>0){inv(nb>=db+12*3600&&nb<db+24*3600||nb>=(await now()),'next opening outside 12-24h of the bell')}
 }
 const sn=Number(await hook.sessionNumber());
 console.log(`\nseed ${S}, ${N} steps, sessions reached ${sn}, burned ${Number(ethers.formatEther(supply0-lastSupply)).toLocaleString('en',{maximumFractionDigits:0})} CLOSED`);
 console.log('actions:',Object.entries(stats).sort().map(([k,v])=>k+'='+v).join(' '));
 console.log(violations?`\n${violations} INVARIANT VIOLATIONS`:'\n0 invariant violations');
 process.exit(violations?1:0);
})().catch(e=>{console.error(e);process.exit(1)});
