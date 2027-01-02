import {createClient} from '@supabase/supabase-js';
import {project,publishable} from './cloud.ts';
import {mountNote} from './note.ts';

export const db = createClient(project,publishable,{auth:{storageKey:'Quayline-auth'}});
export function account(host:HTMLElement, ready:(id:string)=>void) {
  let active = true;
  let current = '';
  host.innerHTML = '<section class="entry"><a href="/">Quayline</a><h1>Sign in</h1><form><label>Email<input name="email" autocomplete="email" type="email" required></label><label>Password<input name="password" type="password" autocomplete="current-password" minlength="8" required></label><button>Sign in</button></form><button type="button">Create an account</button><p role="status">Checking session…</p></section>';
  const form=host.querySelector('form')!;
  const mode=host.querySelector<HTMLButtonElement>('section > button')!;
  const submit=form.querySelector('button')!;
  const msg=host.querySelector('p')!;
  let signup=false;
  mode.onclick=()=>{
    signup=!signup;
    form.querySelectorAll('input')[1].autocomplete=signup?'new-password':'current-password';
    host.querySelector('h1')!.textContent=submit.textContent=signup?'Create account':'Sign in';
    mode.textContent=signup?'Already registered? Sign in':'Create an account';
    msg.textContent='';
  };
  form.onsubmit=async e=>{
    e.preventDefault();
    submit.disabled=mode.disabled=true;
    const data=new FormData(form);
    const credentials={email:String(data.get('email')).trim(),password:String(data.get('password'))};
    msg.textContent='Connecting…';
    try {
      const result=signup?await db.auth.signUp({...credentials,options:{emailRedirectTo:location.origin+'/dashboard'}}):await db.auth.signInWithPassword(credentials);
      if(result.error)msg.textContent=result.error.message;
      else if(!result.data.session){mode.disabled=false;mode.click();msg.textContent='Confirm your email, then return here to sign in.';}
    } catch {msg.textContent='Connection failed. Try again.';}
    finally {submit.disabled=mode.disabled=false;}
  };
  let generation=0;
  const {data}=db.auth.onAuthStateChange((_event,session)=>{
    const revision=++generation;
    if(current && current!==session?.user.id){
      sessionStorage.removeItem('quayline.windowToken');
      sessionStorage.removeItem('quayline.chatUser');
      sessionStorage.removeItem('quayline.pendingChat');
      location.replace('/dashboard');
      return;
    }
    if(!session){msg.textContent='';return;}
    if(current)return;
    setTimeout(async()=>{
      if(!active||revision!==generation)return;
      const {data,error}=await db.auth.getUser(session.access_token);
      if(!active||revision!==generation)return;
      if(error||!data.user){msg.textContent='Could not verify your session. Sign in again.';return;}
      current=data.user.id;
      host.innerHTML='<div class="accountBar"><a href="/">Quayline</a><div></div><button type="button">Sign out</button></div>';
      host.querySelector('button')!.onclick=async()=>{
        const {error}=await db.auth.signOut({scope:'local'});
        if(error) window.alert('Could not sign out. Try again.');
      };
      mountNote(host.querySelector<HTMLElement>('.accountBar > div')!,db,current);
      ready(current);
    },0);
  });
  return ()=>{active=false;data.subscription.unsubscribe();};
}
