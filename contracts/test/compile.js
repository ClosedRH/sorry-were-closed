const solc=require('solc');const fs=require('fs');
const B=require('path').resolve(__dirname,'..')+'/';const C=B+'lib/v4-periphery/lib/v4-core/';
const map=[['@openzeppelin/uniswap-hooks/',B+'lib/uniswap-hooks/'],['@uniswap/v4-core/',C],['@uniswap/v4-periphery/',B+'lib/v4-periphery/'],['permit2/',B+'lib/v4-periphery/lib/permit2/'],['@openzeppelin/contracts/',C+'lib/openzeppelin-contracts/contracts/'],['solmate/',C+'lib/solmate/'],['forge-std/',C+'lib/forge-std/src/']];
function resolve(p){for(const [a,b] of map) if(p.startsWith(a)) return b+p.slice(a.length); return p.startsWith('/')?p:B+p;}
function find(p){try{return {contents:fs.readFileSync(resolve(p),'utf8')}}catch(e){return {error:'nf '+p}}}
module.exports=function(files){
 const sources={};for(const f of files) sources[f]={content:fs.readFileSync(resolve(f),'utf8')};
 const input={language:'Solidity',sources,settings:{evmVersion:'cancun',viaIR:false,optimizer:{enabled:true,runs:200},outputSelection:{'*':{'*':['abi','evm.bytecode.object']}}}};
 const out=JSON.parse(solc.compile(JSON.stringify(input),{import:find}));
 const errs=(out.errors||[]).filter(e=>e.severity==='error');
 (out.errors||[]).forEach(e=>{if(e.severity==='error')console.log(e.formattedMessage.split('\n').slice(0,5).join('\n'))});
 if(errs.length) throw new Error('compile failed');
 return out.contracts;
};
if(require.main===module){const c=module.exports(process.argv.slice(2));for(const f in c)console.log(f,Object.keys(c[f]));}
