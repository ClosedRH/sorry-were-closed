// RandomBellHook 통합 테스트 (hardhat 인프로세스 EVM + 실제 v4 PoolManager)
const hre=require('hardhat');const {ethers}=require('ethers');
const compile=require('./compile.js');
const fs=require('fs');
fs.writeFileSync(__dirname+'/Create2Factory.sol',`// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;
contract Create2Factory{function deploy(bytes32 s,bytes memory c) external returns(address a){assembly{a:=create2(0,add(c,0x20),mload(c),s)} require(a!=address(0),"create2");}}`);
const C='@uniswap/v4-core/src/';
let pass=0,fail=0;const ok=(c,m)=>{if(c){pass++;console.log('  ✓',m)}else{fail++;console.log('  ✗',m)}};
async function reverts(p){try{await (await p).wait?.();return false}catch(e){return true}}
(async()=>{
 const out=compile(['src/SorryWereClosed.sol','src/RandomBellHook.sol','test/Create2Factory.sol',C+'PoolManager.sol',C+'test/PoolSwapTest.sol',C+'test/PoolModifyLiquidityTest.sol']);
 const get=(f,n)=>{const c=out[f][n];return {abi:c.abi,bytecode:'0x'+c.evm.bytecode.object}};
 const provider=new ethers.BrowserProvider(hre.network.provider);const signer=await provider.getSigner(0);const me=await signer.getAddress();
 const dep=async(a,...args)=>{const f=new ethers.ContractFactory(a.abi,a.bytecode,signer);const c=await f.deploy(...args);await c.waitForDeployment();return c};
 const rpc=(m,p=[])=>provider.send(m,p);
 const now=async()=>Number((await rpc('eth_getBlockByNumber',['latest',false])).timestamp);
 const warpTo=async t=>{await rpc('evm_setNextBlockTimestamp',[t]);await rpc('evm_mine')};

 const manager=await dep(get(C+'PoolManager.sol','PoolManager'),me);
 const token=await dep(get('src/SorryWereClosed.sol','SorryWereClosed'),me);
 const factory=await dep(get('test/Create2Factory.sol','Create2Factory'));
 const swapR=await dep(get(C+'test/PoolSwapTest.sol','PoolSwapTest'),await manager.getAddress());
 const lpR=await dep(get(C+'test/PoolModifyLiquidityTest.sol','PoolModifyLiquidityTest'),await manager.getAddress());

 console.log('토큰');
 ok((await token.totalSupply())===10n**27n,'총발행량 1B');
 ok(await token.name()==="Sorry We're Closed" && await token.symbol()==='CLOSED','이름/심볼');

 // 훅 주소 채굴
 const MAX_ETH=ethers.parseEther('20'),MAX_TOK=ethers.parseEther('100');
 const firstOpen=(await now())+3600;
 const H=get('src/RandomBellHook.sol','RandomBellHook');
 const signer1=await provider.getSigner(1);
 const args=ethers.AbiCoder.defaultAbiCoder().encode(['address','address','uint256','uint256','uint256','address'],[await manager.getAddress(),await token.getAddress(),MAX_ETH,MAX_TOK,firstOpen,me]);
 const init=H.bytecode+args.slice(2);const ih=ethers.keccak256(init);
 const flags=(1n<<13n)|(1n<<11n)|(1n<<7n);const mask=(1n<<14n)-1n;const fa=await factory.getAddress();
 let salt;for(let i=0;;i++){salt=ethers.zeroPadValue(ethers.toBeHex(i),32);if((BigInt(ethers.getCreate2Address(fa,salt,ih))&mask)===flags)break;}
 const hookAddr=ethers.getCreate2Address(fa,salt,ih);
 await (await factory.deploy(salt,init)).wait();
 const hook=new ethers.Contract(hookAddr,H.abi,signer);
 console.log('훅 배포');
 ok(Number(await hook.nextOpen())===firstOpen,'첫 개장 시각 저장');

 // 풀
 const key={currency0:ethers.ZeroAddress,currency1:await token.getAddress(),fee:0x800000,tickSpacing:60,hooks:hookAddr};
 const badKey={...key,fee:3000};
 console.log('풀 초기화');
 ok(await reverts(manager.initialize(badKey,2n**96n,{gasLimit:1e6})),'고정 수수료 풀은 거부');
 ok(await reverts(manager.connect(signer1).initialize(key,2n**96n,{gasLimit:1e6})),'배포자 아닌 지갑의 초기화 거부 (선점 공격 차단)');
 await (await manager.initialize(key,2n**96n)).wait(); ok(await hook.poolInitialized(),'배포자가 동적 수수료 ETH/CLOSED 풀 초기화');
 ok(await reverts(manager.initialize({...key,tickSpacing:10},2n**96n,{gasLimit:1e6})),'두 번째 풀 초기화 거부');

 await (await token.approve(await lpR.getAddress(),ethers.MaxUint256)).wait();
 await (await token.approve(await swapR.getAddress(),ethers.MaxUint256)).wait();
 const addLiq=(liq)=>lpR['modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)'](key,{tickLower:-60000,tickUpper:60000,liquidityDelta:liq,salt:ethers.ZeroHash},'0x',{value:ethers.parseEther('2000'),gasLimit:5e6});
 console.log('장 마감 중');
 ok(!(await reverts(addLiq(10n**21n))),'봉인 전 배포자 지갑의 유동성 추가');
 ok(await reverts(lpR.connect(signer1)['modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)'](key,{tickLower:-600,tickUpper:600,liquidityDelta:10n**15n,salt:ethers.ZeroHash},'0x',{value:ethers.parseEther('1'),gasLimit:5e6})),'다른 지갑의 유동성 추가 거부');
 ok(await reverts(hook.connect(signer1).sealLiquidity({gasLimit:2e5})),'배포자 아닌 사람의 봉인 거부');
 await (await hook.sealLiquidity()).wait();
 ok(await reverts(addLiq(10n**18n)),'봉인 후엔 배포자도 유동성 추가 거부');
 const buy=(eth)=>swapR.swap(key,{zeroForOne:true,amountSpecified:-ethers.parseEther(eth),sqrtPriceLimitX96:4295128740n},{takeClaims:false,settleUsingBurn:false},'0x',{value:ethers.parseEther(eth),gasLimit:3e6});
 const sell=(n)=>swapR.swap(key,{zeroForOne:false,amountSpecified:-ethers.parseEther(n),sqrtPriceLimitX96:1461446703485210103287273052203988822378723970341n},{takeClaims:false,settleUsingBurn:false},'0x',{gasLimit:3e6});
 ok(await reverts(buy('1')),'개장 전 매수 거부');
 ok(await reverts(sell('1')),'개장 전 매도 거부');
 ok(await reverts(hook.ringBell({gasLimit:3e5})),'장 끝나기 전 ringBell 거부');
 const s0=await hook.secondsUntilOpen();ok(s0>0n&&s0<=3600n,`카운트다운 ${s0}초`);

 console.log('개장 직후');
 await warpTo(firstOpen);
 let st=await hook.marketStatus();ok(st[0]&&!st[2],'장 열림');
 ok((await hook.timeFee(0))===800000n,'0초 수수료 80%');
 ok((await hook.timeFee(30))===454375n,'30초 수수료 45.4% (제곱 감소)');
 ok((await hook.timeFee(60))===207500n,'60초 수수료 20.8%');
 ok((await hook.timeFee(120))===10000n,'2분부터 수수료 1%');
 ok((await hook.sizeSurcharge(ethers.parseEther('20'),MAX_ETH))===0n,'한도까지는 추가 수수료 없음');
 ok((await hook.sizeSurcharge(ethers.parseEther('60'),MAX_ETH))===200000n,'한도 3배 매수는 +20%p');
 const bal=async()=>await token.balanceOf(me);
 let b0=await bal();await (await buy('10')).wait();const got0=(await bal())-b0;
 ok(got0>0n,`개장 직후 10 ETH 매수 성공 (${Number(ethers.formatEther(got0)).toFixed(2)} CLOSED, 높은 수수료)`);
 ok(!(await reverts(buy('60'))),'한도 넘는 매수도 거부하지 않음 (추가 수수료만)');
 ok(!(await reverts(sell('5'))),'개장 직후 매도 가능');

 console.log('2분 뒤 (크기 수수료 구간)');
 await warpTo(firstOpen+150);
 ok((await hook.quoteFee(true,true,ethers.parseEther('10')))===10000n,'한도 안 매수 1%');
 ok((await hook.quoteFee(true,true,ethers.parseEther('60')))===210000n,'한도 3배 매수 21%');
 ok((await hook.quoteFee(true,false,ethers.parseEther('300')))===210000n,'토큰 개수 지정 매수도 같은 규칙');
 ok((await hook.quoteFee(false,true,ethers.parseEther('600')))===10000n,'매도는 크기 수수료 없음');
 ok((await hook.quoteFee(true,true,ethers.parseEther('2000')))===800000n,'총 수수료 상한 80%');
 b0=await bal();await (await buy('10')).wait();const got1=(await bal())-b0;
 ok(got1>got0,`같은 10 ETH로 더 많이 받음 (${Number(ethers.formatEther(got1)).toFixed(2)} CLOSED)`);

 console.log('5분 뒤');
 await warpTo(firstOpen+400);
 ok((await hook.quoteFee(true,true,ethers.parseEther('60')))===10000n,'5분 뒤엔 큰 매수도 1%');
 ok(!(await reverts(buy('60'))),'큰 매수 성공');

 console.log('해피아워 (기습, 3분 0%)');
 ok((await hook.happyStart())===0n&&!(await hook.isHappyHour()),'개장 전엔 해피아워 시각이 체인에 없음 (예고 없음)');
 await (await hook.drawHappy({gasLimit:3e5})).wait();
 ok((await hook.happyStart())===0n,'개장 10분 전에는 추첨 안 함');
 let hs=0,hslot=-1;
 for(let k=0;k<13&&!hs;k++){
   await warpTo(firstOpen+600+k*180+5);
   await (await hook.drawHappy({gasLimit:3e5})).wait();
   hs=Number(await hook.happyStart());if(hs)hslot=k;
 }
 ok(hs>0&&hslot>=0,`${hslot}번째 칸(개장 ${((hs-firstOpen)/60).toFixed(1)}분)에 해피아워 시작`);
 ok((await hook.isHappyHour())&&(await hook.quoteFee(true,true,ethers.parseEther('10')))===0n&&(await hook.quoteFee(false,true,ethers.parseEther('10')))===0n,'해피아워 중 매수·매도 수수료 0%');
 b0=await bal();await (await buy('10')).wait();ok((await bal())>b0,'해피아워 중 매수 체결');
 await warpTo(hs+180);
 ok(!(await hook.isHappyHour())&&(await hook.quoteFee(true,true,ethers.parseEther('10')))===10000n,'3분 뒤 다시 1%');
 if(hslot<12){await warpTo(firstOpen+600+12*180+5);await (await hook.drawHappy({gasLimit:3e5})).wait();}
 ok(Number(await hook.happyStart())===hs,'한 장에 한 번만 (다음 칸 추첨해도 그대로)');
 { // 스왑만으로도 추첨이 돈다
 }

 console.log('장 마감');
 await warpTo(firstOpen+3600);
 st=await hook.marketStatus();ok(!st[0]&&st[2],'마감 + 종 필요 상태');
 ok(await reverts(buy('1')),'마감 후 매수 거부');
 ok((await hook.secondsUntilOpen())===0n,'종 울리기 전 카운트다운 0');

 console.log('ringBell 랜덤 개장');
 { // 두 단계 종: 결과를 고를 수 없음
   const sn0=await hook.sessionNumber();
   await (await hook.ringBell({gasLimit:3e5})).wait();
   ok((await hook.drawBlock())>0n&&(await hook.sessionNumber())===sn0,'1단계: 약속만, 장 번호 그대로');
   ok(await reverts(hook.ringBell({gasLimit:3e5})),'약속한 블록이 지나기 전 공개 거부');
   const snap=await rpc('evm_snapshot');
   await rpc('evm_mine');await (await hook.connect(signer1).ringBell({gasLimit:3e5})).wait();const oA=await hook.nextOpen();
   await rpc('evm_revert',[snap]);
   await rpc('hardhat_mine',['0x10']);await warpTo((await now())+3000);await (await hook.ringBell({gasLimit:3e5})).wait();const oB=await hook.nextOpen();
   ok(oA===oB&&(await hook.sessionNumber())===sn0+1n,`누가 언제 공개하든 같은 시각 (${new Date(Number(oA)*1000).toISOString().slice(11,16)} UTC)`);
   await warpTo(Number(oB)+3600);
   await (await hook.ringBell({gasLimit:3e5})).wait();const db=await hook.drawBlock();
   await rpc('hardhat_mine',['0x120']);
   await (await hook.ringBell({gasLimit:3e5})).wait();
   ok((await hook.drawBlock())>db&&(await hook.sessionNumber())===sn0+1n,'256블록이 지나 해시가 사라지면 다시 약속');
   await rpc('evm_mine');await (await hook.ringBell({gasLimit:3e5})).wait();
   ok((await hook.sessionNumber())===sn0+2n,'다시 약속한 뒤 공개 성공');
   await warpTo(Number(await hook.nextOpen())+3600);
 }
 let mn=1e18,mx=0,hours=new Set(),slots=[];
 for(let i=0;i<40;i++){
   await (await hook.ringBell({gasLimit:3e5})).wait();await rpc('evm_mine');await (await hook.ringBell({gasLimit:3e5})).wait();
   const o=Number(await hook.nextOpen());
   const d=o-Number(await hook.drawBase());mn=Math.min(mn,d);mx=Math.max(mx,d);hours.add(new Date(o*1000).getUTCHours());
   if(i===0){ok(await reverts(hook.ringBell({gasLimit:3e5})),'연속 ringBell 거부');ok(await reverts(buy('1')),'공개 후 개장 전 매수 거부');}
   if(i<24){let got=-1;for(let k=0;k<13;k++){await warpTo(o+600+k*180+5);await (await hook.drawHappy({gasLimit:3e5})).wait();const h=Number(await hook.happyStart());if(h&&Number(await hook.happySession())===Number(await hook.sessionNumber())){got=k;break}}slots.push(got);}
   await warpTo(o+3600+(i<24?0:0));
 }
 ok(mn>=12*3600&&mx<24*3600,`다음 개장까지 ${(mn/3600).toFixed(1)}~${(mx/3600).toFixed(1)}시간 (12~24h 범위, 하루 넘게 미리 정해지지 않음)`);
 ok(slots.every(k=>k>=0&&k<13)&&new Set(slots).size>=5,`24개 장 모두 해피아워 정확히 1번, 칸 분포 ${[...new Set(slots)].sort((x,y)=>x-y).join(',')}`);
 ok(hours.size>=12,`40회 중 개장 시각(UTC시) ${hours.size}가지로 분산`);
 ok((await hook.sessionNumber())===43n,'장 번호 증가');

 console.log(`\n결과: ${pass} 통과, ${fail} 실패`);process.exit(fail?1:0);
})().catch(e=>{console.error(e);process.exit(1)});
