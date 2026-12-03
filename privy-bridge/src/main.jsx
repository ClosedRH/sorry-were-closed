// Privy 지갑 다리: 바닐라 사이트 스크립트가 window.closedWallet 으로 쓴다.
import React, {useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {PrivyProvider, usePrivy, useWallets} from '@privy-io/react-auth';
import {defineChain} from 'viem';

const cfg = window.CLOSED_PRIVY || {};
const robinhood = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: {name: 'Ether', symbol: 'ETH', decimals: 18},
  rpcUrls: {default: {http: [cfg.rpc || 'https://rpc.mainnet.chain.robinhood.com']}},
  blockExplorers: {default: {name: 'Explorer', url: 'https://explorer.chain.robinhood.com'}},
});

const listeners = new Set();
const bridge = {ready: false, authenticated: false, address: null, embedded: false};
let api = {};
function emit() { listeners.forEach(f => { try { f({...bridge}); } catch (e) {} }); }

window.closedWallet = {
  get state() { return {...bridge}; },
  onChange(f) { listeners.add(f); f({...bridge}); return () => listeners.delete(f); },
  async login() {
    for (let i = 0; i < 100 && !(bridge.ready && api.login); i++) await new Promise(r => setTimeout(r, 150));
    if (!bridge.ready) throw new Error("couldn't reach the login service. Check that this site's address is allowed in Privy");
    return api.login();
  },
  logout() { return api.logout ? api.logout() : null; },
  exportKey() { return api.exportWallet ? api.exportWallet() : null; },
  fund() { return null; },
  async send(tx) {
    const w = api.wallet;
    if (!w) throw new Error('Log in first');
    if (w.chainId !== 'eip155:4663') await w.switchChain(4663);
    const p = await w.getEthereumProvider();
    // ask the wallet itself which chain it is on right before sending: a cached value can be stale,
    // and the same address on another chain has no shop, so ETH sent there would be lost
    let cid = await p.request({method: 'eth_chainId'});
    if (String(cid).toLowerCase() !== '0x1237') {
      await w.switchChain(4663);
      cid = await p.request({method: 'eth_chainId'});
      if (String(cid).toLowerCase() !== '0x1237') throw new Error('your wallet is not on Robinhood Chain. Switch networks and try again');
    }
    const t = {from: w.address, to: tx.to, data: tx.data || '0x', chainId: '0x1237'};
    if (tx.value) t.value = '0x' + BigInt(tx.value).toString(16);
    if (tx.gas) t.gas = '0x' + BigInt(tx.gas).toString(16);
    return p.request({method: 'eth_sendTransaction', params: [t]});
  },
};

function Bridge() {
  const {ready, authenticated, login, logout, exportWallet} = usePrivy();
  const {wallets} = useWallets();
  // prefer the wallet Privy made for this login; otherwise the first connected one
  const wallet = wallets.find(w => w.walletClientType === 'privy') || wallets[0] || null;
  useEffect(() => {
    api = {login, logout, exportWallet, wallet};
    bridge.ready = ready;
    bridge.authenticated = authenticated;
    bridge.address = authenticated && wallet ? wallet.address : null;
    bridge.embedded = !!(wallet && wallet.walletClientType === 'privy');
    emit();
  }, [ready, authenticated, wallet, login, logout, exportWallet]);
  return null;
}

const el = document.createElement('div');
el.id = 'privy-root';
document.body.appendChild(el);
createRoot(el).render(
  <PrivyProvider
    appId={cfg.appId}
    config={{
      loginMethods: ['email', 'wallet'],
      appearance: {theme: 'light', accentColor: '#245dc5', landingHeader: "Sorry We're Closed", walletChainType: 'ethereum-only'},
      embeddedWallets: {ethereum: {createOnLogin: 'users-without-wallets'}},
      defaultChain: robinhood,
      supportedChains: [robinhood],
    }}
  >
    <Bridge />
  </PrivyProvider>
);
