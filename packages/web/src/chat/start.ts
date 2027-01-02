import '../styles/base.css';
import './shore.css';
import {parseFragment} from '../../../ui/common/pairing.ts';

const host = document.getElementById('cloud')!;
const pairing = parseFragment(location.hash);
if (pairing.token) {
  sessionStorage.setItem('quayline.pendingChat',pairing.token);
  history.replaceState(null,'','/dashboard');
}
if (/^\/dashboard(?:\/|$)/.test(location.pathname) || location.hash.includes('access_token=')) {
  if(location.pathname==='/')history.replaceState(null,'','/dashboard'+location.hash);
  document.title='Dashboard | Quayline';
  void import('./account.ts').then(({account})=>account(host,id=>{
    const pending=sessionStorage.getItem('quayline.pendingChat');
    sessionStorage.removeItem('quayline.pendingChat');
    if(sessionStorage.getItem('quayline.chatUser')!==id)sessionStorage.removeItem('quayline.windowToken');
    sessionStorage.setItem('quayline.chatUser',id);
    if(pending)sessionStorage.setItem('quayline.windowToken',pending);
    document.body.classList.add('wallet-app');
    document.body.append(document.querySelector('template')!.content.cloneNode(true));
    void import('./main.ts');
  })).catch(()=>{host.textContent='Sign-in unavailable. Refresh to reconnect.';});
} else {
  host.innerHTML=`<main class="shore">
    <nav><b>≋ Quayline</b><a href="/dashboard">Dashboard ↗</a></nav>
    <section><h1>Ask in plain English.<br><em>Approve in your wallet.</em></h1>
    <p>Turn a payment request into a proposal. Inspect the recipient, amount and network before you decide whether to sign.</p>
    <a href="/dashboard">Open the assistant ↗</a></section>
    <div class="tide">
      <div><small>Try a sample request</small>
        <button aria-pressed="true">Send Mira 0.02 ETH</button>
        <button aria-pressed="false">Pay River Studio 45 USDC</button>
      </div>
      <article aria-live="polite"><small>Payment preview / Ethereum</small><h2></h2><p></p><strong>Awaiting your approval</strong></article>
    </div>
    <footer>Illustrative requests only. Quayline uses a paired local service and a separate approval window for wallet actions.</footer>
  </main>`;
  const options=host.querySelectorAll('button');
  options.forEach((button,i)=>button.onclick=()=>{
    options.forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
    host.querySelector('h2')!.textContent=i?'45 USDC':'0.02 ETH';
    host.querySelector('article p')!.textContent=i?'To River Studio':'To Mira';
  });
  options[0].click();
}
