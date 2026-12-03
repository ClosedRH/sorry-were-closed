// LP 잠금 + 한쪽짜리 LP 런칭 흐름 통합 테스트 (실제 v4 PoolManager, PositionManager, Permit2)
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
 const locker=await new ethers.ContractFactory(L.abi,L.bytecode,signer).deploy(await posm.getAddress(),await manager.getAddress(),feeTo,await keeper.getAddress(),await shop.getAddress(),await deeds.getAddress(),3000,4000,1000,ethers.parseEther('0.05'));gasUsed+=(await locker.deploymentTransaction().wait()).gasUsed;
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
 ok(rd2.includes(LC),'봉인 후엔 배포자도 유동성 추가 거부 (개장 직전 JIT 유동성 차단)');
 const dust=await token.balanceOf(me);
 if(dust>0n)await track(token.burn(dust));
 ok(await locker.locked(),'LP NFT가 잠금 컨트랙트로 들어감');
 const tid=await locker.tokenId();
 ok((await posm.ownerOf(tid))===await locker.getAddress(),`포지션 #${tid} 소유자 = 잠금 컨트랙트`);
 ok((await token.balanceOf(me))===0n,`배포 지갑 CLOSED 0개 (남은 ${ethers.formatEther(dust)}개는 소각)`);
 const inPool=await token.balanceOf(await manager.getAddress());
 ok(inPool>supply*9999n/10000n,`풀에 ${Number(ethers.formatEther(inPool)).toLocaleString('en')} CLOSED (99.99% 이상)`);
 console.log(`  · 런칭 전체 가스: ${gasUsed.toLocaleString('en')}`);

 console.log('잠금 확인');
 const dec=ethers.solidityPacked(['uint8','uint8'],[1,0x11]);
 const dp0=coder.encode(['uint256','uint256','uint128','uint128','bytes'],[tid,liq,0,0,'0x']);
 const dp1=coder.encode(['address','address','address'],[key.currency0,key.currency1,me]);
 ok(await reverts(posm.modifyLiquidities(coder.encode(['bytes','bytes[]'],[dec,[dp0,dp1]]),(await now())+3600,G)),'배포 지갑이 유동성 빼기 시도 → 거부');
 ok(await reverts(posm['safeTransferFrom(address,address,uint256)'](await locker.getAddress(),me,tid,G)),'NFT 빼가기 → 거부');
 const lockerFns=L.abi.filter(x=>x.type==='function'&&x.stateMutability!=='view'&&x.stateMutability!=='pure').map(x=>x.name).sort().join(', ');
 ok(lockerFns==='buyback, collectFees, lock, setFeeRecipient, setKeeper, unlockCallback, withdrawCreatorOwed',`잠금 컨트랙트의 쓰기 함수는 ${lockerFns} 뿐`);
 ok(await reverts(locker.lock(tid,G)),'두 번째 lock 등록 거부');
 ok(await reverts(locker.connect(trader).setFeeRecipient(me,G)),'수령인 아닌 사람의 수령인 변경 거부');

 console.log('개장 후 거래 → 수수료 수령');
 await warpTo(firstOpen);
 const sw=swapR.connect(trader);const T={takeClaims:false,settleUsingBurn:false};
 await (await token.connect(trader).approve(await swapR.getAddress(),ethers.MaxUint256)).wait();
 const tBal=async()=>token.balanceOf(await trader.getAddress());
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.1'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.1'),gasLimit:3e6})).wait();
 const got=await tBal();ok(got>0n,`개장 직후 0.1 ETH 매수 → ${Number(ethers.formatEther(got)).toLocaleString('en',{maximumFractionDigits:0})} CLOSED`);
 ok(await reverts(locker.collectFees(G)),'개장 2분 안엔 수수료 수령 거부 (도어버스터 구간)');
 await warpTo(firstOpen+130);
 const dE0=await ethBal(feeTo),dS0=await token.totalSupply();
 await (await locker.connect(trader).collectFees(G)).wait();
 const vD=await locker.buybackBalance();
 ok(vD>ethers.parseEther('0.07')&&(await ethBal(feeTo))===dE0&&BigInt(await rpc('eth_getBalance',[await shop.getAddress(),'latest']))===0n&&BigInt(await rpc('eth_getBalance',[await deeds.getAddress(),'latest']))===0n,`도어버스터 정산: 개장 직후 0.1 ETH 매수 수수료 ${ethers.formatEther(vD)} ETH 전부 바이백 금고 (크리에이터·shop·증서 0)`);
 ok((await locker.doorbusterSettled())===1n,'이번 장 도어버스터 정산 완료 표시');
 // 1% 수수료 확인용 거래는 해피아워(개장 10분 이후)를 피해 5분 시점에
 await warpTo(firstOpen+305);
 for(let i=0;i<5;i++)await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.2'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.2'),gasLimit:3e6})).wait();
 const half=(await tBal())/2n;
 await (await sw.swap(key,{zeroForOne:false,amountSpecified:-half,sqrtPriceLimitX96:1461446703485210103287273052203988822378723970341n},T,'0x',{gasLimit:3e6})).wait();
 ok(true,'1 ETH 추가 매수 + 보유량 절반 매도');
 if(process.env.BOT_HOME){
   // hardhat 기본 계정 #3 (= 이 테스트의 keeper) 키, 로컬 테스트 전용 공개 값
   fs.writeFileSync(process.env.BOT_HOME+'/key.hex',ethers.HDNodeWallet.fromPhrase('test test test test test test test test test test test junk',undefined,"m/44'/60'/0'/0/3").privateKey.slice(2));
   fs.writeFileSync(process.env.BOT_HOME+'/config.json',JSON.stringify({rpc:process.env.RPC,hook:hookAddr,token:await token.getAddress(),deeds:await deeds.getAddress(),notes:await notes.getAddress(),router:await router.getAddress(),locker:await locker.getAddress(),shop:await shop.getAddress(),chain_id:31337,poll_seconds:20}));
   try{fs.unlinkSync(process.env.BOT_HOME+'/state.json')}catch(e){}
   console.log('BOT READY',hookAddr,await locker.getAddress(),'supply',ethers.formatEther(await token.totalSupply()),'open',firstOpen);process.exit(0);
 }
 const e0=await ethBal(feeTo),k0=await token.balanceOf(feeTo),s0=await token.totalSupply();
 await (await locker.connect(trader).collectFees(G)).wait();
 const eth=(await ethBal(feeTo))-e0,tok=(await token.balanceOf(feeTo))-k0,vault=(await locker.buybackBalance())-vD,burnt0=s0-(await token.totalSupply());
 const shopBal=BigInt(await rpc('eth_getBalance',[await shop.getAddress(),'latest']));
 const H1=Math.floor(firstOpen/3600)%24,deedBal=BigInt(await rpc('eth_getBalance',[await deeds.getAddress(),'latest']));
 const totalEth=Number(ethers.formatEther(eth+vault+shopBal+deedBal));
 ok(eth>0n&&vault>0n&&tok>0n&&burnt0>0n,`수수료 수령: 크리에이터 ${ethers.formatEther(eth)} ETH + ${Number(ethers.formatEther(tok)).toLocaleString('en',{maximumFractionDigits:0})} CLOSED, 바이백 금고 ${ethers.formatEther(vault)} ETH, 즉시 소각 ${Number(ethers.formatEther(burnt0)).toLocaleString('en',{maximumFractionDigits:0})} CLOSED`);
 const near=(a,b)=>a-b>=-20n&&a-b<=20n;
 ok(near(vault*3n,eth*4n)&&near(shopBal,eth),`ETH 30/40/20/10: 크리에이터 ${ethers.formatEther(eth)}, 바이백 ${ethers.formatEther(vault)}, shop 20%+주인 없는 증서 10% = ${ethers.formatEther(shopBal)}`);
 ok(deedBal===0n,`${H1}시 증서는 주인이 없어 그 몫은 shop으로 (증서 컨트랙트 잔고 0)`);
 ok(burnt0*3n-tok*7n>=-7n&&burnt0*3n-tok*7n<=7n,'CLOSED 30/70 (크리에이터 / 소각)');
 ok(Math.abs(totalEth-0.01)<0.0005,`일반 정산 ETH 합계 ${totalEth.toFixed(4)} ≈ 1% × 1.0 ETH = 0.01`);
 ok(await reverts(trader.sendTransaction({to:await locker.getAddress(),value:1n,gasLimit:1e5})),'잠금 컨트랙트로 ETH 직접 송금 거부');

 console.log('바이백 & 소각');
 const s1=await token.totalSupply();
 const v1=await locker.buybackBalance();
 ok(await reverts(locker.connect(trader).buyback(G)),'keeper 아닌 사람의 바이백 호출 거부 (먼저 사고 호출하는 공격 차단)');
 await (await locker.connect(keeper).buyback(G)).wait();
 const burnt=s1-(await token.totalSupply());
 ok((await locker.buybackBalance())===v1-ethers.parseEther('0.05'),`keeper 바이백 → 금고 ${ethers.formatEther(v1)} ETH 중 0.05 ETH 사용`);
 ok(burnt>0n,`산 CLOSED 즉시 소각, 총발행량 ${Number(ethers.formatEther(burnt)).toLocaleString('en',{maximumFractionDigits:0})} 감소`);
 ok((await token.balanceOf(await locker.getAddress()))===0n,'잠금 컨트랙트에 CLOSED 남지 않음');
 const f0=await ethBal(feeTo);await (await locker.collectFees(G)).wait();
 ok((await ethBal(feeTo))===f0&&(await locker.buybackBalance())===v1-ethers.parseEther('0.05'),'바이백 스왑은 수수료 0 (다음 수령 때 ETH 수수료 없음)');
 await warpTo(firstOpen+3700);
 ok(await reverts(locker.connect(keeper).buyback(G)),'장 마감 후 바이백 거부');

 console.log('다음 장: 바이백은 개장 2분 뒤부터');
 await ring(hook,signer);
 const o2=Number(await hook.nextOpen());await warpTo(o2+30);
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.5'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.5'),gasLimit:3e6})).wait();
 ok(await reverts(locker.collectFees(G)),'2번째 장도 처음 2분엔 수령 거부');
 const vb=await locker.buybackBalance();
 await warpTo(o2+90);
 ok(await reverts(locker.connect(keeper).buyback(G)),'개장 2분 전엔 바이백 거부');
 await warpTo(o2+125);
 const fB=await ethBal(feeTo);
 await (await locker.collectFees(G)).wait();
 const v2=await locker.buybackBalance();
 ok(v2-vb>ethers.parseEther('0.25')&&(await ethBal(feeTo))===fB,`개장 30초 0.5 ETH 매수(80% 곡선 45% + 크기 할증 15%p) → 금고 +${ethers.formatEther(v2-vb)} ETH, 크리에이터 0`);
 await warpTo(o2+130);
 const s2=await token.totalSupply();
 ok(!(await reverts(locker.connect(keeper).buyback(G))),'개장 2분 뒤 바이백 성공');
 ok((await locker.buybackBalance())===v2-ethers.parseEther('0.05'),'1회 최대 0.05 ETH');
 ok(await reverts(locker.connect(keeper).buyback(G)),'5분 쿨다운 안엔 재호출 거부');
 await warpTo(o2+440);
 ok(!(await reverts(locker.connect(keeper).buyback(G))),'쿨다운 뒤 다시 바이백');
 ok((await locker.totalBurned())>0n,`누적 소각 ${Number(ethers.formatEther(await locker.totalBurned())).toLocaleString('en',{maximumFractionDigits:0})} CLOSED`);
 ok(await reverts(locker.connect(keeper).setKeeper(me,G)),'keeper 교체는 수수료 수령인만');
 await (await locker.connect(await provider.getSigner(2)).setFeeRecipient(me)).wait();
 ok((await locker.feeRecipient())===me,'수령인 본인은 지갑 교체 가능');

 console.log('유틸리티 1: 연장 영업');
 const tAddr=await trader.getAddress();
 const need=ethers.parseEther('20000000');
 if((await token.balanceOf(tAddr))<need)await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('1'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('1'),gasLimit:3e6})).wait();
 await (await token.connect(trader).approve(hookAddr,ethers.MaxUint256)).wait();
 const end0=await hook.sessionEnd(),sup0=await token.totalSupply();
 ok((await hook.overtimeCost())===ethers.parseEther('5000000'),'첫 연장 비용 5M CLOSED');
 await (await hook.connect(trader).buyOvertime(G)).wait();
 ok((await hook.overtimeCost())===ethers.parseEther('10000000'),'두 번째 비용 10M (두 배)');
 await (await hook.connect(trader).buyOvertime(G)).wait();
 ok((await hook.sessionEnd())===end0+600n,'2단계 연장 → 마감 10분 연장');
 ok(sup0-(await token.totalSupply())===ethers.parseEther('15000000'),'연장 비용 15M CLOSED 소각');
 await warpTo(Number(end0)+120);
 ok(!(await reverts(sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.01'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.01'),gasLimit:3e6}))),'원래 마감 2분 뒤에도 거래 가능 (연장 중)');

 console.log('유틸리티 2: 개장 시각 맞히기');
 const r=Number(await hook.sessionNumber());
 const players=[];for(let i=4;i<28;i++)players.push(await provider.getSigner(i));
 for(const pl of players){await (await token.connect(trader).transfer(await pl.getAddress(),ethers.parseEther('100000'))).wait();await (await token.connect(pl).approve(await shop.getAddress(),ethers.MaxUint256)).wait();}
 const sup1=await token.totalSupply();
 for(let i=0;i<players.length;i++)await (await shop.connect(players[i]).guess(i,G)).wait();
 ok((await token.totalSupply())===sup1-ethers.parseEther('2400000'),`${players.length}명이 0~23시 하나씩 참가, 참가비 2.4M CLOSED 소각`);
 ok(await reverts(shop.connect(players[0]).guess(5,G)),'같은 장에 두 번 찍기 거부');
 ok(await reverts(shop.connect(players[0]).guess(24,G)),'0~23 밖의 시 거부');
 ok(await reverts(shop.settle(r,G)),'다음 개장이 정해지기 전 정산 거부');
 await (await token.connect(trader).approve(await shop.getAddress(),ethers.MaxUint256)).wait();

 console.log('유틸리티 3: 종지기 팁');
 ok(await reverts(shop.connect(trader).ringAndTip(G)),'장 중엔 종 못 울림');
 await warpTo(Number(await hook.sessionEnd())+5);
 ok(await reverts(shop.connect(trader).guess(1,G)),'장 마감 후엔 못 찍음');
 const tip0=await shop.tipPot();
 await ring(shop,trader);
 ok(tip0-(await shop.tipPot())===(tip0<ethers.parseEther('0.0002')?tip0:ethers.parseEther('0.0002')),`종 울린 사람에게 팁 ${ethers.formatEther(tip0<ethers.parseEther('0.0002')?tip0:ethers.parseEther('0.0002'))} ETH (팁 통 ${ethers.formatEther(tip0)})`);
 ok(Number(await hook.sessionNumber())===r+1&&(await hook.overtimeSteps())===0n,'다음 장 번호, 연장 초기화');

 const pot0=await shop.gamePot();
 await (await shop.settle(r,G)).wait();
 const rd=await shop.rounds(r);const winH=Number(rd.winningHour);
 const nxtO=Number(await hook.openTimeOf(r+1));
 ok(winH===Math.floor(nxtO/3600)%24,`정산: 다음 개장 ${new Date(nxtO*1000).toISOString().slice(11,16)} UTC → 정답 ${winH}시`);
 if(winH<players.length){
   const w=players[winH];const b0=BigInt(await rpc('eth_getBalance',[await w.getAddress(),'latest']));
   const rc=await (await shop.connect(w).claim(r,G)).wait();
   const got=BigInt(await rpc('eth_getBalance',[await w.getAddress(),'latest']))-b0+rc.gasUsed*rc.gasPrice;
   ok(got===pot0&&rd.perWinner===pot0,`맞힌 1명이 상금 ${ethers.formatEther(got)} ETH 전부 수령`);
   ok(await reverts(shop.connect(w).claim(r,G)),'두 번 수령 거부');
   ok(await reverts(shop.connect(players[(winH+1)%players.length]).claim(r,G)),'틀린 사람 수령 거부');
 }else{
   ok((await shop.gamePot())===pot0,`정답 ${winH}시는 아무도 안 찍음 → 상금 이월`);
 }
 ok(await reverts(shop.settle(r,G)),'두 번 정산 거부');

 console.log('유틸리티 4: 단골 배지');
 const reg=players[0];const regA=await reg.getAddress();
 await (await token.connect(trader).transfer(regA,ethers.parseEther('1000000'))).wait();
 ok(await reverts(shop.connect(reg).checkIn(G)),'장 닫혔을 땐 출석 불가');
 for(let k=0;k<3;k++){
   await warpTo(Number(await hook.nextOpen())+30);
   if(k===0)ok(await reverts(shop.connect(players[1]).checkIn(G)),'1M CLOSED 미만 보유자 출석 거부');
   await (await shop.connect(reg).checkIn(G)).wait();
   if(k===0)ok(await reverts(shop.connect(reg).checkIn(G)),'같은 장 두 번 출석 거부');
   await warpTo(Number(await hook.sessionEnd())+5);
   await ring(shop,keeper);
 }
 ok((await shop.streak(regA))===3n&&(await shop.badgeTier(regA))===1n,'3번 연속 출석 → 단골 배지(1등급)');
 const bid=BigInt(regA);
 ok((await shop.ownerOf(bid))===regA,'배지 NFT 보유');
 ok((await shop.tokenURI(bid)).includes('Regular'),'배지 메타데이터: Regular');
 ok(await reverts(shop.connect(reg).transferFrom(regA,tAddr,bid,G)),'배지 양도 불가 (soulbound)');
 await warpTo(Number(await hook.nextOpen())+30);await warpTo(Number(await hook.sessionEnd())+5);await ring(shop,keeper);
 await warpTo(Number(await hook.nextOpen())+30);await (await shop.connect(reg).checkIn(G)).wait();
 ok((await shop.streak(regA))===1n&&(await shop.visits(regA))===4n&&(await shop.badgeTier(regA))===1n,'한 번 빠지면 연속 기록 1로, 배지는 유지');

 console.log('유틸리티 5: 시간 증서 (뺏기)');
 const d_dA=await deeds.getAddress();
 const q0=await deeds.price(H1);
 ok(q0===DEED_START,`아무도 없는 증서 가격 ${tokFmt(q0)} CLOSED`);
 ok(await reverts(deeds.price(24)),'0~23 밖 시간 거부');
 const d_buyer=players[2],d_bA=await d_buyer.getAddress(),d_thief=players[5],d_thA=await d_thief.getAddress();
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('3'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('3'),gasLimit:3e6})).wait();
 await (await token.connect(trader).transfer(d_bA,ethers.parseEther('20000000'))).wait();
 await (await token.connect(trader).transfer(d_thA,ethers.parseEther('20000000'))).wait();
 ok(await reverts(deeds.connect(d_buyer).take(H1,q0,G)),'approve 없이 거부');
 await (await token.connect(d_buyer).approve(d_dA,ethers.MaxUint256)).wait();
 await (await token.connect(d_thief).approve(d_dA,ethers.MaxUint256)).wait();
 let d_sd0=await token.totalSupply();
 await (await deeds.connect(d_buyer).take(H1,q0,G)).wait();
 ok((await deeds.ownerOf(H1))===d_bA&&d_sd0-(await token.totalSupply())===q0,`${H1}시 증서 첫 구매, ${tokFmt(q0)} CLOSED 소각`);
 ok(await reverts(deeds.connect(d_buyer).take(H1,ethers.MaxUint256,G)),'이미 내 것이면 거부');
 const d_p1=await deeds.price(H1);
 ok(d_p1<=q0*12n/10n&&d_p1>=q0*119n/100n,`다음 가격 ${tokFmt(d_p1)} (낸 값 x1.2)`);
 ok(await reverts(deeds.connect(d_thief).take(H1,d_p1-ethers.parseEther('1000'),G)),'최대 소각량보다 비싸면 거부');
 d_sd0=await token.totalSupply();
 const d_tk=await (await deeds.connect(d_thief).take(H1,d_p1,G)).wait();
 const d_paid1=d_sd0-(await token.totalSupply());
 ok((await deeds.ownerOf(H1))===d_thA&&d_paid1<=d_p1&&d_paid1>0n,`다른 사람이 뺏어감 (승인 없이), ${tokFmt(d_paid1)} 소각`);
 ok((await deeds.totalBurned())===q0+d_paid1,`증서로 누적 소각 ${tokFmt(q0+d_paid1)}`);
 // 뺏은 직후 24시간: 수익은 shop 으로
 const d_sh0=await ethBal(await shop.getAddress()),d_dep1=ethers.parseEther('0.001');
 await (await deeds.connect(trader).deposit(1,{value:d_dep1,gasLimit:3e5})).wait();
 ok((await ethBal(await shop.getAddress()))-d_sh0===d_dep1&&(await deeds.owed(d_thA))===0n,'뺏은 뒤 24시간 안의 수익 몫은 shop으로 (개장 직전 뺏기 방지)');
 await warpTo(Number(await deeds.earningFrom(H1))+1);
 await (await deeds.connect(trader).deposit(1,{value:d_dep1,gasLimit:3e5})).wait();
 ok((await deeds.owed(d_thA))===d_dep1&&(await deeds.earned(H1))===d_dep1,'24시간 지나면 주인에게 적립');
 ok(await reverts(deeds.connect(d_buyer).claim(G)),'쌓인 게 없는 사람 수령 거부');
 const d_cb0=await ethBal(d_thA);const d_crc=await (await deeds.connect(d_thief).claim(G)).wait();
 ok((await ethBal(d_thA))-d_cb0+d_crc.gasUsed*d_crc.gasPrice===d_dep1,`주인이 ${ethers.formatEther(d_dep1)} ETH 수령`);
 // 가격은 7일마다 절반
 const d_tAt=Number(await deeds.takenAt(H1));
 await warpTo(d_tAt+7*86400);
 const d_p7=await deeds.price(H1),d_base=d_paid1*12n/10n;
 ok(d_p7===d_base/2n,`7일 뒤 가격 ${tokFmt(d_p7)} = 절반`);
 await warpTo(d_tAt+70*86400);
 ok((await deeds.price(H1))===DEED_FLOOR,`오래 두면 바닥가 ${tokFmt(DEED_FLOOR)}`);
 // 뺏겨도 이미 쌓인 몫은 그 사람 것
 await (await deeds.connect(trader).deposit(1,{value:d_dep1,gasLimit:3e5})).wait();
 await (await deeds.connect(d_buyer).take(H1,ethers.MaxUint256,G)).wait();
 ok((await deeds.ownerOf(H1))===d_bA&&(await deeds.owed(d_thA))===d_dep1,'다시 뺏겨도 이전 주인의 쌓인 몫은 그대로');
 ok((await deeds.tokenURI(H1)).includes('Hour Deed'),'증서 메타데이터 체인 위');
 // 잠금 컨트랙트는 거래가 난 장 번호로 보냄 (종이 울린 뒤 수령해도)
 if(Number(await hook.sessionEnd())+5>await now())await warpTo(Number(await hook.sessionEnd())+5);
 await ring(shop,keeper);
 await warpTo(Number(await hook.nextOpen())+305);
 const d_curS=Number(await hook.sessionNumber());
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.1'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.1'),gasLimit:3e6})).wait();
 await (await locker.collectFees(G)).wait(); // 이 장 도어버스터 정산
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.1'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.1'),gasLimit:3e6})).wait();
 await warpTo(Number(await hook.sessionEnd())+5);await ring(shop,keeper);
 const d_rc=await (await locker.collectFees(G)).wait();
 const d_DEP=deeds.interface.getEvent('Deposited').topicHash;
 const d_lg=d_rc.logs.find(l=>l.address===d_dA&&l.topics[0]===d_DEP);
 ok(d_lg&&Number(BigInt(d_lg.topics[1]))===d_curS,`종이 울린 뒤 수령해도 수수료는 거래가 난 ${d_curS}번째 장으로`);

 console.log('유틸리티 6: 문 메모');
 const nA=await notes.getAddress();
 await warpTo(Number(await hook.nextOpen())+30);
 const poster=players[3],pA=await poster.getAddress();
 await (await token.connect(trader).transfer(pA,ethers.parseEther('1000000'))).wait();
 await (await token.connect(poster).approve(nA,ethers.MaxUint256)).wait();
 await (await token.connect(trader).approve(nA,ethers.MaxUint256)).wait();
 ok(await reverts(notes.connect(poster).post('hi',ethers.parseEther('99999'),G)),'최소 소각량 미만 거부');
 ok(await reverts(notes.connect(poster).post('',NOTE_MIN,G)),'빈 메모 거부');
 ok(await reverts(notes.connect(poster).post('x'.repeat(101),NOTE_MIN,G)),'100바이트 넘는 메모 거부');
 const sn0=await token.totalSupply();
 await (await notes.connect(poster).post('back in 5 min',NOTE_MIN,G)).wait();
 let cur=await notes.current();
 ok(cur[2]==='back in 5 min'&&cur[0]===pA&&sn0-(await token.totalSupply())===NOTE_MIN,'메모 게시 + 100k CLOSED 소각');
 ok(await reverts(notes.connect(trader).post('mine',NOTE_MIN,G)),'같은 양으로는 못 갈아치움');
 await (await notes.connect(trader).post('mine now',NOTE_MIN*2n,G)).wait();
 cur=await notes.current();ok(cur[2]==='mine now','더 많이 태우면 갈아치움');
 await warpTo(Number(await hook.sessionEnd())+5);await ring(shop,keeper);
 cur=await notes.current();ok(cur[2]===''&&cur[1]===0n,'다음 장엔 빈 문에서 다시 시작');

 console.log('해피아워 실제 거래');
 const oH=Number(await hook.nextOpen()),sH=Number(await hook.sessionNumber());
 await warpTo(oH+130);await (await locker.collectFees(G)).wait(); // 도어버스터 정산은 먼저 끝냄
 let hk=-1;
 for(let k=0;k<13;k++){
   await warpTo(oH+600+k*180+5);
   await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.001'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.001'),gasLimit:3e6})).wait();
   if(Number(await hook.happySession())===sH&&(await hook.happyStart())>0n){hk=k;break}
 }
 ok(hk>=0,`일반 스왑만으로 추첨이 돌아 ${hk}번째 칸에서 해피아워 시작`);
 await (await locker.collectFees(G)).wait();
 const fH0=await ethBal(feeTo),vH0=await locker.buybackBalance();
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.2'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.2'),gasLimit:3e6})).wait();
 await (await locker.collectFees(G)).wait();
 ok((await locker.buybackBalance())===vH0&&(await ethBal(feeTo))===fH0,'해피아워 중 0.2 ETH 매수 → 수수료 0');

 console.log('사이트 스왑 창구 (ClosedRouter)');
 const rA=await router.getAddress(),u=players[4],uA=await u.getAddress();
 await warpTo(Number(await hook.happyStart())+200); // 해피아워 끝난 뒤, 수수료 1%
 const one=ethers.parseEther('0.05');
 const q=await router.connect(u).quoteBuy.staticCall(one);
 const dl=(await now())+600;
 ok(await reverts(router.connect(u).buy(q+1n,dl,{value:one,gasLimit:1e6})),'받을 최소 수량보다 적으면 거래 취소');
 ok(await reverts(router.connect(u).buy(0,(await now())-1,{value:one,gasLimit:1e6})),'기한 지난 주문 거부');
 const ub0=await token.balanceOf(uA);
 await (await router.connect(u).buy(q*97n/100n,dl,{value:one,gasLimit:1e6})).wait();
 const bought=(await token.balanceOf(uA))-ub0;
 ok(bought===q,`견적 ${Number(ethers.formatEther(q)).toLocaleString('en',{maximumFractionDigits:0})} CLOSED = 실제 체결`);
 ok(await ethBal(rA)===0n&&(await token.balanceOf(rA))===0n,'창구 컨트랙트에 남는 돈 없음');
 const qs=await router.connect(u).quoteSell.staticCall(bought/2n);
 ok(await reverts(router.connect(u).sell(bought/2n,0,dl,G)),'approve 없이 매도 거부');
 await (await token.connect(u).approve(rA,ethers.MaxUint256)).wait();
 const ue0=await ethBal(uA);
 const sr=await (await router.connect(u).sell(bought/2n,qs*97n/100n,dl,G)).wait();
 ok((await ethBal(uA))-ue0+sr.gasUsed*sr.gasPrice===qs&&qs>0n,`절반 매도 → ${ethers.formatEther(qs)} ETH (견적과 동일)`);
 await warpTo(Number(await hook.sessionEnd())+5);
 ok(await reverts(router.connect(u).quoteBuy.staticCall(one)),'마감 후엔 견적도 거부 (가게 닫힘)');
 ok(await reverts(router.connect(u).buy(0,(await now())+600,{value:one,gasLimit:1e6})),'마감 후 매수 거부');

 console.log('감사 보완: 장중 수령이 없었던 장의 도어버스터 몫');
 if((await hook.marketStatus())[2])await ring(shop,keeper);
 const oX=Number(await hook.nextOpen());
 await warpTo(oX+30);
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.2'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.2'),gasLimit:3e6})).wait();
 await warpTo(oX+305);
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.1'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.1'),gasLimit:3e6})).wait();
 await warpTo(Number(await hook.sessionEnd())+5);
 const fRx=await locker.feeRecipient(),fX0=await ethBal(fRx),vX0=await locker.buybackBalance();
 await (await locker.connect(trader).collectFees(G)).wait();
 ok((await ethBal(fRx))===fX0&&(await locker.buybackBalance())>vX0+ethers.parseEther('0.05'),`장중에 아무도 수령 안 해도 마감 후 첫 수령은 전부 바이백 (+${ethers.formatEther((await locker.buybackBalance())-vX0)} ETH, 크리에이터 0)`);
 ok((await locker.doorbusterSettled())===await hook.sessionNumber(),'그 장 도어버스터 정산 표시');
 console.log('감사 보완: 크리에이터 지갑이 ETH 를 거부해도 수령은 계속');
 await ring(shop,keeper);
 const oY=Number(await hook.nextOpen());
 await (await locker.connect(await provider.getSigner((await locker.feeRecipient())===me?0:2)).setFeeRecipient(hookAddr,G)).wait();
 await warpTo(oY+130);await (await locker.collectFees(G)).wait();
 await (await sw.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther('0.2'),sqrtPriceLimitX96:4295128740n},T,'0x',{value:ethers.parseEther('0.2'),gasLimit:3e6})).wait();
 const vY0=await locker.buybackBalance();
 ok(!(await reverts(locker.collectFees(G))),'받는 쪽이 거부해도 collectFees 성공');
 const owedY=await locker.creatorOwed();
 ok(owedY>0n&&(await ethBal(await locker.getAddress()))===(await locker.buybackBalance())+owedY,`크리에이터 몫 ${ethers.formatEther(owedY)} ETH 는 따로 쌓이고 바이백 금고에서 빠짐`);
 ok(await reverts(locker.connect(trader).withdrawCreatorOwed(tAddr,G)),'수령인 아닌 사람은 못 찾아감');

 console.log(`\n결과: ${pass} 통과, ${fail} 실패`);process.exit(fail?1:0);
})().catch(e=>{console.error(e);process.exit(1)});
