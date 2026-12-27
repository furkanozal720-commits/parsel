const J=(d,s=200,h={})=>new Response(JSON.stringify(d),{status:s,headers:{'content-type':'application/json',...h}});
const COLS=20,ROWS=10,CELL=200,HOLD=864e5,MAXP=1500;

const mailTo=async(env,subject,text)=>{
 try{
  const m=await fetch('https://api.resend.com/emails',{method:'POST',headers:{'Authorization':'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:env.MAIL_FROM||'Parsel <onboarding@resend.dev>',to:[env.ORDER_NOTIFY_EMAIL||'furkanozal720@gmail.com'],subject,text})});
  if(!m.ok)console.error('E-posta gönderilemedi:',await m.text());
 }catch(e){console.error('E-posta hatası:',e)}
};

export async function onRequest({request:r,env,params}){
 const seg=params.path||[],path=seg.join('/'),db=env.DB,now=Date.now(),PRICE=+env.PRICE||10;
 const LIVE=`(status='paid' OR created>${now-HOLD})`;

 try{
 if(path==='config')return J({cols:COLS,rows:ROWS,cell:CELL,price:PRICE,pay:env.PAY_INFO||''},200,{'cache-control':'public,max-age=300'});

 if(path==='parcels'){
  const cache=caches.default,key=new Request(new URL('/api/parcels',r.url));
  let hit=await cache.match(key);
  if(hit)return hit;
  const {results}=await db.prepare(`SELECT id,x,y,w,h,url,title,status FROM parcels WHERE ${LIVE}`).all();
  const res=J(results,200,{'cache-control':'public,max-age=60'});
  await cache.put(key,res.clone());
  return res;
 }

 if(seg[0]==='img'){
  const row=await db.prepare("SELECT img FROM parcels WHERE id=? AND status='paid'").bind(+seg[1]).first();
  if(!row)return new Response('',{status:404});
  const [m,b]=row.img.split(',');
  return new Response(Uint8Array.from(atob(b),c=>c.charCodeAt(0)),{headers:{'content-type':m.slice(5,m.indexOf(';')),'cache-control':'public,max-age=31536000,immutable'}});
 }

 if(seg[0]==='admin'){
  if(!env.ADMIN_KEY||r.headers.get('x-admin-key')!==env.ADMIN_KEY)return J({error:'yetkisiz'},401);

  if(seg[1]==='pending'){
   const {results}=await db.prepare("SELECT id,x,y,w,h,url,title,email,code,created,shopier_no,claimed_at FROM parcels WHERE status='pending' ORDER BY (claimed_at IS NULL),id DESC").all();
   return J(results.map(x=>({...x,total:x.w*x.h*PRICE})));
  }

  if(seg[1]==='live'){
   const {results}=await db.prepare("SELECT id,x,y,w,h,url,title,email,code,paid_at FROM parcels WHERE status='paid' ORDER BY id DESC").all();
   return J(results);
  }

  const {id}=await r.json(),bust=()=>caches.default.delete(new Request(new URL('/api/parcels',r.url)));

  if(seg[1]==='approve'){
   await db.prepare("UPDATE parcels SET status='paid',paid_at=? WHERE id=?").bind(now,+id).run();
   await bust();
  }

  if(seg[1]==='reject'){
   const row=await db.prepare("SELECT status,paid_at FROM parcels WHERE id=?").bind(+id).first();
   if(row?.status==='paid'&&now-row.paid_at<30*864e5)return J({error:'Reklam 1 ay dolmadan kaldırılamaz'},400);
   await db.prepare("DELETE FROM parcels WHERE id=?").bind(+id).run();
   await bust();
  }

  return J({ok:true});
 }

 if(path==='confirm'&&r.method==='POST'){
  const b=await r.json(),code=String(b.code||'').trim().toUpperCase(),no=String(b.no||'').trim();
  if(!/^P[A-Z0-9]{5,7}$/.test(code)||!/^[A-Za-z0-9#\-_ ]{3,40}$/.test(no))return J({error:'Sipariş kodu veya Shopier sipariş numarası geçersiz.'},400);
  const day=new Date().toISOString().slice(0,10);
  const used=(await db.prepare('SELECT writes FROM usage WHERE day=?').bind(day).first())?.writes||0;
  if(used>=(+env.DAILY_WRITE_LIMIT||1500))return J({error:'Bugünlük kapasite doldu, yarın tekrar dene.'},429);
  await db.prepare('INSERT INTO usage(day,writes) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET writes=writes+1').bind(day).run();
  const row=await db.prepare("SELECT w,h,title,email FROM parcels WHERE code=? AND status='pending'").bind(code).first();
  if(!row)return J({error:'Bu koda ait bekleyen bir sipariş bulunamadı.'},404);
  await db.prepare('UPDATE parcels SET shopier_no=?,claimed_at=? WHERE code=?').bind(no,now,code).run();
  await mailTo(env,'Parsel - Ödeme bildirimi: '+code,
`Bir müşteri ödemesini bildirdi.

Sipariş kodu: ${code}
Shopier sipariş numarası: ${no}
Marka: ${row.title||'Belirtilmedi'}
Müşteri e-postası: ${row.email}
Parça sayısı: ${row.w*row.h}
Beklenen tutar: ${row.w*row.h*PRICE} TL

Shopier panelindeki siparişle (numara, adet, tutar) karşılaştırıp yönetim panelinden onayla.`);
  return J({ok:true});
 }

 if(path==='buy'&&r.method==='POST'){
  const day=new Date().toISOString().slice(0,10);
  const used=(await db.prepare('SELECT writes FROM usage WHERE day=?').bind(day).first())?.writes||0;

  if(used>=(+env.DAILY_WRITE_LIMIT||1500))return J({error:'Bugünlük kapasite doldu, yarın tekrar dene.'},429);

  await db.prepare('INSERT INTO usage(day,writes) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET writes=writes+1').bind(day).run();

  const b=await r.json(),x=b.x|0,y=b.y|0,w=b.w|0,h=b.h|0;

  if(w<1||h<1||x<0||y<0||x+w>COLS||y+h>ROWS)return J({error:'Geçersiz alan'},400);
  if(!/^https?:\/\/.{3,300}$/.test(b.url||''))return J({error:'Geçerli bir site adresi gir (https://...)'},400);
  if(!/^data:image\/(webp|png|jpeg);base64,/.test(b.img||'')||b.img.length>60000)return J({error:'Görsel geçersiz veya çok büyük'},400);
  if(!/^\S+@\S+\.\S+$/.test(b.email||''))return J({error:'Geçerli e-posta gir'},400);

  await db.prepare("DELETE FROM parcels WHERE status='pending' AND created<?").bind(now-HOLD).run();

  const cnt=(await db.prepare('SELECT COUNT(*) n FROM parcels').first()).n;
  if(cnt>=MAXP)return J({error:'Satış kapasitesi doldu'},409);

  const clash=await db.prepare(`SELECT 1 FROM parcels WHERE ${LIVE} AND x<? AND x+w>? AND y<? AND y+h>?`).bind(x+w,x,y+h,y).first();
  if(clash)return J({error:'Seçtiğin alanın bir kısmı artık dolu'},409);

  const code='P'+Math.random().toString(36).slice(2,8).toUpperCase();

  const title=String(b.title||'').slice(0,60);
  const total=w*h*PRICE;

  const ins=await db.prepare('INSERT INTO parcels(x,y,w,h,url,title,img,email,code,created) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(x,y,w,h,b.url,title,b.img,b.email,code,now).run();

  // YENİ SİPARİŞ E-POSTA BİLDİRİMİ
  try{
   const mail=await fetch('https://api.resend.com/emails',{
    method:'POST',
    headers:{
     'Authorization':'Bearer '+env.RESEND_API_KEY,
     'Content-Type':'application/json'
    },
    body:JSON.stringify({
     from:env.MAIL_FROM||'Parsel <onboarding@resend.dev>',
     to:[env.ORDER_NOTIFY_EMAIL||'furkanozal720@gmail.com'],
     subject:'Parsel - Yeni sipariş: '+code,
     text:
`Parsel platformuna yeni bir sipariş geldi!

Sipariş kodu: ${code}
Marka: ${title||'Belirtilmedi'}
Web sitesi: ${b.url}
Müşteri e-postası: ${b.email}

Reklam alanı: ${w} x ${h}
Toplam kare: ${w*h}
Sipariş tutarı: ${total} TL

Ödeme onayı için yönetim paneline giriş yap.`
    })
   });

   if(!mail.ok){
    console.error('E-posta gönderilemedi:',await mail.text());
   }
  }catch(mailError){
   console.error('E-posta hatası:',mailError);
  }

  return J({id:ins.meta.last_row_id,code,cells:w*h,total,pay:env.PAY_INFO||'',shopier:env.SHOPIER_LINK||''});
 }
 }catch(e){
  console.error(e);
  return J({error:'Sunucu şu an yoğun, biraz sonra tekrar dene.'},503);
 }

 return J({error:'yok'},404);
}
